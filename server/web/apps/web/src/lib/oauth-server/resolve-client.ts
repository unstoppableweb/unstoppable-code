import { OAuthClientKind } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { createClientResolutionBudget } from './client-resolution-budget';
import {
  CLIENT_RESOLUTION_LIMITS,
  isPermanentResolutionFailure,
  type BudgetLease,
  type ClientResolutionBudget,
  type ClientResolutionContext,
  type ClientResolutionFailureCategory,
  type ClientResolutionResult,
  type ResolvedOAuthClient,
} from './client-resolution-contract';
import {
  ensurePreRegisteredClient,
  findPreRegisteredClient,
} from './pre-registered-clients';
import { isRecognizedCimdClient } from './recognized-cimd-origins';
import {
  fetchClientMetadataDocument,
  isFreshClientRow,
  isHostedClientMetadataDocumentUrl,
  metadataFreshnessSeconds,
  parseClientMetadataDocument,
  persistMetadataClient,
} from './client-metadata-document';
import type { PublicHttpsFetchDependencies } from '../plugin-marketplaces/public-https-fetch';

type CachedClientRow = {
  id: number;
  clientId: string;
  kind: string;
  displayName: string;
  domain: string | null;
  redirectUris: string[];
  ownedHttpsRedirectUris: string[];
  isEnabled: boolean;
  metadataFetchedAt: Date | null;
  metadataExpiresAt: Date | null;
};

const FETCH_SAFETY_MARGIN_MS = 500;
const MIN_FETCH_BUDGET_MS = 1_000;
const STALE_IF_ERROR_MS = 24 * 60 * 60 * 1000;

const log = loggerFor('oauth-server');

function invalidClient(): ClientResolutionResult {
  return { ok: false, failure: { error: 'invalid_client' } };
}

function unavailable(retryAfterSeconds: number): ClientResolutionResult {
  return {
    ok: false,
    failure: { error: 'temporarily_unavailable', retryAfterSeconds },
  };
}

function isAborted(context: ClientResolutionContext): boolean {
  return context.signal?.aborted === true;
}

function readCachedClient(clientId: string): Promise<CachedClientRow | null> {
  return prisma.oAuthClient.findUnique({ where: { clientId } });
}

type LeaderResultEvidence = { since: Date; after: Date | null };

function resolveCachedClient(
  row: CachedClientRow,
  now: Date,
  leaderResult?: LeaderResultEvidence,
): ClientResolutionResult | null {
  if (!row.isEnabled || row.kind !== OAuthClientKind.CIMD) {
    return invalidClient();
  }
  const fetchedAt = row.metadataFetchedAt?.getTime() ?? null;
  const fetchedByLeader =
    leaderResult !== undefined &&
    fetchedAt !== null &&
    fetchedAt >= leaderResult.since.getTime() &&
    (leaderResult.after === null || fetchedAt > leaderResult.after.getTime());
  if (!isFreshClientRow(row, now) && !fetchedByLeader) return null;
  return cachedClientResult(row);
}

function cachedClientResult(row: CachedClientRow): ClientResolutionResult {
  return {
    ok: true,
    client: {
      oauthClientId: row.id,
      clientId: row.clientId,
      kind: 'cimd',
      displayName: row.displayName,
      domain: row.domain,
      redirectUris: row.redirectUris,
      ownedHttpsRedirectUris: [],
      recognizedClient: isRecognizedCimdClient(row.clientId),
      metadataDocumentHost: row.domain,
    },
  };
}

function staleReviewedClient(
  row: CachedClientRow | null,
  now: Date,
): ClientResolutionResult | null {
  if (
    row === null ||
    !row.isEnabled ||
    row.kind !== OAuthClientKind.CIMD ||
    !isRecognizedCimdClient(row.clientId) ||
    row.metadataFetchedAt === null ||
    now.getTime() - row.metadataFetchedAt.getTime() > STALE_IF_ERROR_MS
  ) {
    return null;
  }
  return cachedClientResult(row);
}

async function releaseSafely(
  budget: ClientResolutionBudget,
  leases: readonly BudgetLease[],
): Promise<boolean> {
  if (leases.length === 0) return true;
  try {
    await budget.release(leases);
    return true;
  } catch {
    return false;
  }
}

function timerSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function resolveOAuthClient(input: {
  clientId: string;
  context: ClientResolutionContext;
  budget?: ClientResolutionBudget;
  dependencies?: PublicHttpsFetchDependencies;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ClientResolutionResult> {
  const budget = input.budget ?? createClientResolutionBudget();
  const now = input.now ?? (() => new Date());
  const sleep = input.sleep ?? timerSleep;
  const isStopped = (): boolean =>
    isAborted(input.context) ||
    now().getTime() >= input.context.deadline.getTime();
  let urlLease: BudgetLease | null = null;
  let probes: readonly BudgetLease[] = [];
  let inflight: readonly BudgetLease[] = [];

  let leaderResult: LeaderResultEvidence | undefined;
  let rejectedFetchedAt: Date | null = null;
  const host = URL.canParse(input.clientId)
    ? new URL(input.clientId).host
    : null;

  const failOrStale = async (
    failure: ClientResolutionResult,
    category?: ClientResolutionFailureCategory,
  ): Promise<ClientResolutionResult> => {
    if (
      category === 'validation' ||
      isStopped() ||
      !isRecognizedCimdClient(input.clientId)
    ) {
      return failure;
    }
    const row = await readCachedClient(input.clientId);
    if (isStopped()) return failure;
    const stale = staleReviewedClient(row, now());
    if (stale === null) return failure;
    log.warn('[client-resolution] serving last good metadata', {
      host,
      category: category ?? 'unavailable',
    });
    return stale;
  };

  try {
    const requestAdmission = await budget.admitRequest(input.context);
    if (isStopped()) return unavailable(1);
    if (!requestAdmission.admitted) {
      return unavailable(requestAdmission.retryAfterSeconds);
    }

    const preRegistered = findPreRegisteredClient(input.clientId);
    if (isStopped()) return unavailable(1);
    if (preRegistered !== null) {
      if (isStopped()) return unavailable(1);
      const client = await ensurePreRegisteredClient(preRegistered);
      if (isStopped()) return unavailable(1);
      return client === null ? invalidClient() : { ok: true, client };
    }

    if (
      !isHostedClientMetadataDocumentUrl(input.clientId, input.context.issuer)
    ) {
      return invalidClient();
    }
    if (isStopped()) return unavailable(1);

    const cached = await readCachedClient(input.clientId);
    if (isStopped()) return unavailable(1);
    if (cached !== null) {
      const cachedResult = resolveCachedClient(cached, now());
      if (cachedResult !== null) return cachedResult;
      rejectedFetchedAt = cached.metadataFetchedAt;
    }

    const negativeCache = await budget.checkNegativeCache(
      input.context,
      input.clientId,
    );
    if (isStopped()) return unavailable(1);
    if (!negativeCache.admitted) {
      return await failOrStale(
        isPermanentResolutionFailure(negativeCache.category)
          ? invalidClient()
          : unavailable(negativeCache.retryAfterSeconds),
        negativeCache.category,
      );
    }

    const origin = new URL(new URL(input.clientId).origin);
    urlLease = await budget.claimUrlLease(input.context, input.clientId);
    if (isStopped()) return unavailable(1);
    if (urlLease === null) {
      leaderResult = {
        since: new Date(
          now().getTime() - CLIENT_RESOLUTION_LIMITS.urlLeaseSeconds * 1000,
        ),
        after: rejectedFetchedAt,
      };
      while (now().getTime() < input.context.deadline.getTime()) {
        if (isStopped()) return unavailable(1);
        const waitMs = Math.min(
          250,
          input.context.deadline.getTime() - now().getTime(),
        );
        await sleep(waitMs);
        if (isStopped()) return unavailable(1);
        if (now().getTime() >= input.context.deadline.getTime()) {
          return unavailable(1);
        }

        const polledRow = await readCachedClient(input.clientId);
        if (isStopped()) return unavailable(1);
        if (polledRow !== null) {
          const cachedResult = resolveCachedClient(
            polledRow,
            now(),
            leaderResult,
          );
          if (cachedResult !== null) return cachedResult;
        }

        urlLease = await budget.claimUrlLease(input.context, input.clientId);
        if (isStopped()) return unavailable(1);
        if (urlLease !== null) break;
      }
      if (urlLease === null) return unavailable(1);
    }

    if (isStopped()) return unavailable(1);
    const postClaimRow = await readCachedClient(input.clientId);
    if (isStopped()) return unavailable(1);
    if (postClaimRow !== null) {
      const cachedResult = resolveCachedClient(
        postClaimRow,
        now(),
        leaderResult,
      );
      if (cachedResult !== null) return cachedResult;
    }

    const postClaimNegativeCache = await budget.checkNegativeCache(
      input.context,
      input.clientId,
    );
    if (isStopped()) return unavailable(1);
    if (!postClaimNegativeCache.admitted) {
      return await failOrStale(
        isPermanentResolutionFailure(postClaimNegativeCache.category)
          ? invalidClient()
          : unavailable(postClaimNegativeCache.retryAfterSeconds),
        postClaimNegativeCache.category,
      );
    }

    const lease = urlLease;
    const fetchBudgetMs = (): number =>
      Math.min(
        CLIENT_RESOLUTION_LIMITS.fetchTimeoutMs,
        Math.min(lease.expiresAt.getTime(), input.context.deadline.getTime()) -
          now().getTime() -
          FETCH_SAFETY_MARGIN_MS,
      );
    if (fetchBudgetMs() < MIN_FETCH_BUDGET_MS) return unavailable(1);

    const breakerCheck = await budget.checkBreakers(input.context, origin);
    if (breakerCheck.admitted) probes = breakerCheck.probes;
    if (isStopped()) return unavailable(1);
    if (!breakerCheck.admitted) {
      return await failOrStale(unavailable(breakerCheck.retryAfterSeconds));
    }

    const outboundAdmission = await budget.admitOutbound(input.context);
    if (isStopped()) return unavailable(1);
    if (!outboundAdmission.admitted) {
      return await failOrStale(
        unavailable(outboundAdmission.retryAfterSeconds),
      );
    }

    inflight =
      (await budget.acquireInflight(
        input.context,
        origin,
        urlLease.expiresAt,
      )) ?? [];
    if (isStopped()) return unavailable(1);
    if (inflight.length === 0) return unavailable(1);

    const timeoutMs = fetchBudgetMs();
    if (timeoutMs < MIN_FETCH_BUDGET_MS) return unavailable(1);
    if (isStopped()) return unavailable(1);

    const firstFetch = await fetchClientMetadataDocument(input.clientId, {
      timeoutMs,
      signal: input.context.signal,
      dependencies: input.dependencies,
    });
    const retry =
      !firstFetch.ok &&
      (firstFetch.category === 'status' || firstFetch.category === 'connect') &&
      isRecognizedCimdClient(input.clientId) &&
      !isStopped() &&
      fetchBudgetMs() >= MIN_FETCH_BUDGET_MS;
    const fetched = retry
      ? await fetchClientMetadataDocument(input.clientId, {
          timeoutMs: fetchBudgetMs(),
          signal: input.context.signal,
          dependencies: input.dependencies,
        })
      : firstFetch;
    if (isStopped()) return unavailable(1);
    if (!fetched.ok) {
      return await completeFailure(fetched.category);
    }

    const parsed = parseClientMetadataDocument(fetched.json, input.clientId);
    if (isStopped()) return unavailable(1);
    if (!parsed.ok) {
      log.warn('[client-resolution] metadata document rejected', {
        host,
        category: parsed.category,
      });
      return await completeFailure(parsed.category);
    }

    let persistedClient: ResolvedOAuthClient | null = null;
    const heldLease = urlLease;
    const completion = await budget.completeUrlLease(
      heldLease,
      origin,
      { success: true },
      probes,
      async (tx): Promise<void> => {
        const freshnessSeconds = metadataFreshnessSeconds(
          fetched.headers,
          now(),
        );
        if (isStopped()) throw new Error('client resolution aborted');
        persistedClient = await persistMetadataClient(tx, {
          document: parsed.document,
          fetchedAt: fetched.fetchedAt,
          freshnessSeconds,
        });
        if (isStopped()) throw new Error('client resolution aborted');
      },
    );
    if (completion === 'completed') {
      urlLease = null;
      probes = [];
    }
    if (isStopped()) return unavailable(1);
    if (completion === 'lease_lost' || persistedClient === null) {
      return unavailable(1);
    }
    return { ok: true, client: persistedClient };

    async function completeFailure(
      category: ClientResolutionFailureCategory,
    ): Promise<ClientResolutionResult> {
      if (isStopped() || urlLease === null) {
        return await failOrStale(unavailable(1), category);
      }
      const completion = await budget.completeUrlLease(
        urlLease,
        origin,
        { success: false, category },
        probes,
      );
      if (completion === 'completed') {
        urlLease = null;
        probes = [];
      }
      if (isStopped() || completion === 'lease_lost') {
        return await failOrStale(unavailable(1), category);
      }
      return await failOrStale(
        isPermanentResolutionFailure(category)
          ? invalidClient()
          : unavailable(1),
        category,
      );
    }
  } catch {
    return unavailable(1);
  } finally {
    const outstanding = [
      ...inflight,
      ...(urlLease === null ? [] : [urlLease]),
      ...probes,
    ];
    await releaseSafely(budget, outstanding);
  }
}
