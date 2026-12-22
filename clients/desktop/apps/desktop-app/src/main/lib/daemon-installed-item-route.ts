import { CanopyClientError } from '@canopy/core-client';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CATALOG_GRANTS,
  CORE_WORKSPACE_CONTEXT_GRANTS,
  CatalogInstalledItemSetStatusParamsSchema,
  CoreWorkspaceContextInstanceSnapshotSchema,
  type CatalogInstalledItemSetStatusResult,
  ORGANIZATION_LAYER_PEER_GRANT,
  type InstalledItemStatusFacts,
  type InstalledItemStatusIntent,
} from '@canopy/protocol/canopy-core';
import {
  canonicalInstalledItemRef,
  type InstalledItemMutationResult,
  type InstalledItemSnapshot,
  type SetInstalledItemStatusRequest,
} from '@canopy/protocol/installed-items';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  InstalledItemMutationAdmission,
  InstalledItemRecord,
} from '../installed-items/installed-item-status-service';
import {
  installedItemService,
  readInstalledItemRecords,
} from '../installed-items/installed-item-service';
import { installedItemDeleteScope } from '../installed-items/installed-item-admission';
import { scopePluginSelections } from '../installed-items/scope-plugin-selections';
import {
  readPreferencesFile,
  syncPreferencesFromAuthority,
  updatePreferencesFile,
} from './preferences-store';
import {
  IN_PROCESS,
  daemonUnavailableError,
  declinedKind,
  onDaemonSession,
  selectDaemonMcpCuratedPeer,
} from './daemon-mcp-curated-route';

function observation(
  record: InstalledItemRecord,
): InstalledItemStatusFacts['records'][number] {
  const { ref, enabled, removable, reason, listingName, accountConnection } =
    record;
  return {
    ref,
    enabled,
    removable,
    ...(reason && { reason }),
    ...(listingName && { listingName }),
    ...(ref.kind === 'plugin' && {
      claudeInstalled: Boolean(record.claudeIds?.length),
      ...(record.claudeEnabled !== undefined && {
        claudeEnabled: record.claudeEnabled,
      }),
      codexInstalled: Boolean(record.codex),
    }),
    ...(accountConnection && {
      account: {
        kind: accountConnection.kind,
        serverKey: accountConnection.serverKey,
        configId: accountConnection.configId,
        status: accountConnection.status,
        ...(accountConnection.isDefault !== undefined && {
          isDefault: accountConnection.isDefault,
        }),
      },
    }),
  };
}

export async function listInstalledItemStatusInDaemon(
  context: WorkspaceContext | null,
): Promise<InstalledItemSnapshot> {
  if (!selectDaemonMcpCuratedPeer()) throw daemonUnavailableError();
  // Capture aliases and empty servers in this call, before concurrent reads
  // can replace the mutation service’s last-observed catalog.
  const inventory: Pick<
    InstalledItemStatusFacts,
    'marketplaces' | 'deviceServerIds'
  > = {
    marketplaces: [],
    deviceServerIds: [],
  };
  const rows = await readInstalledItemRecords(
    undefined,
    context,
    undefined,
    'all',
    (marketplaces, ids) => {
      inventory.deviceServerIds = ids;
      inventory.marketplaces = marketplaces.map(
        ({ id, name, providerStatus }) => ({
          id,
          name,
          providerStatus: {
            claude: { marketplaceName: providerStatus.claude.marketplaceName },
            codex: { marketplaceName: providerStatus.codex.marketplaceName },
          },
        }),
      );
    },
  );
  // Resolve global aliases before applying project tombstones. Project and
  // organization aliases are resolved by the daemon after the overlay.
  const preferences = await readPreferencesFile();
  const global = normalizePluginSelections(preferences.globalPluginSelections);
  const pluginDefaults = global.pluginRefs.map((ref) => {
    const canonical = canonicalInstalledItemRef(
      { kind: 'plugin', ...ref },
      inventory.marketplaces,
    );
    return canonical.kind === 'plugin'
      ? {
          ...ref,
          marketplaceId: canonical.marketplaceId,
          pluginName: canonical.pluginName,
        }
      : ref;
  });
  // This port applies resource-context admission for collection members,
  // using the daemon's connectorScope.get and organizationLayer.overlay.
  const { collectionIds, pluginRefs, skillRefs, mcpServerRefs } =
    await scopePluginSelections(context, {
      ...preferences,
      globalPluginSelections: { ...global, pluginRefs: pluginDefaults },
    });
  const facts: InstalledItemStatusFacts = {
    context,
    ...inventory,
    records: rows.map(observation),
    selections: {
      collectionIds,
      pluginRefs,
      skillRefs,
      mcpServerRefs: mcpServerRefs ?? [],
    },
  };
  const answer = await onDaemonSession(
    (session) => session.query('core.catalog.installedItems.listStatus', facts),
    [CATALOG_GRANTS.read, ORGANIZATION_LAYER_PEER_GRANT],
  );
  if (answer === IN_PROCESS) throw daemonUnavailableError();
  return answer;
}

/** `core.workspace.context.get`'s revision that names the core's instance. */
const CONTEXT_GET_INSTANCE_REVISION = 2;
/** A concurrent save moved the document: recompute from it, at most so often. */
const SET_STATUS_COMMIT_ATTEMPTS = 3;
const SET_STATUS_GRANTS = [
  CATALOG_GRANTS.write,
  ORGANIZATION_LAYER_PEER_GRANT,
  CORE_WORKSPACE_CONTEXT_GRANTS.read,
];

function scopeChangedError(): Error {
  return classifyError(
    new Error('The workspace context changed during the status operation.'),
    'external.state_changed',
  );
}

/** The fields a set-status save may change; any other field refuses unsent. */
function intentOf(patch: Partial<PreferencesData>): InstalledItemStatusIntent {
  const {
    disabledInstalledItems,
    globalPluginSelections,
    parkedCodexPlugins,
    ...rest
  } = patch;
  if (Object.keys(rest).length > 0)
    throw new Error('An installed item status change saved another setting.');
  return {
    ...(disabledInstalledItems !== undefined && { disabledInstalledItems }),
    ...(globalPluginSelections !== undefined && { globalPluginSelections }),
    ...(parkedCodexPlugins !== undefined && { parkedCodexPlugins }),
  };
}

/** The base fields `next` changes, as this save read them. */
function expectedOf(
  base: PreferencesData,
  next: InstalledItemStatusIntent,
): InstalledItemStatusIntent {
  return {
    ...('disabledInstalledItems' in next && {
      disabledInstalledItems: base.disabledInstalledItems ?? [],
    }),
    ...('globalPluginSelections' in next && {
      globalPluginSelections: normalizePluginSelections(
        base.globalPluginSelections,
      ),
    }),
    ...('parkedCodexPlugins' in next && {
      parkedCodexPlugins: base.parkedCodexPlugins ?? [],
    }),
  };
}

/** The core's current intent over the base this save read. */
function rebase(
  base: PreferencesData,
  current: InstalledItemStatusIntent,
): PreferencesData {
  return {
    ...base,
    disabledInstalledItems: current.disabledInstalledItems ?? [],
    globalPluginSelections: normalizePluginSelections(
      current.globalPluginSelections,
    ),
    parkedCodexPlugins: current.parkedCodexPlugins ?? [],
  };
}

/** One set-status save on the daemon session, or `IN_PROCESS` unsent. */
function sendSetStatus(
  request: SetInstalledItemStatusRequest,
  scope: ReturnType<typeof installedItemDeleteScope>,
  expected: InstalledItemStatusIntent,
  next: InstalledItemStatusIntent,
): Promise<CatalogInstalledItemSetStatusResult | typeof IN_PROCESS> {
  return onDaemonSession(async (session) => {
    // Never sent to a core without the commit, or whose strict params
    // would refuse the context's instance revision.
    if (
      !session.manifest.has(
        'operations',
        'core.catalog.installedItems.setStatus',
      ) ||
      (session.manifest.schemaRevisions?.get('core.workspace.context.get') ??
        1) < CONTEXT_GET_INSTANCE_REVISION
    )
      return IN_PROCESS;
    const context = CoreWorkspaceContextInstanceSnapshotSchema.safeParse(
      await session.query('core.workspace.context.get', {
        revision: CONTEXT_GET_INSTANCE_REVISION,
      }),
    );
    if (!context.success) throw daemonUnavailableError('never');
    // The core must hold the revision main admitted: refused unsent.
    if (context.data.revision !== scope.revision) throw scopeChangedError();
    const params = CatalogInstalledItemSetStatusParamsSchema.parse({
      target: request.target,
      status: request.status,
      scopeFence: {
        accountId: scope.accountId,
        instanceId: context.data.instanceId,
        accountEpoch: context.data.accountEpoch,
        revision: scope.revision,
        context: scope.context,
      },
      expected,
      next,
    });
    return session
      .instruction('core.catalog.installedItems.setStatus', params)
      .catch((error: unknown) => {
        if (
          error instanceof CanopyClientError &&
          error.payload.code === 'core.catalog.installedItems.scopeChanged'
        )
          throw scopeChangedError();
        throw error;
      });
  }, SET_STATUS_GRANTS);
}

/**
 * One preference save of a set-status, committed by the core (CAN-9911):
 * it reads the core's context instance, refuses unsent if the core's
 * revision is not the one main admitted, and sends the scope fence with the
 * change, which the core checks against its context and document in one turn.
 */
async function commitSetStatusIntent(
  request: SetInstalledItemStatusRequest,
  requestedScope: WorkspaceContext | null,
  update: (current: PreferencesData) => Promise<Partial<PreferencesData>>,
  bridge: boolean,
): Promise<PreferencesData> {
  // A Remote Control bridge window keeps the in-process fallback; this
  // computer's own windows refuse the outage with nothing saved.
  const inProcess = (): Promise<PreferencesData> => {
    if (!bridge) throw daemonUnavailableError('never');
    return updatePreferencesFile(update);
  };
  if (!selectDaemonMcpCuratedPeer()) return inProcess();
  let base = await readPreferencesFile();
  for (let attempt = 0; attempt < SET_STATUS_COMMIT_ATTEMPTS; attempt += 1) {
    const next = intentOf(await update(base));
    const scope = installedItemDeleteScope(requestedScope);
    let answer: CatalogInstalledItemSetStatusResult | typeof IN_PROCESS;
    try {
      answer = await sendSetStatus(
        request,
        scope,
        expectedOf(base, next),
        next,
      );
    } catch (error) {
      // Declined before dispatch (a core without the operation, a lapsed
      // lease): nothing was saved, so only a bridge window replays it.
      if (declinedKind(error) !== null) return inProcess();
      throw error;
    }
    if (answer === IN_PROCESS) return inProcess();
    if (answer.outcome === 'committed') {
      // Main's reads (the verification and refreshed snapshot) see the commit.
      await syncPreferencesFromAuthority();
      return readPreferencesFile();
    }
    base = rebase(base, answer.current);
  }
  throw classifyError(
    new Error('Preferences kept changing during the status operation.'),
    'external.state_changed',
  );
}

/**
 * `installed-items:set-status` with its preference intent committed by the
 * core (CAN-9911). Provider steps (Claude, Codex, the device MCP toggle) and
 * main's admission stay where they run; every intent save carries the
 * admission's scope fence, which the core enforces, failing closed.
 */
export function setInstalledItemStatusInDaemon(
  request: SetInstalledItemStatusRequest,
  admission: InstalledItemMutationAdmission,
  bridge: boolean,
): Promise<InstalledItemMutationResult> {
  const requestedScope = admission.requestedScope ?? null;
  return installedItemService.setStatus(request, {
    ...admission,
    commitPreferences: (update) =>
      commitSetStatusIntent(request, requestedScope, update, bridge),
  });
}
