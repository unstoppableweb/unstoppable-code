import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CATALOG_COLLECTION_STORE_GRANT,
  CATALOG_GRANTS,
  CatalogCollectionStoreIdSchema,
  collectionEntryId,
  type CatalogCollectionStoreConfig,
  type CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  noteCollectionEntryDeleteInDaemon,
  noteCollectionEntryWriteInDaemon,
  readCollectionSharedSource,
} from '../collections/collection-store';
import { daemonHostPlatform } from '../lib/daemon-mcp-curated-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resourceContextRefusalReason } from '../lib/resource-context-error';
import { getObservabilityService } from '../observability';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import {
  isDaemonRoutableCaller,
  isDaemonRoutableWindowCaller,
} from './daemon-routable-caller';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * CAN-9911 S-E1: core-daemon serves `core.catalog.entry.delete` and the
 * management read for main's own windows (CAN-8983); main runs one itself
 * only before the send or on `capability_unavailable`. CAN-9911 S-E2: also
 * the entry read and upsert; the daemon's guard checks every one of them, and
 * main checks nothing before the send (cutover). CAN-9913 evict8: a window's
 * outage (latched, unreachable, data root, lapsed lease) refuses instead.
 */
export const DAEMON_COLLECTION_ENTRY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

type GetHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS
>['core.catalog.entry.get'];
type Instructions = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS
>;
type DeleteHandler = Instructions['core.catalog.entry.delete'];
type UpsertHandler = Instructions['core.catalog.entry.upsert'];

const owner = new AbortController();
/** The daemon's principal for main's peer; the fallback's receipts too. */
const RECEIPT_PRINCIPAL = 'local-user';
const asReceiptPeer = <C extends { caller: object }>(context: C): C => ({
  ...context,
  caller: { ...context.caller, principalId: RECEIPT_PRINCIPAL },
});
/** Same-key deletes: the source to drop once (`false`: dropped), sends, an unknown outcome. */
type Calls = {
  source: Parameters<typeof noteCollectionEntryDeleteInDaemon>[1] | false;
  unknown: boolean;
  calls: number;
  sends: Set<Promise<unknown>>;
};
const byKey = new Map<string, Calls>();
const FRESH = { source: null, unknown: false, calls: 0 };
const storeIdOf = (entryId: string): string =>
  entryId.slice(collectionEntryId('').length);
const unreadable = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
    message: "This collection's stored copy can't be read.",
    retry: { kind: 'never' },
  });

/**
 * CAN-9913 evict8: the outage error for a window of this computer (window IPC
 * or, past the routable gate, the main surface's relay); the App Advisor
 * relay, Remote Control and agents get none. The op's error contract carries
 * no idempotency key in its details.
 */
const outage = (
  caller: Parameters<typeof isDaemonRoutableWindowCaller>[0] | true,
  kind: 'same_request' | 'same_idempotency_key' | 'never',
): CanopyOperationError | undefined =>
  caller === true ||
  caller?.principalId === 'local-desktop-renderer:main' ||
  isDaemonRoutableWindowCaller(caller)
    ? new CanopyOperationError({
        kind: 'unavailable',
        message: "The app's background service isn't available. Try again.",
        retry: { kind },
      })
    : undefined;

/**
 * CAN-9911 R1: the daemon guard's policy denial (`permission_denied` with the
 * op's entryUnreadable code) reads as main's own refusal, and main records
 * `resource_context_denied` from its reason as its policy service does.
 */
function deniedByDaemonGuard(error: unknown): boolean {
  if (
    !(error instanceof CanopyClientError) ||
    error.payload.kind !== 'permission_denied' ||
    error.payload.code !== CATALOG_COLLECTION_ERROR_CODES.entryUnreadable
  )
    return false;
  const reason = resourceContextRefusalReason(error);
  if (
    reason === 'context-mismatch' ||
    reason === 'access-removed' ||
    reason === 'unknown-provenance' ||
    reason === 'unsupported-target'
  )
    getObservabilityService().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'resource_context_denied',
      sessionKey: 'resource-context-policy',
      projectId: '',
      worktreeId: '',
      chatId: '',
      providerType: 'unknown',
      reason,
    });
  return true;
}

/** Main's peer session, or null before the send; an outage throws `closed`. */
async function session(
  op: string,
  closed?: CanopyOperationError,
): Promise<ElectronDaemonClient | null> {
  const os = daemonHostPlatform();
  if (!os || !DAEMON_COLLECTION_ENTRY_PLATFORMS[os]) return null;
  const health = getElectronDaemonHealth();
  if (closed && health.isLatched()) throw closed;
  if (health.isLatched()) return null;
  health.setConsumerEnabled('collection_store', true);
  try {
    const context = await getElectronDaemonFilesContext().catch(
      (error: unknown) => {
        throw markUnreachable(error, 'host_unavailable');
      },
    );
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
      if (closed) throw closed;
      return null;
    }
    const { client } = await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:collection-entries',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [
          CATALOG_GRANTS.read,
          CATALOG_GRANTS.write,
          CATALOG_COLLECTION_STORE_GRANT,
        ],
      },
      owner.signal,
    );
    if (!client.manifest.has('operations', op)) return null;
    return client;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason === null) throw error;
    health.noteFallback('collection_store', reason);
    if (closed) throw closed;
    return null;
  }
}

const STOPPED =
  "The app's background service stopped before it answered. Reload the collection and try again.";

/** The daemon's answer, or `declined` for its typed refusal before any effect. */
async function sent<T>(
  client: ElectronDaemonClient,
  write: boolean,
  closed: CanopyOperationError | undefined,
  call: () => Promise<T>,
): Promise<{ declined: true } | { declined: false; result: T }> {
  try {
    return { declined: false, result: await call() };
  } catch (error) {
    const kind = error instanceof CanopyClientError && error.payload.kind;
    if (kind === 'capability_unavailable') return { declined: true };
    const p = error instanceof CanopyClientError ? error.payload : null;
    const lapsed = p?.kind === 'not_found' && p.code === undefined;
    if (closed && lapsed && p.message === DAEMON_LEASE_REQUIRED_MESSAGE)
      throw closed; // A lapsed lease, refused before admission.
    if (closed && lapsed && p.message === 'The client lease expired.')
      // Admitted, then evicted: it may have run, so never the same object.
      throw new CanopyOperationError(
        { ...closed.payload, message: STOPPED },
        error,
      );
    if (deniedByDaemonGuard(error)) throw unreadable();
    const tagged =
      client.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(tagged) !== null)
      // Sent, then the connection dropped: never run again in process.
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: STOPPED,
        // A window's own retry: the keyless duplicate never.
        retry: closed?.payload.retry ?? {
          kind: write ? 'same_idempotency_key' : 'same_request',
        },
      });
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** The management and entry reads on the daemon; `importReadiness` in process. */
export function withDaemonCollectionEntryGet(
  inProcess: GetHandler,
): GetHandler {
  return async (params, context) => {
    if (
      params.read === 'importReadiness' ||
      !isDaemonRoutableCaller(context?.caller)
    )
      return inProcess(params, context);
    const closed = outage(context?.caller, 'same_request');
    const client = await session('core.catalog.entry.get', closed);
    const answer =
      client &&
      (await sent(client, false, closed, () =>
        client.query('core.catalog.entry.get', params),
      ));
    if (!answer || answer.declined) return inProcess(params, context);
    return answer.result;
  };
}

/** S-E2: an upsert on the daemon; in process only once it declined, before any effect. */
export function withDaemonCollectionEntryUpsert(
  inProcess: UpsertHandler,
): UpsertHandler {
  return async (params, context) => {
    if (!isDaemonRoutableCaller(context?.caller))
      return inProcess(params, context);
    const closed = outage(context?.caller, 'same_idempotency_key');
    const client = await session('core.catalog.entry.upsert', closed);
    const answer =
      client &&
      (await sent(client, true, closed, () =>
        client.instruction('core.catalog.entry.upsert', params),
      ).catch((error: unknown) => {
        noteCollectionEntryWriteInDaemon(); // It may have written.
        throw error;
      }));
    // The daemon's receipt identity, so a same-key retry on either path replays.
    if (!answer || answer.declined)
      return inProcess(params, asReceiptPeer(context));
    noteCollectionEntryWriteInDaemon();
    return answer.result;
  };
}

/** Both delete modes on the daemon, with main's subscribers. */
export function withDaemonCollectionEntryDelete(
  inProcess: DeleteHandler,
): DeleteHandler {
  return async (params, context) => {
    if (!isDaemonRoutableCaller(context?.caller))
      return inProcess(params, context);
    const id = storeIdOf(params.entryId);
    const mode =
      'expectedStoredBytesHash' in params ? 'deleteCorrupt' : 'delete';
    const key = `${params.entryId}\0${params._meta.idempotencyKey}`;
    const k: Calls = byKey.get(key) ?? { ...FRESH, sends: new Set() };
    byKey.set(key, k);
    k.calls += 1;
    const confirm = (): void => {
      noteCollectionEntryDeleteInDaemon(id, k.source || null);
      k.source = false;
    };
    try {
      // A delete in process drops its own install; a replay confirms a sent one.
      const fallback: () => ReturnType<DeleteHandler> = async () => {
        const result = await inProcess(params, asReceiptPeer(context));
        if (k.unknown || k.sends.size) confirm();
        else k.source = false;
        return result;
      };
      const closed = outage(context?.caller, 'same_idempotency_key');
      // A window's outage throws here, before any read, bookkeeping or send.
      const client = await session('core.catalog.entry.delete', closed);
      if (!client) return await fallback();
      const sharedSource =
        mode === 'delete' ? await readCollectionSharedSource(id) : null;
      k.source ??= sharedSource; // Read before any same-key delete.
      const send = sent(client, true, closed, () =>
        client.instruction('core.catalog.entry.delete', params),
      );
      k.sends.add(send);
      const answer = await send.catch((error: unknown) => {
        k.sends.delete(send);
        if (error === closed) throw error; // A lapsed lease: never admitted.
        // May have deleted (keyed retry): subscribers re-read; a refusal keeps it.
        if (error instanceof CanopyOperationError)
          k.unknown ||= error.payload.retry.kind === 'same_idempotency_key';
        noteCollectionEntryDeleteInDaemon(id, undefined);
        throw error;
      });
      if (!answer.declined) confirm();
      k.sends.delete(send); // Only once confirmed: a fallback reads it.
      // Declined: after any same-key send in flight, which may delete.
      if (answer.declined)
        return await Promise.allSettled(k.sends).then(fallback);
      // Residual: only the daemon reads a source from unreadable bytes.
      if (mode === 'deleteCorrupt')
        logMainProcessWarn('Collection deleted by its stored bytes hash', {
          code: 'shared_uninstall_unrecorded',
        });
      return answer.result;
    } finally {
      k.calls -= 1;
      if (!k.calls && (k.source === false || !k.unknown)) byKey.delete(key);
    }
  };
}

/** CAN-9911 L5: the duplicate on the daemon; in process only before the send or once declined. */
export async function duplicateCollectionOnDaemon<T>(
  id: unknown,
  inProcess: () => Promise<T>,
  refusal: (code: 'not_found' | 'invalid_payload', message: string) => Error,
  options: { failClosed?: boolean } = {},
): Promise<CatalogCollectionStoreConfig | T> {
  if (
    typeof id !== 'string' ||
    !CatalogCollectionStoreIdSchema.safeParse(id).success
  )
    return inProcess();
  const op = 'core.catalog.collection.duplicate';
  const closed = outage(options.failClosed || undefined, 'never');
  const client = await session(op, closed);
  if (!client) return inProcess();
  const answer = await sent(client, true, closed, () =>
    client.instruction(op, { id }),
  ).catch((error: unknown) => {
    noteCollectionEntryWriteInDaemon(); // It may have written.
    const kind = error instanceof CanopyOperationError && error.payload.kind;
    // Main's own refusals, as the in-process duplicate words them.
    if (kind === 'not_found' || kind === 'invalid_argument')
      throw refusal(
        kind === 'not_found' ? 'not_found' : 'invalid_payload',
        error instanceof Error ? error.message : String(error),
      );
    throw error;
  });
  if (answer.declined) return inProcess();
  noteCollectionEntryWriteInDaemon();
  return answer.result.collection;
}
