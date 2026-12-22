import type { InstallSkillCapabilityPackageRequest } from '@canopy/desktop-shared/types/skills';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  canopyCancelledError,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CATALOG_COLLECTION_STORE_GRANT,
  CATALOG_GRANTS,
  CatalogCollectionApplySharedUpdateParamsSchema,
  CatalogCollectionPackageInstallParamsSchema,
  SkillPackageInstallParamsSchema,
  type SkillPackageInstallResult,
  CatalogCollectionStoreIdSchema,
  collectionEntryId,
  type CatalogCollectionApplySharedUpdateResult,
  type CatalogCollectionPackageInstallResult,
  type CatalogCollectionStoreConfig,
  type CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { recordSharedItemInstall } from '../canopy-cloud/shared-item-subscriptions';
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
type ImportHandler = Instructions['core.catalog.entry.import'];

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
    const supportsReceipts =
      client.manifest.has(
        'streams',
        'core.catalog.collection.receipt.requests',
      ) &&
      client.manifest.has(
        'operations',
        'core.catalog.collection.receipt.respond',
      );
    if (op === 'core.catalog.skill.package.install' && !supportsReceipts)
      return null;
    if (
      (op === 'core.catalog.entry.import' ||
        op === 'core.catalog.collection.package.install' ||
        op === 'core.catalog.skill.package.install' ||
        op === 'core.catalog.collection.sharedUpdate.apply') &&
      supportsReceipts
    ) {
      const { resourceContextEnabled } =
        await import('../lib/resource-context');
      if (
        op === 'core.catalog.skill.package.install' ||
        resourceContextEnabled()
      ) {
        const { ensureCollectionReceiptResponder } =
          await import('./collection-receipt-responder');
        await ensureCollectionReceiptResponder(
          client,
          recoverPendingSkillReceipts,
        );
      }
    }
    return client;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason === null) throw error;
    health.noteFallback('collection_store', reason);
    if (closed) throw closed;
    return null;
  }
}

let recoveryScheduled = false;

// A replacement subscription is admitted only after the previous reservation
// drains. Never sweep a live writer just because the desktop restarted.
export function recoverPendingSkillReceipts(): void {
  if (recoveryScheduled) return;
  recoveryScheduled = true;
  const recover = async (): Promise<boolean> => {
    const { hasPendingSkillReceipts } =
      await import('../lib/resource-install-receipts');
    if (!(await hasPendingSkillReceipts())) return false;
    await session('core.catalog.skill.package.install').catch(() => null);
    return hasPendingSkillReceipts();
  };
  void recover()
    .catch(() => false)
    .then((retry) => {
      if (!retry) {
        recoveryScheduled = false;
        return;
      }
      setTimeout(() => {
        recoveryScheduled = false;
        recoverPendingSkillReceipts();
      }, 5000).unref();
    });
}

export async function installSkillPackageInDaemon(
  request: InstallSkillCapabilityPackageRequest,
): Promise<SkillPackageInstallResult> {
  const params = SkillPackageInstallParamsSchema.parse(request);
  const closed = outage(true, 'never');
  const client = await session('core.catalog.skill.package.install', closed);
  if (!client) throw closed ?? new Error('Skill install unavailable');
  return client.instruction('core.catalog.skill.package.install', params);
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

function refreshInvocableInventoryBestEffort(reason: string): void {
  void import('../plugins/invocable-inventory-service')
    .then((module) => module.refreshInvocableInventoryAfterMutation(reason))
    .catch(() => undefined);
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(canopyCancelledError());
  }
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(canopyCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

function recordCollectionInstallSubscription(
  localId: string,
  sharedSource:
    | {
        readonly remoteId: string;
        readonly contentHash?: string | null;
        readonly fromPublicShare?: boolean;
      }
    | null
    | undefined,
): void {
  if (!sharedSource) return;
  recordSharedItemInstall({
    kind: 'collection',
    remoteId: sharedSource.remoteId,
    sourceKind: sharedSource.fromPublicShare === true ? 'public' : 'shared',
    contentHash: sharedSource.contentHash ?? null,
    localId,
  });
}

type InstallSource =
  | {
      readonly remoteId: string;
      readonly contentHash?: string | null;
      readonly fromPublicShare?: boolean;
    }
  | null
  | undefined;

/** Keys whose install subscription is recorded: a replay records none. */
const subscribedKeys = new Set<string>();
const MAX_SUBSCRIBED_KEYS = 1024;

/**
 * The install's shared-item subscription, once, with the effect: only while
 * the saved Collection still carries this exact source (a replay after a
 * delete or a newer update records nothing) and once per idempotency key.
 * No receipt and no Cloud read: off the policy plane main records none.
 */
async function recordInstallSubscriptionOnce(
  localId: string,
  source: InstallSource,
  key?: string,
): Promise<void> {
  if (!source || (key !== undefined && subscribedKeys.has(key))) return;
  const saved = await readCollectionSharedSource(localId);
  if (
    !saved ||
    saved.remoteId !== source.remoteId ||
    (saved.contentHash ?? null) !== (source.contentHash ?? null) ||
    Boolean(saved.fromPublicShare) !== Boolean(source.fromPublicShare)
  )
    return;
  if (key !== undefined) {
    subscribedKeys.add(key);
    if (subscribedKeys.size > MAX_SUBSCRIBED_KEYS)
      subscribedKeys.delete(subscribedKeys.values().next().value ?? key);
  }
  recordCollectionInstallSubscription(localId, source);
}

/** CAN-9911 L5: `core.catalog.entry.import` `mode: 'install'` on core-daemon. */
export function withDaemonCollectionEntryImport(
  inProcess: ImportHandler,
  recorded?: (...args: Parameters<ImportHandler>) => Promise<boolean>,
): ImportHandler {
  return async (params, context) => {
    if (params.mode !== 'install' || !isDaemonRoutableCaller(context?.caller))
      return inProcess(params, context);
    if (context?.signal?.aborted) throw canopyCancelledError();
    // Before cutover main admitted imports under the original caller. An
    // upgrade retry must not allocate a second local ID under local-user.
    if (
      context.caller.principalId !== RECEIPT_PRINCIPAL &&
      (await recorded?.(params, context))
    )
      return inProcess(params, context);
    if (context.signal.aborted) throw canopyCancelledError();
    const closed = outage(context?.caller, 'same_idempotency_key');
    const client = await raceAbort(
      session('core.catalog.entry.import', closed),
      context?.signal,
    );
    if (context?.signal?.aborted) throw canopyCancelledError();
    let dispatched = false;
    const answer =
      client &&
      (await sent(client, true, closed, () =>
        client.instruction('core.catalog.entry.import', params, {
          ...(context?.signal ? { signal: context.signal } : {}),
          markDispatched: () => {
            dispatched = true;
            context?.markDispatched?.();
          },
        }),
      ).catch((error: unknown) => {
        if (context?.signal?.aborted) {
          if (!dispatched) throw canopyCancelledError();
          noteCollectionEntryWriteInDaemon();
          refreshInvocableInventoryBestEffort('core.catalog.entry.import');
          throw new CanopyOperationError(
            {
              kind: 'unavailable',
              message: 'The outcome is unknown.',
              retry: { kind: 'same_idempotency_key' },
            },
            error,
          );
        }
        noteCollectionEntryWriteInDaemon();
        if (
          error instanceof CanopyOperationError &&
          (error.payload.kind === 'unavailable' ||
            error.payload.kind === 'internal' ||
            error.payload.code ===
              CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete)
        ) {
          refreshInvocableInventoryBestEffort('core.catalog.entry.import');
        }
        throw error;
      }));
    if (!answer || answer.declined) {
      if (context?.signal?.aborted) throw canopyCancelledError();
      return inProcess(params, asReceiptPeer(context));
    }
    noteCollectionEntryWriteInDaemon();
    refreshInvocableInventoryBestEffort('core.catalog.entry.import');
    if (answer.result.mode === 'install') {
      await recordInstallSubscriptionOnce(
        storeIdOf(answer.result.entry.entryId),
        answer.result.entry.sharedSource,
        `${context?.caller?.principalId ?? ''}\0${params._meta.idempotencyKey}`,
      );
    }
    return answer.result;
  };
}

/** CAN-9911 L5: `collections:package-install` on core-daemon; in process only before send or when declined. */
export async function installCollectionPackageOnDaemon<T>(
  request: unknown,
  inProcess: () => Promise<T>,
  options: { failClosed?: boolean } = {},
): Promise<CatalogCollectionPackageInstallResult | T> {
  const parsed = CatalogCollectionPackageInstallParamsSchema.safeParse(request);
  if (!parsed.success) return inProcess();
  const closed = outage(options.failClosed || undefined, 'never');
  const client = await session(
    'core.catalog.collection.package.install',
    closed,
  );
  if (!client) return inProcess();
  const answer = await sent(client, true, closed, () =>
    client.instruction('core.catalog.collection.package.install', parsed.data),
  ).catch((error: unknown) => {
    noteCollectionEntryWriteInDaemon();
    if (
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'unavailable' ||
        error.payload.kind === 'internal' ||
        error.payload.code ===
          CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete)
    ) {
      refreshInvocableInventoryBestEffort('collections:package-install');
    }
    throw error;
  });
  if (answer.declined) return inProcess();
  noteCollectionEntryWriteInDaemon();
  refreshInvocableInventoryBestEffort('collections:package-install');
  await recordInstallSubscriptionOnce(
    answer.result.collection.id,
    answer.result.collection.sharedSource,
  );
  return answer.result;
}

type SharedUpdateErrorCode =
  | 'invalid_payload'
  | 'not_found'
  | 'conflict'
  | 'permission_denied'
  | 'execution_failed';

function sharedUpdateCodeFromDetails(
  details: unknown,
): { code: SharedUpdateErrorCode; partialResourceEffects: string[] } | null {
  if (
    typeof details !== 'object' ||
    details === null ||
    Array.isArray(details) ||
    !('updateCode' in details)
  )
    return null;
  const code = details.updateCode;
  if (
    code !== 'invalid_payload' &&
    code !== 'not_found' &&
    code !== 'conflict' &&
    code !== 'permission_denied' &&
    code !== 'execution_failed'
  ) {
    return null;
  }
  const rawEffects =
    'partialResourceEffects' in details
      ? details.partialResourceEffects
      : undefined;
  const partialResourceEffects = Array.isArray(rawEffects)
    ? rawEffects.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return { code, partialResourceEffects };
}

/** CAN-9911 L5: `collections:apply-shared-update` on core-daemon; in process only before send or when declined. */
export async function applyCollectionSharedUpdateOnDaemon<T>(
  request: unknown,
  inProcess: () => Promise<T>,
  refusal: (
    code: SharedUpdateErrorCode,
    message: string,
    partialResourceEffects?: string[],
  ) => Error,
  options: { failClosed?: boolean } = {},
): Promise<CatalogCollectionApplySharedUpdateResult | T> {
  const parsed =
    CatalogCollectionApplySharedUpdateParamsSchema.safeParse(request);
  if (!parsed.success) return inProcess();
  const closed = outage(options.failClosed || undefined, 'never');
  const client = await session(
    'core.catalog.collection.sharedUpdate.apply',
    closed,
  );
  if (!client) return inProcess();
  const answer = await sent(client, true, closed, () =>
    client.instruction(
      'core.catalog.collection.sharedUpdate.apply',
      parsed.data,
    ),
  ).catch((error: unknown) => {
    noteCollectionEntryWriteInDaemon();
    if (error instanceof CanopyOperationError) {
      const mapped = sharedUpdateCodeFromDetails(error.payload.details);
      if (mapped) {
        if (
          mapped.partialResourceEffects.length > 0 ||
          mapped.code === 'execution_failed'
        ) {
          refreshInvocableInventoryBestEffort(
            'collections:apply-shared-update',
          );
        }
        throw refusal(
          mapped.code,
          error.message,
          mapped.partialResourceEffects,
        );
      }
      if (
        error.payload.kind === 'unavailable' ||
        error.payload.kind === 'internal'
      ) {
        refreshInvocableInventoryBestEffort('collections:apply-shared-update');
      }
    }
    throw error;
  });
  if (answer.declined) return inProcess();
  noteCollectionEntryWriteInDaemon();
  refreshInvocableInventoryBestEffort('collections:apply-shared-update');
  await recordInstallSubscriptionOnce(
    answer.result.collection.id,
    answer.result.collection.sharedSource,
  );
  return answer.result;
}
