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
const READ_DEADLINE_MS = 30_000;

export class CollectionSharedDaemonError extends CanopyOperationError {}

export class CollectionSharedOutageError extends CanopyOperationError {}

const wrap = (error: unknown): unknown =>
  error instanceof CanopyClientError
    ? new CollectionSharedDaemonError(error.payload, error)
    : error;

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
  const expectedCloudAccountId = peekCanopyCloudAccountId();
  if (!expectedCloudAccountId) return fallback();
  await beforeSend?.();
  const { client, signal } = conn;
  const daemon = client as unknown as {
    query(op: string, params: unknown, options: object): Promise<unknown>;
    instruction(op: string, params: unknown, options: object): Promise<unknown>;
  };
  const bound = {
    ...params,
    _meta: { expectedCloudAccountId },
  };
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
