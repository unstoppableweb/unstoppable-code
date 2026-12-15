import { CanopyClientError } from '@canopy/core-client';
import {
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
 * CAN-9911 L5: core-daemon serves `core.catalog.source.upsert` and
 * `core.catalog.source.delete` for main's own windows, with the op's receipt
 * in the daemon's ledger. Main runs one in process when the daemon declines
 * it before any effect (`capability_unavailable`: no CLIs here, a source a
 * share may name, BF1's transitional credential and Codex hand-backs), when
 * main already holds a receipt for the key (a retry across the upgrade or
 * after a decline), and for a delete Codex pins. After a send main keeps its
 * catalog token, the inventory refresh and a deleted source's selection
 * prune. `core.catalog.source.refresh` stays in main: its effect runs after
 * the acknowledgement, where a provider leg's hand-back can no longer reach
 * main.
 */
export const DAEMON_CATALOG_SOURCE_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

type Instructions = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS
>;
type UpsertHandler = Instructions['core.catalog.source.upsert'];
type DeleteHandler = Instructions['core.catalog.source.delete'];
type SourceOp = 'core.catalog.source.upsert' | 'core.catalog.source.delete';

/** Main's steps around a send; defaults load lazily, tests inject fakes. */
export interface CatalogSourceWriteSteps {
  /** Whether main's own receipt already holds this key. */
  recorded(
    kind: SourceOp,
    params: { _meta: { idempotencyKey: string } },
    context: CanopyHandlerContext,
  ): Promise<boolean>;
  /** Main's Codex pin refusal for a delete, or undefined. */
  pinned(sourceId: string, providers: string[]): Promise<string | undefined>;
  listed(sourceId: string): Promise<boolean>;
  prune(sourceId: string): void;
  refreshInventory(reason: SourceOp): void;
  /** The daemon may have published the catalog: main learns its token. */
  afterSend(): Promise<void>;
  session(op: SourceOp): Promise<ElectronDaemonClient | null>;
}

const owner = new AbortController();

async function defaultSession(
  op: SourceOp,
): Promise<ElectronDaemonClient | null> {
  if (!selectDaemonMcpCurated(DAEMON_CATALOG_SOURCE_WRITE_PLATFORMS))
    return null;
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('catalog_plugin_writes', true);
  try {
    const context = await getElectronDaemonFilesContext().catch(
      (error: unknown) => {
        throw markUnreachable(error, 'host_unavailable');
      },
    );
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      return null;
    const { client } = await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:catalog-plugin-writes',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [CATALOG_GRANTS.write, CORE_CATALOG_PLUGIN_WRITE_GRANTS.local],
      },
      owner.signal,
    );
    return client.manifest.has('operations', op) ? client : null;
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason === null) throw error;
    health.noteFallback('catalog_plugin_writes', reason);
    return null;
  }
}

export const defaultCatalogSourceWriteSteps = (
  recorded: CatalogSourceWriteSteps['recorded'],
  listed: CatalogSourceWriteSteps['listed'],
): CatalogSourceWriteSteps => ({
  recorded,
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
