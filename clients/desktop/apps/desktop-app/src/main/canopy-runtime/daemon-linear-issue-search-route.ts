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
  type CoreIntegrationLinearCredentialCheckResult,
  type CoreIntegrationLinearIssuesSearchParams,
} from '@canopy/protocol/canopy-core';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  parseLinearIssueSearchQuery,
} from '@canopy/protocol/reference-previews';
import { readStoredLinearTokenWithStatus } from '../lib/linear-auth';
import { LINEAR_TOKEN_OWNED_CUSTODY } from '../lib/linear-token-owned-custody';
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
 *
 * CAN-10582: the saved-token check (`core.integration.linear.credential.check`)
 * takes the same route, shared session, grant and guards. Each check runs
 * under its own owner, ended when it settles: the pool keys a route handle by
 * owner, so a check closing its handle (an older daemon lacking the check)
 * never ends a search's or another check's calls on the shared socket.
 *
 * CAN-10593: under owned custody (`LINEAR_TOKEN_OWNED_CUSTODY`) the daemon's
 * vault is the key's only authority, so "nothing saved" is final: main never
 * probes its legacy file to seed and retry, which after a clear would only
 * loop on a stale error; a stale answer retries once, unseeded. The presence
 * read and main's q-10 Linear read take the same session, grant and owner
 * adoption (`runLinearPeerQuery`).
 */

const QUERY = 'core.integration.linear.issues.search';
const CHECK_QUERY = 'core.integration.linear.credential.check';
const PRESENCE_QUERY = 'core.integration.linear.credential.presence';
const EXECUTION_READ_QUERY = 'core.vault.executionSecret.read';
type LinearDaemonOperation =
  | typeof QUERY
  | typeof CHECK_QUERY
  | typeof PRESENCE_QUERY
  | typeof EXECUTION_READ_QUERY;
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

/** Covers attach, owner adoption, a seed retry, and one 20 s viewer probe. */
export const DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS = 30_000;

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
  /** `owner` is the operation's own: the pool keys a route handle by it. */
  readonly session?: (
    options: LinearIssueSearchAcquireOptions | undefined,
    owner: AbortSignal,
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
  /** Test seam; defaults to `LINEAR_TOKEN_OWNED_CUSTODY`. */
  readonly ownedCustody?: boolean;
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
  getOptions: LinearIssueSearchAcquireOptions | undefined,
  routeOwner: AbortSignal,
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
    routeOwner,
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

const LINEAR_UNREACHABLE_TEXT = 'Couldn’t reach Linear. Try again.';

/** The query never reached the daemon's handler. */
class LinearDaemonUnreachableError extends Error {
  constructor() {
    super(LINEAR_UNREACHABLE_TEXT);
    this.name = 'LinearDaemonUnreachableError';
  }
}

/** The endpoint and egress guards every Linear daemon query carries. */
interface LinearDaemonTarget {
  readonly expectedEndpoint: string;
  readonly requireGuardedEgress?: boolean;
}

interface LinearDaemonQueryOptions {
  readonly signal: AbortSignal;
  readonly metadata: { readonly deadlineAt: string };
}

/**
 * The route's session, once it offers `operation`: a surviving daemon that
 * lacks it gets one bounded owner adoption and a re-acquire. Throws
 * `LinearDaemonUnreachableError` when it still doesn't offer it.
 */
async function connectOffering(
  operation: LinearDaemonOperation,
  routeOwner: AbortSignal,
  route: LinearIssueSearchRoute,
  signal: AbortSignal,
): Promise<LinearIssueSearchSession> {
  const customSession = route.session;
  const customClient = route.client;
  const getSession: (
    options?: LinearIssueSearchAcquireOptions,
  ) => Promise<LinearIssueSearchSession> = customSession
    ? (getOptions?: LinearIssueSearchAcquireOptions) =>
        customSession(getOptions, routeOwner)
    : customClient
      ? async (
          getOptions?: LinearIssueSearchAcquireOptions,
        ): Promise<LinearIssueSearchSession> => ({
          client: await customClient(getOptions),
        })
      : (getOptions?: LinearIssueSearchAcquireOptions) =>
          acquireSession(getOptions, routeOwner);
  const waitIdle = route.waitIdle ?? defaultWaitIdle;
  let connectedSession = await untilAborted(getSession(), signal);
  if (!connectedSession.client.manifest.has('operations', operation)) {
    const staleHandle: object =
      route.session || !route.client
        ? connectedSession
        : connectedSession.client;
    await connectedSession.close?.().catch(() => undefined);
    const adopt = route.adoptOwner ?? adoptSurvivingDaemonOwner;
    const adopted = await untilAborted(adopt(), signal);
    if (adopted) {
      const replacing: readonly object[] = [staleHandle];
      for (;;) {
        try {
          connectedSession = await untilAborted(
            getSession({ reprobe: true, replacing }),
            signal,
          );
          break;
        } catch (error) {
          if (
            !signal.aborted &&
            typeof error === 'object' &&
            error !== null &&
            (await waitIdle(error, signal))
          ) {
            continue;
          }
          throw error;
        }
      }
    }
    if (!connectedSession.client.manifest.has('operations', operation)) {
      throw new LinearDaemonUnreachableError();
    }
  }
  return connectedSession;
}

/**
 * One Linear daemon query with the guards above: platform, endpoint and egress
 * checks before attach, owner adoption when the daemon lacks `operation`, and
 * one seed-and-retry for a stale or unseeded mirror. Throws
 * `LinearDaemonUnreachableError` when it never reached the daemon's handler,
 * and the daemon's error otherwise.
 */
async function runLinearDaemonQuery<R>(
  operation: typeof QUERY | typeof CHECK_QUERY,
  /** Its route handle's owner, so closing it never ends another operation's. */
  routeOwner: AbortSignal,
  route: LinearIssueSearchRoute,
  defaultDeadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    target: LinearDaemonTarget,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
  /** A result that reports no saved key, as `notAuthenticated` does for search. */
  reportsNothingSaved: (result: R) => boolean = (): boolean => false,
): Promise<R> {
  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS[platform]) {
    throw new LinearDaemonUnreachableError();
  }

  const targetEndpoint = (
    route.resolveEndpoint ?? resolveDesktopLinearSearchEndpoint
  )();
  if (targetEndpoint === null) throw new LinearDaemonUnreachableError();

  const checkEgress = route.isEgressBlocked ?? defaultIsEgressBlocked;
  if (await checkEgress(targetEndpoint)) {
    throw new LinearDaemonUnreachableError();
  }

  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw new LinearDaemonUnreachableError();

  const guarded = (route.isGuardedEgress ?? isDesktopEgressGuarded)();
  const target: LinearDaemonTarget = guarded
    ? { expectedEndpoint: targetEndpoint, requireGuardedEgress: true }
    : { expectedEndpoint: targetEndpoint };

  const deadlineMs = route.deadlineMs ?? defaultDeadlineMs;
  const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error('Linear issue search timed out.')),
    deadlineMs,
  );
  timer.unref?.();

  const queryOptions: LinearDaemonQueryOptions = {
    signal: timeout.signal,
    metadata: { deadlineAt },
  };

  try {
    const connectedSession = await connectOffering(
      operation,
      routeOwner,
      route,
      timeout.signal,
    );
    const connected = connectedSession.client;

    // Owned custody (CAN-10593) never seeds: the vault holds the only copy,
    // so a stale answer (a save landed between resolve and admission) just
    // asks once more, and main never reads its legacy file.
    const ownedCustody = route.ownedCustody ?? LINEAR_TOKEN_OWNED_CUSTODY;
    const sendRetryAfterSeed = async (): Promise<R> => {
      if (!ownedCustody) {
        const runSeed =
          route.seed ?? ((): Promise<void> => daemonCredentialRoute.seed());
        await untilAborted(runSeed(), timeout.signal);
      }
      if (await untilAborted(checkEgress(targetEndpoint), timeout.signal)) {
        throw new LinearDaemonUnreachableError();
      }
      return await send(connected, target, queryOptions);
    };

    // An unseeded mirror while main's store holds a key (for example after
    // explicit recovery restores `linear-token.enc`) seeds once, as stale does.
    // Owned custody never asks: the vault's answer is final.
    const storeHoldsKey = async (): Promise<boolean> =>
      !ownedCustody &&
      (await untilAborted(
        (route.hasCurrentStoredToken ?? defaultHasCurrentStoredToken)(),
        timeout.signal,
      ));

    let first: R;
    try {
      first = await send(connected, target, queryOptions);
    } catch (firstError) {
      const code = extractOperationCode(firstError);
      if (code === 'core.integration.linear.credentialStale') {
        return await sendRetryAfterSeed();
      }
      if (
        code === 'core.integration.notAuthenticated' &&
        (await storeHoldsKey())
      ) {
        return await sendRetryAfterSeed();
      }
      throw firstError;
    }
    if (reportsNothingSaved(first) && (await storeHoldsKey())) {
      return await sendRetryAfterSeed();
    }
    return first;
  } finally {
    clearTimeout(timer);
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

  try {
    return await runLinearDaemonQuery(
      QUERY,
      owner.signal,
      route,
      DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS,
      async (client, target, options) => {
        const params: CoreIntegrationLinearIssuesSearchParams = {
          query: normalizedQuery,
          ...(identifier ? { exactIdentifier: identifier } : {}),
          ...target,
        };
        return (await client.query(QUERY, params, options)).issues;
      },
    );
  } catch (error) {
    if (!identifier) return [];
    throw error instanceof LinearDaemonUnreachableError
      ? new Error(LINEAR_UNREACHABLE_TEXT)
      : mapExactIdentifierError(error);
  }
}

/**
 * CAN-10582: the saved Linear token's verdict from core-daemon, so the token
 * never leaves main. `errorKind: 'absent'` means nothing is saved; any failure
 * to reach the daemon's handler is an unreachable verdict, with no in-process
 * probe.
 */
export async function checkStoredLinearTokenInDaemon(
  route: LinearIssueSearchRoute = {},
): Promise<CoreIntegrationLinearCredentialCheckResult> {
  const checkOwner = new AbortController();
  try {
    return await runLinearDaemonQuery(
      CHECK_QUERY,
      checkOwner.signal,
      route,
      DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS,
      (client, target, options) => client.query(CHECK_QUERY, target, options),
      (verdict) => !verdict.valid && verdict.errorKind === 'absent',
    );
  } catch {
    return { valid: false, errorKind: 'unreachable' };
  } finally {
    // Drops this check's route handle; the shared session stays.
    checkOwner.abort();
  }
}

/**
 * CAN-10593: one peer-only Linear vault query (presence or main's q-10
 * read), with the platform and latch checks, the deadline and the owner
 * adoption the search takes, under its own route owner. No endpoint or
 * egress guard: neither query leaves the machine. `cancel`, the caller's
 * own signal, ends it as the deadline does. Throws
 * `LinearDaemonUnreachableError` when it never reached the daemon's handler,
 * and the daemon's error otherwise.
 */
export async function runLinearPeerQuery<R>(
  operation: typeof PRESENCE_QUERY | typeof EXECUTION_READ_QUERY,
  route: LinearIssueSearchRoute,
  defaultDeadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
  cancel?: AbortSignal,
): Promise<R> {
  cancel?.throwIfAborted();
  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS[platform])
    throw new LinearDaemonUnreachableError();
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw new LinearDaemonUnreachableError();
  const deadlineMs = route.deadlineMs ?? defaultDeadlineMs;
  const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  const peerOwner = new AbortController();
  try {
    const { client } = await connectOffering(
      operation,
      peerOwner.signal,
      route,
      signal,
    );
    return await untilAborted(
      send(client, { signal, metadata: { deadlineAt } }),
      signal,
    );
  } finally {
    // Drops this query's route handle; the shared session stays.
    peerOwner.abort();
  }
}
