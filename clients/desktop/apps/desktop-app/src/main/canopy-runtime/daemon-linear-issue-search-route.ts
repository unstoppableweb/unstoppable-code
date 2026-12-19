import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { resolveLinearApiEndpoint } from '@canopy/core-runtime/node/linear';
import { parseLinearIdentifier } from '@canopy/desktop-shared/lib/create-from-reference';
import type { LinearTicketSearchResult } from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  type CanopyCallerDescriptor,
  type CoreIntegrationLinearIssuesSearchParams,
} from '@canopy/protocol/canopy-core';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  parseLinearIssueSearchQuery,
} from '@canopy/protocol/reference-previews';
import { readStoredLinearTokenWithStatus } from '../lib/linear-auth';
import {
  isDesktopEgressGuarded,
  localOnlyBlockedHost,
} from '../local-only/egress-policy';
import { daemonCredentialRoute } from './daemon-credential-route';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';

declare const __CANOPY_E2E__: boolean | undefined;
declare const __CANOPY_LINEAR_API_BASE_URL__: string | undefined;

/*
 * CAN-9905: `settings:search-linear-issues` routes to core-daemon's
 * `core.integration.linear.issues.search` on macOS, Linux and Windows.
 * Main never calls Linear's GraphQL search API directly:
 * - desktop resolves the target endpoint via the shared `resolveLinearApiEndpoint`
 *   helper (failing closed in unconfigured E2E) and sends `expectedEndpoint` so a
 *   mismatched or non-E2E daemon refuses before touching credentials;
 * - desktop local-only/self-host egress policy is enforced before initial dispatch
 *   and again before any retry, and guarded desktops pass `requireGuardedEgress`
 *   so an attached default-profile daemon cannot bypass per-request policy;
 * - the grant requires `peer && window === null`; when reconnecting to a
 *   surviving daemon that does not yet advertise the query, main runs bounded
 *   owner adoption (`getDaemonOwnerSession({ reprobe: true })`) and re-acquires;
 * - if the daemon mirror is stale, or absent while the current desktop store
 *   holds a token (for example after explicit recovery restores `linear-token.enc`),
 *   main seeds once, rechecks egress, and retries with the same wire `deadlineAt`.
 */

const QUERY = 'core.integration.linear.issues.search';
const OWNER_ADOPTION_BOUND_MS = 5_000;

/** Where core-daemon answers Linear issue search: every desktop platform. */
export const DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/**
 * Covers attach, optional owner adoption/seed retry, and both legacy 20 s
 * Linear phases (searchIssues + exact-identifier issue_attachments) with headroom.
 */
export const DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS = 45_000;

export interface LinearIssueSearchClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface LinearIssueSearchAcquireOptions {
  readonly reprobe?: boolean;
  readonly replacing?: readonly object[];
}

export interface LinearIssueSearchSession {
  readonly client: LinearIssueSearchClient;
  readonly close?: () => Promise<void>;
}

export interface LinearIssueSearchRoute {
  readonly session?: (
    options?: LinearIssueSearchAcquireOptions,
  ) => Promise<LinearIssueSearchSession>;
  readonly client?: (
    options?: LinearIssueSearchAcquireOptions,
  ) => Promise<LinearIssueSearchClient>;
  readonly waitIdle?: (
    refusal: object,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly adoptOwner?: () => Promise<boolean>;
  readonly isLatched?: () => boolean;
  readonly resolveEndpoint?: () => string | null;
  readonly isGuardedEgress?: () => boolean;
  readonly isEgressBlocked?: (endpoint: string) => Promise<boolean>;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly seed?: () => Promise<void>;
  /**
   * Checks whether the current desktop store (`linear-token.enc` or legacy
   * desktop store) holds a Linear token when the daemon mirror reports
   * `notAuthenticated` (e.g. after explicit recovery restores the credential).
   */
  readonly hasCurrentStoredToken?: () => Promise<boolean>;
  readonly deadlineMs?: number;
}

const owner = new AbortController();
let ownerAdoption: Promise<boolean> | null = null;

function adoptSurvivingDaemonOwner(): Promise<boolean> {
  ownerAdoption ??= (async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        getDaemonOwnerSession({ reprobe: true }).then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), OWNER_ADOPTION_BOUND_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      ownerAdoption = null;
    }
  })();
  return ownerAdoption;
}

async function acquireSession(
  getOptions?: LinearIssueSearchAcquireOptions,
): Promise<LinearIssueSearchSession> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:linear-issue-search',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
  };
  return await getElectronDaemonConnections().get(
    caller,
    owner.signal,
    getOptions,
  );
}

function defaultWaitIdle(
  refusal: object,
  signal: AbortSignal,
): Promise<boolean> {
  return (
    getElectronDaemonConnections().idle?.(refusal, signal) ??
    Promise.resolve(false)
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function resolveDesktopLinearSearchEndpoint(options?: {
  readonly isE2e?: boolean;
  readonly envBaseUrl?: string;
  readonly bundledBaseUrl?: string;
}): string | null {
  const envBaseUrl =
    options?.envBaseUrl ??
    (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_LINEAR_API_BASE_URL
      : undefined);
  const bundledBaseUrl =
    options?.bundledBaseUrl ??
    (typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    typeof __CANOPY_LINEAR_API_BASE_URL__ === 'string'
      ? __CANOPY_LINEAR_API_BASE_URL__
      : undefined);
  return resolveLinearApiEndpoint({
    isE2e:
      options?.isE2e ??
      (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__),
    envBaseUrl,
    bundledBaseUrl,
  });
}

async function defaultIsEgressBlocked(endpoint: string): Promise<boolean> {
  return (await localOnlyBlockedHost(endpoint)) !== null;
}

async function defaultHasCurrentStoredToken(): Promise<boolean> {
  const read = await readStoredLinearTokenWithStatus();
  return read.status === 'ok' && Boolean(read.value?.trim());
}

function extractOperationCode(error: unknown): string | undefined {
  if (error instanceof CanopyClientError) return error.payload.code;
  if (typeof error === 'object' && error !== null) {
    const payload: unknown = Reflect.get(error, 'payload');
    if (typeof payload === 'object' && payload !== null) {
      const code: unknown = Reflect.get(payload, 'code');
      if (typeof code === 'string') return code;
    }
    const directCode: unknown = Reflect.get(error, 'code');
    if (typeof directCode === 'string') return directCode;
  }
  return undefined;
}

function mapExactIdentifierError(error: unknown): Error {
  const code = extractOperationCode(error);
  if (code === 'core.integration.notAuthenticated') {
    return Object.defineProperty(
      new Error('Connect Linear to look up this issue.'),
      'cause',
      { value: error, configurable: true },
    );
  }
  if (code === 'core.integration.linear.unauthorized') {
    return Object.defineProperty(
      new Error('Reconnect Linear to look up this issue.'),
      'cause',
      { value: error, configurable: true },
    );
  }
  if (code === 'core.integration.linear.rateLimited') {
    const rateLimited = Object.defineProperty(
      new Error('Linear is rate limiting requests. Try again shortly.'),
      'cause',
      { value: error, configurable: true },
    );
    classifyError(rateLimited, 'external.rate_limited');
    return rateLimited;
  }
  return Object.defineProperty(
    new Error('Couldn’t reach Linear. Try again.'),
    'cause',
    { value: error, configurable: true },
  );
}

async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject): void => {
    onAbort = (): void =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Linear issue search aborted.'),
      );
  });
  if (signal.aborted) onAbort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function searchLinearIssuesInDaemon(
  rawQuery: unknown,
  route: LinearIssueSearchRoute = {},
): Promise<LinearTicketSearchResult[]> {
  const normalizedQuery = parseLinearIssueSearchQuery(rawQuery);
  if (normalizedQuery === null) return [];

  const rawIdentifier =
    parseLinearIdentifier(normalizedQuery) ??
    parseLinearIdentifier(normalizedQuery.toUpperCase());
  const identifier =
    rawIdentifier &&
    LINEAR_ISSUE_IDENTIFIER_PATTERN.test(rawIdentifier.toUpperCase())
      ? rawIdentifier.toUpperCase()
      : null;

  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS[platform]) {
    if (identifier) throw new Error('Couldn’t reach Linear. Try again.');
    return [];
  }

  const targetEndpoint = (
    route.resolveEndpoint ?? resolveDesktopLinearSearchEndpoint
  )();
  if (targetEndpoint === null) {
    if (identifier) throw new Error('Couldn’t reach Linear. Try again.');
    return [];
  }

  const checkEgress = route.isEgressBlocked ?? defaultIsEgressBlocked;
  if (await checkEgress(targetEndpoint)) {
    if (identifier) throw new Error('Couldn’t reach Linear. Try again.');
    return [];
  }

  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) {
    if (identifier) throw new Error('Couldn’t reach Linear. Try again.');
    return [];
  }

  const guarded = (route.isGuardedEgress ?? isDesktopEgressGuarded)();
  const params: CoreIntegrationLinearIssuesSearchParams = {
    query: normalizedQuery,
    ...(identifier ? { exactIdentifier: identifier } : {}),
    expectedEndpoint: targetEndpoint,
    ...(guarded ? { requireGuardedEgress: true } : {}),
  };

  const deadlineMs = route.deadlineMs ?? DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS;
  const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error('Linear issue search timed out.')),
    deadlineMs,
  );
  timer.unref?.();

  const customClient = route.client;
  const getSession: (
    options?: LinearIssueSearchAcquireOptions,
  ) => Promise<LinearIssueSearchSession> = route.session
    ? route.session
    : customClient
      ? async (
          getOptions?: LinearIssueSearchAcquireOptions,
        ): Promise<LinearIssueSearchSession> => ({
          client: await customClient(getOptions),
        })
      : acquireSession;
  const waitIdle = route.waitIdle ?? defaultWaitIdle;
  const queryOptions = {
    signal: timeout.signal,
    metadata: { deadlineAt },
  };

  try {
    let connectedSession = await untilAborted(getSession(), timeout.signal);
    if (!connectedSession.client.manifest.has('operations', QUERY)) {
      const staleHandle: object =
        route.session || !route.client
          ? connectedSession
          : connectedSession.client;
      await connectedSession.close?.().catch(() => undefined);
      const adopt = route.adoptOwner ?? adoptSurvivingDaemonOwner;
      const adopted = await untilAborted(adopt(), timeout.signal);
      if (adopted) {
        const replacing: readonly object[] = [staleHandle];
        for (;;) {
          try {
            connectedSession = await untilAborted(
              getSession({ reprobe: true, replacing }),
              timeout.signal,
            );
            break;
          } catch (error) {
            if (
              !timeout.signal.aborted &&
              typeof error === 'object' &&
              error !== null &&
              (await waitIdle(error, timeout.signal))
            ) {
              continue;
            }
            throw error;
          }
        }
      }
      if (!connectedSession.client.manifest.has('operations', QUERY)) {
        if (identifier) throw new Error('Couldn’t reach Linear. Try again.');
        return [];
      }
    }
    const connected = connectedSession.client;

    const sendRetryAfterSeed = async (): Promise<
      LinearTicketSearchResult[]
    > => {
      const runSeed =
        route.seed ?? ((): Promise<void> => daemonCredentialRoute.seed());
      await untilAborted(runSeed(), timeout.signal);
      if (await untilAborted(checkEgress(targetEndpoint), timeout.signal)) {
        if (identifier) throw new Error('Couldn’t reach Linear. Try again.');
        return [];
      }
      const retried = await connected.query(QUERY, params, queryOptions);
      return retried.issues;
    };

    try {
      const result = await connected.query(QUERY, params, queryOptions);
      return result.issues;
    } catch (firstError) {
      const code = extractOperationCode(firstError);
      if (code === 'core.integration.linear.credentialStale') {
        return await sendRetryAfterSeed();
      }
      if (code === 'core.integration.notAuthenticated') {
        const hasToken =
          route.hasCurrentStoredToken ?? defaultHasCurrentStoredToken;
        if (await untilAborted(hasToken(), timeout.signal)) {
          return await sendRetryAfterSeed();
        }
      }
      throw firstError;
    }
  } catch (error) {
    if (identifier) throw mapExactIdentifierError(error);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
