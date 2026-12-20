import { CanopyClientError } from '@canopy/core-client';
import {
  canopyCancelledError,
  CanopyOperationError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_PLUGIN_WRITE_GRANTS,
  type CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { daemonCatalogSelectionKey } from '../lib/daemon-catalog-selection-route';
import { selectDaemonMcpCurated } from '../lib/daemon-mcp-curated-route';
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
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * CAN-9911 L5: core-daemon serves `core.catalog.source.upsert`,
 * `core.catalog.source.delete`, and `core.catalog.source.refresh` with the
 * op's receipt in the daemon's ledger.
 *
 * For upsert and delete, main runs one in process when the daemon declines it
 * before any effect (`capability_unavailable`: no CLIs here, a source a share
 * may name, BF1's transitional credential and Codex hand-backs), when main
 * already holds a receipt for the key (a retry across the upgrade or after a
 * decline), and for a delete Codex pins.
 *
 * For `core.catalog.source.refresh`, core-daemon owns the entire refresh for
 * every admitted caller with zero main fallback: the route scopes the
 * idempotency key per original caller principal, fails closed as `unavailable`
 * when the daemon cannot take the call, and learns the catalog token and
 * refreshes the invocable inventory once the daemon operation settles.
 */
export const DAEMON_CATALOG_SOURCE_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

type Instructions = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS
>;
type UpsertHandler = Instructions['core.catalog.source.upsert'];
type DeleteHandler = Instructions['core.catalog.source.delete'];
type RefreshHandler = Instructions['core.catalog.source.refresh'];
type SourceOp =
  | 'core.catalog.source.upsert'
  | 'core.catalog.source.delete'
  | 'core.catalog.source.refresh';

export type PreCutoverRefreshReceipt =
  | { readonly status: 'none' }
  | { readonly status: 'key-reused' }
  | {
      readonly status: 'recorded';
      readonly operationId: string;
      readonly context: unknown;
    };

/** Main's steps around a send; defaults load lazily, tests inject fakes. */
export interface CatalogSourceWriteSteps {
  /** Whether main's own receipt already holds this key. */
  recorded(
    kind: SourceOp,
    params: { _meta: { idempotencyKey: string } },
    context: CanopyHandlerContext,
  ): Promise<boolean>;
  /**
   * Optional lookup of an unscoped pre-cutover `core.catalog.source.refresh`
   * receipt in the shared daemon ledger so retries across the cutover replay
   * or conflict instead of double-admitting.
   */
  preCutoverReceipt?(
    params: { _meta: { idempotencyKey: string } },
    context: CanopyHandlerContext,
  ): Promise<PreCutoverRefreshReceipt>;
  /** Main's Codex pin refusal for a delete, or undefined. */
  pinned(sourceId: string, providers: string[]): Promise<string | undefined>;
  listed(sourceId: string): Promise<boolean>;
  prune(sourceId: string): void;
  refreshInventory(reason: SourceOp): void;
  /** The daemon may have published the catalog: main learns its token. */
  afterSend(): Promise<void>;
  /** Resolves when an admitted daemon refresh operation reaches a terminal state. */
  onRefreshSettled(operationId: string): Promise<void>;
  session(
    op: SourceOp,
    signal?: AbortSignal,
  ): Promise<ElectronDaemonClient | null>;
}

const owner = new AbortController();

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(canopyCancelledError());
  }
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(canopyCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.catch(() => undefined);
  return Promise.race([promise, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

async function defaultSession(
  op: SourceOp,
  signal?: AbortSignal,
): Promise<ElectronDaemonClient | null> {
  if (signal?.aborted) throw canopyCancelledError();
  if (!selectDaemonMcpCurated(DAEMON_CATALOG_SOURCE_WRITE_PLATFORMS))
    return null;
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('catalog_plugin_writes', true);
  try {
    const context = await raceAbort(
      getElectronDaemonFilesContext().catch((error: unknown) => {
        throw markUnreachable(error, 'host_unavailable');
      }),
      signal,
    );
    if (signal?.aborted) throw canopyCancelledError();
    if (
      !(await raceAbort(
        isSameDataRoot(context.canonicalDataRoot, getDataDir()),
        signal,
      ))
    )
      return null;
    if (signal?.aborted) throw canopyCancelledError();
    // Keep the session owner signal stable across concurrent requests so
    // callers share one catalog-write session without closing each other.
    const { client } = await raceAbort(
      getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:catalog-plugin-writes',
          authorityId: context.authorityId,
          interfaceKind: 'desktop',
          grants: [
            CATALOG_GRANTS.write,
            CORE_CATALOG_PLUGIN_WRITE_GRANTS.local,
          ],
        },
        owner.signal,
      ),
      signal,
    );
    if (signal?.aborted) throw canopyCancelledError();
    return client.manifest.has('operations', op) ? client : null;
  } catch (error) {
    if (signal?.aborted) throw canopyCancelledError();
    const reason = daemonUnreachableReason(error);
    if (reason === null) throw error;
    health.noteFallback('catalog_plugin_writes', reason);
    return null;
  }
}

export const defaultCatalogSourceWriteSteps = (
  recorded: CatalogSourceWriteSteps['recorded'],
  listed: CatalogSourceWriteSteps['listed'],
  waitForTerminal?: (
    operationId: string,
    signal: AbortSignal,
  ) => Promise<unknown>,
  preCutoverReceipt?: CatalogSourceWriteSteps['preCutoverReceipt'],
): CatalogSourceWriteSteps => ({
  recorded,
  ...(preCutoverReceipt && { preCutoverReceipt }),
  listed,
  pinned: async (sourceId, providers) =>
    (await import('../plugins/plugin-service')).codexPinnedRemoveRefusal(
      sourceId,
      providers as ('claude' | 'codex')[],
    ),
  prune: (sourceId) => {
    void import('../plugins/plugin-service').then((module) =>
      module.scheduleSelectionRefsPruneForMarketplace(sourceId, undefined),
    );
  },
  refreshInventory: (reason) => {
    void import('../plugins/invocable-inventory-service').then((module) =>
      module.refreshInvocableInventoryAfterMutation(reason),
    );
  },
  afterSend: async () =>
    (await import('../plugins/plugin-catalog-store')).syncDaemonCatalogToken(),
  onRefreshSettled: async (operationId) => {
    if (!waitForTerminal) return;
    await waitForTerminal(operationId, owner.signal);
  },
  session: defaultSession,
});

/** The daemon's answer, or `declined` for its refusal before any effect. */
async function sent<T>(
  client: ElectronDaemonClient,
  steps: CatalogSourceWriteSteps,
  call: () => Promise<T>,
): Promise<{ declined: true } | { declined: false; result: T }> {
  try {
    const result = await call();
    await steps.afterSend();
    return { declined: false, result };
  } catch (error) {
    if (
      error instanceof CanopyClientError &&
      error.payload.kind === 'capability_unavailable'
    )
      return { declined: true };
    await steps.afterSend().catch(() => undefined);
    const tagged =
      client.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(tagged) !== null)
      // Sent, then the connection dropped: never run again in process.
      throw new CanopyOperationError({
        kind: 'unavailable',
        message:
          "The app's background service stopped before it answered. Retry with the same key to finish it.",
        retry: { kind: 'same_idempotency_key' },
      });
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** The daemon's session for a routable caller with no receipt in main. */
async function routable(
  op: SourceOp,
  params: { _meta: { idempotencyKey: string } },
  context: CanopyHandlerContext,
  steps: CatalogSourceWriteSteps,
): Promise<ElectronDaemonClient | null> {
  if (!isDaemonRoutableCaller(context?.caller)) return null;
  if (await steps.recorded(op, params, context)) return null;
  return steps.session(op);
}

export function withDaemonCatalogSourceUpsert(
  inProcess: UpsertHandler,
  steps: CatalogSourceWriteSteps,
): UpsertHandler {
  const op = 'core.catalog.source.upsert';
  return async (params, context) => {
    const client = await routable(op, params, context, steps);
    const answer =
      client &&
      (await sent(client, steps, () =>
        client.instruction('core.catalog.source.upsert', params),
      ));
    if (!answer || answer.declined) return inProcess(params, context);
    steps.refreshInventory(op);
    return answer.result;
  };
}

export function withDaemonCatalogSourceDelete(
  inProcess: DeleteHandler,
  steps: CatalogSourceWriteSteps,
): DeleteHandler {
  const op = 'core.catalog.source.delete';
  return async (params, context) => {
    const client = await routable(op, params, context, steps);
    // A source Codex pins is refused by main's own removal.
    const answer =
      client &&
      (await steps.pinned(params.sourceId, [...params.providers])) ===
        undefined &&
      (await sent(client, steps, () =>
        client.instruction('core.catalog.source.delete', params),
      ));
    if (!answer || answer.declined) return inProcess(params, context);
    steps.refreshInventory(op);
    if (!(await steps.listed(params.sourceId).catch(() => true)))
      steps.prune(params.sourceId);
    return answer.result;
  };
}

/**
 * CAN-9911 L5: `core.catalog.source.refresh` is served only by core-daemon for
 * every admitted caller, with zero main fallback. Keys are scoped per caller
 * principal, and main learns the catalog token and refreshes its invocable
 * inventory once the daemon operation reaches a terminal state.
 */
function readStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.every((entry): entry is string => typeof entry === 'string')
    ? [...value]
    : undefined;
}

export function withDaemonCatalogSourceRefresh(
  steps: CatalogSourceWriteSteps,
): RefreshHandler {
  const op = 'core.catalog.source.refresh';
  const pendingSettlements = new Set<string>();
  const trackSettlement = (operationId: string): void => {
    if (pendingSettlements.has(operationId)) return;
    pendingSettlements.add(operationId);
    void steps
      .onRefreshSettled(operationId)
      .then(() => steps.afterSend())
      .then(() => {
        steps.refreshInventory(op);
      })
      .catch(() => undefined)
      .finally(() => {
        pendingSettlements.delete(operationId);
      });
  };
  return async (params, context) => {
    if (context.signal.aborted) throw canopyCancelledError();
    if (steps.preCutoverReceipt) {
      let prior: PreCutoverRefreshReceipt;
      try {
        prior = await raceAbort(
          steps.preCutoverReceipt(params, context),
          context.signal,
        );
      } catch (error) {
        if (context.signal.aborted) throw canopyCancelledError();
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'cancelled'
        )
          throw error;
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message: "The app's background service is unavailable. Try again.",
            retry: { kind: 'same_idempotency_key' },
          },
          error,
        );
      }
      if (context.signal.aborted) throw canopyCancelledError();
      if (prior.status === 'key-reused')
        throw new CanopyOperationError({
          kind: 'conflict',
          message:
            'This idempotency key was already used for a different catalog change.',
          retry: { kind: 'never' },
        });
      if (prior.status === 'recorded') {
        const record =
          typeof prior.context === 'object' && prior.context !== null
            ? (prior.context as {
                acceptedSources?: unknown;
                scanOnlySources?: unknown;
              })
            : undefined;
        const acceptedSources =
          readStringArray(record?.acceptedSources) ??
          (params.sourceIds === 'all' ? [] : [...params.sourceIds]);
        const scanOnlySources =
          readStringArray(record?.scanOnlySources) ??
          (params.mode === 'scan' ? [...acceptedSources] : []);
        trackSettlement(prior.operationId);
        return {
          operationId: prior.operationId,
          acceptedSources,
          scanOnlySources,
        };
      }
    }
    const client = await raceAbort(
      steps.session(op, context.signal),
      context.signal,
    );
    if (context.signal.aborted) throw canopyCancelledError();
    if (!client)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: "The app's background service is unavailable. Try again.",
        retry: { kind: 'after_refresh', resource: 'core.catalog.source' },
      });
    const scopedParams = {
      ...params,
      _meta: {
        ...params._meta,
        idempotencyKey: daemonCatalogSelectionKey(
          context.caller.principalId,
          params._meta.idempotencyKey,
        ),
      },
    };
    try {
      const ack = await client.instruction(
        'core.catalog.source.refresh',
        scopedParams,
        {
          signal: context.signal,
          ...(context.markDispatched && {
            markDispatched: context.markDispatched,
          }),
        },
      );
      trackSettlement(ack.operationId);
      return ack;
    } catch (error) {
      const tagged =
        client.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      if (daemonUnreachableReason(tagged) !== null) {
        await steps.afterSend().catch(() => undefined);
        throw new CanopyOperationError({
          kind: 'unavailable',
          message:
            "The app's background service stopped before it answered. Retry with the same key to finish it.",
          retry: { kind: 'same_idempotency_key' },
        });
      }
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
  };
}
