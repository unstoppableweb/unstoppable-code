import { createHash } from 'node:crypto';
import { serializedByteLength } from '@canopy/protocol/agents';
import {
  isCuratedAutomationDetail,
  isCuratedAutomationListResponse,
  type CuratedAutomationDetail,
  type CuratedAutomationListResponse,
  type CuratedAutomationSummary,
} from '@canopy/protocol/automation-catalog';
import type { SharedAutomationActionType } from '@canopy/protocol/automations';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import type {
  ListCuratedAutomationsRequest,
  ListCuratedAutomationsResult,
} from '@canopy/desktop-shared/types/curated-automations';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
  resolveCanopyCloudCredentialContextWithCapability,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import {
  assertCurrentCuratedCatalogCredentials,
  curatedCatalogCredentialIdentity,
  CuratedCatalogPageCache,
} from '../canopy-cloud/curated-catalog-cache';
import { getCuratedAutomationsCatalogFilePath } from '../lib/paths';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED as daemonCloudAccount } from '@canopy/core-runtime/node/cloud-account/activation';
import { cloudAccountCredentialDigest } from '../canopy-cloud/daemon-account-route';
import type { CapturedCredential } from '../pipelines/daemon-shared-route';
import { sharedAutomationDaemon } from './daemon-shared-route';

const PREFIX = '/api/v1/curated-automations';
const CATALOG_CAPABILITY = 'automation-catalog-v1';
export const CURATED_AUTOMATION_CACHE_TTL_MS = 5 * 60_000;
class InvalidCatalogResponseError extends Error {}

/**
 * The credential a read was asked under: the daemon admits it only under
 * that credential and account, and refuses it unsent after a switch.
 */
function capturedCredential(
  context: CanopyCloudCredentialContext,
): CapturedCredential {
  return {
    digest: cloudAccountCredentialDigest(context.apiKey),
    ...(context.account && { accountId: context.account.id }),
    // Main serves its cached page on an outage, so a refusal must stay one.
    strict: true,
  };
}

/** A network failure or a server-side (5xx) failure, nothing else. */
function catalogOutage(error: unknown): boolean {
  return (
    error instanceof CanopyCloudClientError &&
    (error.code === 'network-error' ||
      (error.code === 'http-error' &&
        error.status !== undefined &&
        error.status >= 500))
  );
}

function summary(row: CuratedAutomationSummary): CuratedAutomationSummary {
  return {
    key: row.key,
    name: row.name,
    shortDescription: row.shortDescription,
    icon: row.icon,
    triggerKind: row.triggerKind,
    cronExpression: row.cronExpression,
    actionType: row.actionType,
    pipelineSource: row.pipelineSource,
    referencedCuratedPipelineKey: row.referencedCuratedPipelineKey,
    pluginCount: row.pluginCount,
    contentHash: row.contentHash,
    contentSizeBytes: row.contentSizeBytes,
    categories: [...row.categories],
    popular: row.popular,
    sortOrder: row.sortOrder,
    revision: row.revision,
    authorName: row.authorName,
    authorUrl: row.authorUrl,
    docsUrl: row.docsUrl,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const catalogCache = new CuratedCatalogPageCache<CuratedAutomationListResponse>(
  {
    filePath: getCuratedAutomationsCatalogFilePath,
    isResponse: isCuratedAutomationListResponse,
    projectResponse: (response): CuratedAutomationListResponse => ({
      version: 1,
      data: response.data.map(summary),
      nextCursor: response.nextCursor,
    }),
  },
);

const ACTION_TYPES: SharedAutomationActionType[] = [
  'app_advisor_prompt',
  'standalone_prompt',
  'worktree_prompt',
  'worktree_pipeline',
];

function queryString(input: ListCuratedAutomationsRequest): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid curated workflow query.');
  }
  const query = new URLSearchParams();
  const limit = input.limit ?? 25;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid page size.');
  }
  query.set('limit', String(limit));
  for (const [key, max] of [
    ['q', 256],
    ['category', 64],
    ['cursor', 2048],
  ] as const) {
    const value = input[key];
    if (
      value !== undefined &&
      (typeof value !== 'string' || value.length > max)
    ) {
      throw new Error(`Invalid ${key}.`);
    }
    if (value) query.set(key, value);
  }
  if (input.actionType !== undefined) {
    if (!ACTION_TYPES.some((value) => value === input.actionType)) {
      throw new Error('Invalid action type.');
    }
    query.set('actionType', input.actionType);
  }
  if (
    input.forceRefresh !== undefined &&
    typeof input.forceRefresh !== 'boolean'
  ) {
    throw new Error('Invalid refresh request.');
  }
  return query.toString();
}

/**
 * The account a catalog read is asked under. CAN-9910: with the daemon's
 * cloud account selected (every production build) the daemon checks the
 * catalog capability on each read and re-probes the account there, so main
 * neither discovers nor stores capabilities. Unselected E2E builds keep the
 * hosted check, as they keep the hosted read.
 */
export function curatedCatalogContext(): Promise<CanopyCloudCredentialContext> {
  return daemonCloudAccount
    ? resolveCanopyCloudCredentialContext({ preserveAccountReadErrors: true })
    : resolveCanopyCloudCredentialContextWithCapability(CATALOG_CAPABILITY);
}

/** Recommendations consume only the current account's cached default listing. */
export async function readCachedCuratedAutomations(): Promise<CuratedAutomationListResponse | null> {
  const context = await resolveCanopyCloudCredentialContext();
  const cacheKey = `${curatedCatalogCredentialIdentity(context)}:${queryString({})}`;
  const cached = (await catalogCache.read()).find(
    (page) => page.query === cacheKey,
  );
  await assertCurrentCuratedCatalogCredentials(context);
  return cached?.response ?? null;
}

export async function listCuratedAutomations(
  input: ListCuratedAutomationsRequest = {},
  // CAN-9910: the account context the handler resolved (curatedCatalogContext),
  // so the read and its fence are that one account.
  captured?: CanopyCloudCredentialContext,
): Promise<ListCuratedAutomationsResult> {
  const query = queryString(input);
  const context = captured ?? (await resolveCanopyCloudCredentialContext());
  const cacheKey = `${curatedCatalogCredentialIdentity(context)}:${query}`;
  const cached = (await catalogCache.read()).find(
    (page) => page.query === cacheKey,
  );
  // With the daemon selected, a fresh page answers only while the stored
  // account lists the catalog capability; otherwise the read goes to the
  // daemon, which checks it. Unselected builds checked it in main already.
  if (
    !input.forceRefresh &&
    cached &&
    (!daemonCloudAccount ||
      context.capabilities?.includes(CATALOG_CAPABILITY)) &&
    Date.now() - cached.fetchedAt < CURATED_AUTOMATION_CACHE_TTL_MS
  ) {
    await assertCurrentCuratedCatalogCredentials(context);
    return { ...cached.response, stale: false };
  }
  try {
    // CAN-9910: with the daemon's cloud account selected (every production
    // build) the daemon reads the page and nothing is fetched here.
    // Unselected E2E builds keep the hosted client, as the shared lists do.
    const raw: unknown = daemonCloudAccount
      ? await sharedAutomationDaemon.curatedList(
          {
            limit: input.limit ?? 25,
            ...(input.q && { q: input.q }),
            ...(input.category && { category: input.category }),
            ...(input.cursor && { cursor: input.cursor }),
            ...(input.actionType && { actionType: input.actionType }),
          },
          capturedCredential(context),
        )
      : await requestCanopyCloudJson(`${PREFIX}?${query}`, {
          credentialContext: context,
        });
    if (!isCuratedAutomationListResponse(raw)) {
      throw new InvalidCatalogResponseError(
        'Invalid curated workflow catalog response.',
      );
    }
    const response: CuratedAutomationListResponse = {
      version: 1,
      data: raw.data.map(summary),
      nextCursor: raw.nextCursor,
    };
    await assertCurrentCuratedCatalogCredentials(context);
    await catalogCache
      .write({ query: cacheKey, fetchedAt: Date.now(), response })
      .catch(() => undefined);
    return { ...response, stale: false };
  } catch (error) {
    await assertCurrentCuratedCatalogCredentials(context);
    // Only an outage serves the cached page. A refusal (an older daemon
    // without the operation, a grant or sign-in refusal, a 4xx) or an
    // invalid page reaches the caller as it is.
    if (cached && catalogOutage(error))
      return { ...cached.response, stale: true };
    throw error;
  }
}

function validateKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length > 64 || !isCuratedCatalogKey(key)) {
    throw new Error('Invalid curated workflow key.');
  }
}

async function fetchDetailUncached(
  key: string,
  context: CanopyCloudCredentialContext,
): Promise<CuratedAutomationDetail> {
  validateKey(key);
  // CAN-9910: the daemon reads the entry, as it reads the catalog page.
  const raw: unknown = daemonCloudAccount
    ? await sharedAutomationDaemon.curatedGet(key, capturedCredential(context))
    : await requestCanopyCloudJson(`${PREFIX}/${encodeURIComponent(key)}`, {
        credentialContext: context,
      });
  await assertCurrentCuratedCatalogCredentials(context);
  if (!isCuratedAutomationDetail(raw) || raw.key !== key) {
    throw new Error('Invalid curated workflow content.');
  }
  const bytes = serializedByteLength(raw.automation);
  const hash = createHash('sha256')
    .update(JSON.stringify(raw.automation))
    .digest('hex');
  if (bytes !== raw.contentSizeBytes || hash !== raw.contentHash) {
    throw new Error(
      'Curated workflow content failed verification. Refresh the catalog and try again.',
    );
  }
  return {
    ...summary(raw),
    automation: raw.automation,
    ...(raw.package ? { package: raw.package } : {}),
  };
}

const detailReads = new Map<string, Promise<CuratedAutomationDetail>>();

export async function getCuratedAutomation(
  key: string,
  captured?: CanopyCloudCredentialContext,
): Promise<CuratedAutomationDetail> {
  validateKey(key);
  const context = captured ?? (await resolveCanopyCloudCredentialContext());
  const identity = `${curatedCatalogCredentialIdentity(context)}:${key}`;
  const pending = detailReads.get(identity);
  if (pending) return pending;
  const operation = fetchDetailUncached(key, context);
  detailReads.set(identity, operation);
  void operation
    .finally(() => {
      if (detailReads.get(identity) === operation) detailReads.delete(identity);
    })
    .catch(() => undefined);
  return operation;
}
