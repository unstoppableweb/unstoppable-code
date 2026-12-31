import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { resolveLinearApiEndpoint } from '@canopy/core-runtime/node/linear/search-issues';
import {
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES,
  CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT,
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  type CanopyCallerDescriptor,
  type CoreIntegrationIssueTrackerConnectionConnectParams,
  type CoreIntegrationIssueTrackerConnectionConnectResult,
  type CoreIntegrationIssueTrackerConnectionDisconnectParams,
  type CoreIntegrationIssueTrackerConnectionDisconnectResult,
  type CoreIntegrationIssueTrackerCredentialCheckParams,
  type CoreIntegrationIssueTrackerCredentialCheckResult,
} from '@canopy/protocol/canopy-core';
import {
  isDesktopEgressGuarded,
  localOnlyBlockedHost,
} from '../local-only/egress-policy';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';

declare const __CANOPY_E2E__: boolean | undefined;
declare const __CANOPY_LINEAR_API_BASE_URL__: string | undefined;

const SAVE = 'core.integration.linear.credential.save';
const CONNECT = 'core.integration.issueTracker.connection.connect';
const DISCONNECT = 'core.integration.issueTracker.connection.disconnect';
const EXECUTION_READ_QUERY = 'core.vault.executionSecret.read';
const ISSUE_TRACKER_SEARCH_QUERY =
  'core.integration.issueTracker.issues.search';
const ISSUE_TRACKER_CHECK_QUERY =
  'core.integration.issueTracker.credential.check';
const ISSUE_TRACKER_PRESENCE_QUERY =
  'core.integration.issueTracker.credential.presence';
const ISSUE_TRACKER_ISSUE_READ_QUERY =
  'core.integration.issueTracker.issue.read';
const ISSUE_TRACKER_KEY_PREFIXES_QUERY =
  'core.integration.issueTracker.keyPrefixes.list';
const ISSUE_TRACKER_IN_EFFECT_QUERY =
  'core.integration.issueTracker.inEffect.get';
const ISSUE_TRACKER_CONNECTIONS_QUERY =
  'core.integration.issueTracker.connections.list';
type IssueTrackerPeerOperation =
  | typeof ISSUE_TRACKER_CONNECTIONS_QUERY
  | typeof ISSUE_TRACKER_IN_EFFECT_QUERY
  | typeof ISSUE_TRACKER_PRESENCE_QUERY
  | typeof ISSUE_TRACKER_ISSUE_READ_QUERY
  | typeof ISSUE_TRACKER_KEY_PREFIXES_QUERY;
type GuardedDaemonOperation =
  | typeof ISSUE_TRACKER_SEARCH_QUERY
  | typeof ISSUE_TRACKER_CHECK_QUERY;
type DaemonPeerOperation =
  | GuardedDaemonOperation
  | IssueTrackerPeerOperation
  | typeof SAVE
  | typeof CONNECT
  | typeof DISCONNECT
  | typeof EXECUTION_READ_QUERY;
const OWNER_ADOPTION_BOUND_MS = 5_000;

export interface DaemonPeer {
  readonly clientInstanceId: string;
  readonly grants: CanopyCallerDescriptor['grants'];
  readonly platforms: Readonly<Record<PlatformOperatingSystem, boolean>>;
  readonly unreachable: () => Error;
  readonly notOffered: () => Error;
}

export const DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS = 45_000;

export const DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS = 30_000;

interface CredentialInstructionOptions {
  readonly signal: AbortSignal;
  readonly metadata: {
    readonly deadlineAt: string;
    readonly idempotencyKey: string;
  };
}

interface CredentialInstruction {
  (
    name: typeof SAVE,
    params: { secret: string },
    options: CredentialInstructionOptions,
  ): Promise<{ configured: boolean }>;
  (
    name: typeof CONNECT,
    params: CoreIntegrationIssueTrackerConnectionConnectParams,
    options: CredentialInstructionOptions,
  ): Promise<CoreIntegrationIssueTrackerConnectionConnectResult>;
  (
    name: typeof DISCONNECT,
    params: CoreIntegrationIssueTrackerConnectionDisconnectParams,
    options: CredentialInstructionOptions,
  ): Promise<CoreIntegrationIssueTrackerConnectionDisconnectResult>;
}

export interface LinearIssueSearchClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction?: CredentialInstruction;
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
  readonly client?: (
    options?: LinearIssueSearchAcquireOptions,
  ) => Promise<LinearIssueSearchClient>;
  readonly adoptOwner?: () => Promise<boolean>;
  readonly isLatched?: () => boolean;
  readonly platform?: () => PlatformOperatingSystem | null;
}

let ownerAdoption: Promise<boolean> | null = null;

export function adoptSurvivingDaemonOwner(): Promise<boolean> {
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
  peer: DaemonPeer,
  getOptions: LinearIssueSearchAcquireOptions | undefined,
  routeOwner: AbortSignal,
): Promise<LinearIssueSearchSession> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: peer.clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: peer.grants,
  };
  return await getElectronDaemonConnections().get(
    caller,
    routeOwner,
    getOptions,
  );
}

function waitIdle(refusal: object, signal: AbortSignal): Promise<boolean> {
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

export function resolveDesktopLinearSearchEndpoint(): string | null {
  const envBaseUrl =
    typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_LINEAR_API_BASE_URL
      : undefined;
  const bundledBaseUrl =
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    typeof __CANOPY_LINEAR_API_BASE_URL__ === 'string'
      ? __CANOPY_LINEAR_API_BASE_URL__
      : undefined;
  return resolveLinearApiEndpoint({
    isE2e: typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__,
    envBaseUrl,
    bundledBaseUrl,
  });
}

async function isEgressBlocked(endpoint: string): Promise<boolean> {
  return (await localOnlyBlockedHost(endpoint)) !== null;
}

export function extractOperationCode(error: unknown): string | undefined {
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

export async function withTrackerChoice<R>(
  isOffered: boolean,
  send: (choice: { readonly trackerChoiceOffered?: true }) => Promise<R>,
): Promise<R> {
  if (!isOffered) return send({});
  try {
    return await send({ trackerChoiceOffered: true });
  } catch (error) {
    if (operationErrorKind(error) !== 'invalid_argument') throw error;
    return send({});
  }
}

function operationErrorKind(error: unknown): unknown {
  const payload: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'payload')
      : undefined;
  return typeof payload === 'object' && payload !== null
    ? Reflect.get(payload, 'kind')
    : undefined;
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

class LinearDaemonUnreachableError extends Error {
  constructor() {
    super('Couldn’t reach Linear. Try again.');
    this.name = 'LinearDaemonUnreachableError';
  }
}

class IssueTrackerDaemonUnreachableError extends Error {
  constructor() {
    super('Couldn’t reach the issue tracker.');
    this.name = 'IssueTrackerDaemonUnreachableError';
  }
}

const LINEAR_PEER: DaemonPeer = {
  clientInstanceId: 'electron-main:linear-issue-search',
  grants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
  platforms: DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS,
  unreachable: () => new LinearDaemonUnreachableError(),
  notOffered: () => new LinearDaemonUnreachableError(),
};

export interface LinearDaemonTarget {
  readonly expectedEndpoint?: string;
  readonly requireGuardedEgress?: boolean;
}

export interface LinearDaemonQueryOptions {
  readonly signal: AbortSignal;
  readonly metadata: { readonly deadlineAt: string };
}

async function connectOffering(
  peer: DaemonPeer,
  operation: DaemonPeerOperation,
  routeOwner: AbortSignal,
  route: LinearIssueSearchRoute,
  signal: AbortSignal,
): Promise<LinearIssueSearchSession> {
  const customClient = route.client;
  const getSession: (
    options?: LinearIssueSearchAcquireOptions,
  ) => Promise<LinearIssueSearchSession> = customClient
    ? async (
        getOptions?: LinearIssueSearchAcquireOptions,
      ): Promise<LinearIssueSearchSession> => ({
        client: await customClient(getOptions),
      })
    : (getOptions?: LinearIssueSearchAcquireOptions) =>
        acquireSession(peer, getOptions, routeOwner);
  let connectedSession = await untilAborted(getSession(), signal);
  if (!connectedSession.client.manifest.has('operations', operation)) {
    const staleHandle: object = customClient
      ? connectedSession.client
      : connectedSession;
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
      throw peer.notOffered();
    }
  }
  return connectedSession;
}

export interface GuardedDaemonQueryPeer {
  readonly peer: DaemonPeer;
  readonly staleCode: string;
  readonly endpoint: IssueTrackerEndpoint;
}

export type IssueTrackerEndpoint = (() => string | null) | 'chosen-by-daemon';

export const ISSUE_TRACKER_DAEMON_PEER: DaemonPeer = {
  clientInstanceId: 'electron-main:issue-tracker-search',
  grants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
  platforms: DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS,
  unreachable: () => new IssueTrackerDaemonUnreachableError(),
  notOffered: () => new IssueTrackerDaemonUnreachableError(),
};

const ISSUE_TRACKER_CREDENTIAL_PEER: DaemonPeer = {
  ...ISSUE_TRACKER_DAEMON_PEER,
  clientInstanceId: 'electron-main:issue-tracker-connection',
  grants: [CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT],
};

export function issueTrackerQueryPeer(
  endpoint: IssueTrackerEndpoint,
): GuardedDaemonQueryPeer {
  return {
    peer: ISSUE_TRACKER_DAEMON_PEER,
    staleCode: CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.credentialStale,
    endpoint,
  };
}

export async function runGuardedDaemonQuery<R>(
  operation: GuardedDaemonOperation,
  routeOwner: AbortSignal,
  deadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    target: LinearDaemonTarget,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
  queryPeer: GuardedDaemonQueryPeer,
): Promise<R> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS[platform]) {
    throw new LinearDaemonUnreachableError();
  }

  const targetEndpoint =
    queryPeer.endpoint === 'chosen-by-daemon'
      ? undefined
      : queryPeer.endpoint();
  if (targetEndpoint === null) throw new LinearDaemonUnreachableError();
  const isTargetBlocked = async (): Promise<boolean> =>
    targetEndpoint !== undefined && (await isEgressBlocked(targetEndpoint));

  if (await isTargetBlocked()) {
    throw new LinearDaemonUnreachableError();
  }

  if (getElectronDaemonHealth().isLatched())
    throw new LinearDaemonUnreachableError();

  const target: LinearDaemonTarget = {
    ...(targetEndpoint === undefined
      ? {}
      : { expectedEndpoint: targetEndpoint }),
    ...(isDesktopEgressGuarded() ? { requireGuardedEgress: true } : {}),
  };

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
      queryPeer.peer,
      operation,
      routeOwner,
      {},
      timeout.signal,
    );
    const connected = connectedSession.client;

    try {
      return await send(connected, target, queryOptions);
    } catch (firstError) {
      if (extractOperationCode(firstError) !== queryPeer.staleCode) {
        throw firstError;
      }
      if (await untilAborted(isTargetBlocked(), timeout.signal)) {
        throw new LinearDaemonUnreachableError();
      }
      return await send(connected, target, queryOptions);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function checkStoredLinearTokenInDaemon(): Promise<CoreIntegrationIssueTrackerCredentialCheckResult> {
  const checkOwner = new AbortController();
  try {
    return await runGuardedDaemonQuery(
      ISSUE_TRACKER_CHECK_QUERY,
      checkOwner.signal,
      DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS,
      (client, target, options) => {
        const params: CoreIntegrationIssueTrackerCredentialCheckParams = {
          providerId: LINEAR_ISSUE_TRACKER_PROVIDER_ID,
          ...target,
        };
        return client.query(ISSUE_TRACKER_CHECK_QUERY, params, options);
      },
      issueTrackerQueryPeer(resolveDesktopLinearSearchEndpoint),
    );
  } catch {
    return { valid: false, errorKind: 'unreachable' };
  } finally {
    checkOwner.abort();
  }
}

export async function runDaemonPeerOperation<R>(
  peer: DaemonPeer,
  operation: DaemonPeerOperation,
  route: LinearIssueSearchRoute,
  deadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
  cancel?: AbortSignal,
): Promise<R> {
  cancel?.throwIfAborted();
  const platform = (route.platform ?? hostPlatform)();
  if (platform === null || !peer.platforms[platform]) throw peer.unreachable();
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw peer.unreachable();
  const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  const peerOwner = new AbortController();
  try {
    const { client } = await connectOffering(
      peer,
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
    peerOwner.abort();
  }
}

export function runIssueTrackerPeerOperation<R>(
  operation: IssueTrackerPeerOperation,
  deadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
  cancel?: AbortSignal,
): Promise<R> {
  return runDaemonPeerOperation(
    ISSUE_TRACKER_DAEMON_PEER,
    operation,
    {},
    deadlineMs,
    send,
    cancel,
  );
}

export function runLinearPeerOperation<R>(
  operation: typeof SAVE | typeof EXECUTION_READ_QUERY,
  deadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
  cancel?: AbortSignal,
): Promise<R> {
  return runDaemonPeerOperation(
    LINEAR_PEER,
    operation,
    {},
    deadlineMs,
    send,
    cancel,
  );
}

export function runIssueTrackerCredentialOperation<R>(
  operation: typeof CONNECT | typeof DISCONNECT,
  deadlineMs: number,
  send: (
    client: LinearIssueSearchClient,
    options: LinearDaemonQueryOptions,
  ) => Promise<R>,
): Promise<R> {
  return runDaemonPeerOperation(
    ISSUE_TRACKER_CREDENTIAL_PEER,
    operation,
    {},
    deadlineMs,
    send,
  );
}
