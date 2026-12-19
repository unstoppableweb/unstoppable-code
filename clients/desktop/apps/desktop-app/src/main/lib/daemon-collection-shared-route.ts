import { CanopyClientError } from '@canopy/core-client';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_SCHEMA_REVISIONS,
  CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';
import { daemonUnavailableError } from './daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * CAN-9911 T04: hosted Collection sharing is served by core-daemon on macOS,
 * Linux and Windows: hosted HTTP calls under the daemon's cloud account, and
 * share links through the daemon's Collection store.
 */
export const DAEMON_COLLECTION_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type CollectionSharedRouted<T> =
  | { readonly routed: true; readonly result: unknown }
  | { readonly routed: false; readonly result: T };

type Route = <T>(
  params: Record<string, unknown>,
  inProcess: () => Promise<T>,
  beforeSend?: () => Promise<void>,
  failClosed?: boolean,
) => Promise<CollectionSharedRouted<T>>;

const CONSUMER = 'catalog_plugin_shared' as const;
const PREFIX = 'core.catalog.collection.shared.';
const owner = new AbortController();
/** How long a read waits on the daemon before it counts as a lost session. */
const READ_DEADLINE_MS = 30_000;

/** A failure the daemon answered for one of these ops (never an in-process one). */
export class CollectionSharedDaemonError extends CanopyOperationError {}

/**
 * A window's call the daemon could not take before anything was sent
 * (CAN-9913 7.11be): code-free, retryable `unavailable`, classified so IPC
 * presents it as the service's Try again, never a defect.
 */
export class CollectionSharedOutageError extends CanopyOperationError {}

const wrap = (error: unknown): unknown =>
  error instanceof CanopyClientError
    ? new CollectionSharedDaemonError(error.payload, error)
    : error;

/**
 * The only daemon failures main runs in process: typed refusals the daemon
 * answers before any cloud request (`true`), or a lease that lapsed before
 * the op ran (`'outage'`). Anything else may follow a sent write, and running
 * it again would write to the cloud twice.
 */
function declinedBeforeSend(error: unknown): boolean | 'outage' {
  if (!(error instanceof CanopyClientError)) return false;
  const { kind, code, message } = error.payload;
  return (
    code === `${PREFIX}accountMismatch` ||
    (kind === 'capability_unavailable' && code === `${PREFIX}hostUnattached`) ||
    (kind === 'not_found' &&
      code === undefined &&
      message === DAEMON_LEASE_REQUIRED_MESSAGE &&
      'outage')
  );
}

/** Whether a failed write may have reached the cloud. */
function maySentWrite(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return true;
  const { kind, details } = error.payload;
  if (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    typeof details['httpStatus'] === 'number'
  )
    return kind !== 'unauthenticated' && kind !== 'permission_denied';
  return ![
    'invalid_argument',
    'capability_unavailable',
    'permission_denied',
    'unauthenticated',
  ].includes(kind);
}

/**
 * Routes one share op to the daemon, or runs `inProcess` when the daemon
 * cannot take it before anything is sent (not selected, latched, unreachable,
 * another data root spelling, the op not offered, no signed-in account to
 * bind, or a typed decline before any cloud call). `beforeSend` runs main's
 * checks once the session is ready, just before the call; a write already
 * sent is never run again in process. Writes mark the enclosing
 * `trackCloudWrites` scope as the in-process client does.
 *
 * CAN-9913 PR 7.11be: with `failClosed` (this computer's own windows), a
 * daemon outage before anything is sent (latched, unreachable, a dropped
 * read session, a lapsed lease) refuses as retryable `unavailable` with no
 * operation code, and nothing runs in process. Remote Control and App
 * Advisor keep the in-process fallback.
 */
async function routeCollectionShared<T>(
  name: string,
  params: Record<string, unknown>,
  inProcess: () => Promise<T>,
  beforeSend?: () => Promise<void>,
  failClosed?: boolean,
): Promise<CollectionSharedRouted<T>> {
  const fallback = async (): Promise<CollectionSharedRouted<T>> => ({
    routed: false,
    result: await inProcess(),
  });
  const outage = (): Promise<CollectionSharedRouted<T>> =>
    failClosed
      ? Promise.reject(
          classifyError(
            new CollectionSharedOutageError(daemonUnavailableError().payload),
            'external.service_unavailable',
          ),
        )
      : fallback();
  const write = !/\.(list|get)$/.test(name);
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return fallback();
  }
  const health = getElectronDaemonHealth();
  if (!DAEMON_COLLECTION_SHARED_PLATFORMS[platform]) return fallback();
  if (health.isLatched()) return outage();
  health.setConsumerEnabled(CONSUMER, true);
  let conn:
    | Awaited<
        ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
      >
    | undefined;
  try {
    let context: Awaited<ReturnType<typeof getElectronDaemonFilesContext>>;
    try {
      context = await getElectronDaemonFilesContext();
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    if (await isSameDataRoot(context.canonicalDataRoot, getDataDir())) {
      const candidate = await getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: write
            ? 'electron-main:collection-shared-write'
            : 'electron-main:collection-shared-read',
          authorityId: context.authorityId,
          interfaceKind: 'desktop',
          // Peer-only grants: the daemon gives them to this proven desktop
          // peer alone, so another peer sees the op unadvertised.
          grants: [
            write
              ? CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT
              : CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
          ],
        },
        owner.signal,
      );
      if (
        candidate.client.manifest.has('operations', name) &&
        // CAN-10044 rule C2: a daemon before revision 2 refuses `pluginPins`,
        // so a pinned write stays in process there (unpinned ones don't).
        (params['pluginPins'] === undefined ||
          (candidate.client.manifest.schemaRevisions?.get(name) ?? 1) >=
            (CORE_CATALOG_COLLECTION_SHARED_SCHEMA_REVISIONS[name] ?? 1))
      )
        conn = candidate;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason === null) throw wrap(error);
    health.noteFallback(CONSUMER, reason);
    return outage();
  }
  if (!conn) return fallback();
  // Bind the call to the account main is signed in as: the daemon refuses
  // before any cloud call when its credential is another account's.
  const expectedCloudAccountId = peekCanopyCloudAccountId();
  if (!expectedCloudAccountId) return fallback();
  await beforeSend?.();
  const { client, signal } = conn;
  // Each op's own schema checks `bound` and the reply on both ends.
  const daemon = client as unknown as {
    query(op: string, params: unknown, options: object): Promise<unknown>;
    instruction(op: string, params: unknown, options: object): Promise<unknown>;
  };
  const bound = {
    ...params,
    _meta: { expectedCloudAccountId },
  };
  // A read the daemon never answers counts as a lost session at its
  // deadline, so it can't hold a list lane for good (CAN-9913 7.11be).
  const deadline = AbortSignal.timeout(READ_DEADLINE_MS);
  try {
    const result = write
      ? await daemon.instruction(name, bound, { signal })
      : await daemon.query(name, bound, {
          signal: AbortSignal.any([signal, deadline]),
        });
    if (write) noteCloudWriteSent();
    return { routed: true, result };
  } catch (error) {
    const declined = declinedBeforeSend(error);
    if (declined) return declined === 'outage' ? outage() : fallback();
    if (!write) {
      const tagged =
        (client.signal.aborted || deadline.aborted) && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      const reason = daemonUnreachableReason(tagged);
      if (reason !== null) {
        health.noteFallback(CONSUMER, reason);
        return outage();
      }
    } else if (maySentWrite(error)) {
      noteCloudWriteSent();
    }
    throw wrap(error);
  }
}

/** The seven hosted share ops, each by its operation name. */
export const daemonCollectionShared: Readonly<
  Record<
    | 'list'
    | 'get'
    | 'create'
    | 'update'
    | 'delete'
    | 'publishToPublic'
    | 'revokePublic',
    Route
  >
> = {
  list: (...args) =>
    routeCollectionShared('core.catalog.collection.shared.list', ...args),
  get: (...args) =>
    routeCollectionShared('core.catalog.collection.shared.get', ...args),
  create: (...args) =>
    routeCollectionShared('core.catalog.collection.shared.create', ...args),
  update: (...args) =>
    routeCollectionShared('core.catalog.collection.shared.update', ...args),
  delete: (...args) =>
    routeCollectionShared('core.catalog.collection.shared.delete', ...args),
  publishToPublic: (...args) =>
    routeCollectionShared(
      'core.catalog.collection.shared.publishToPublic',
      ...args,
    ),
  revokePublic: (...args) =>
    routeCollectionShared(
      'core.catalog.collection.shared.revokePublic',
      ...args,
    ),
};
