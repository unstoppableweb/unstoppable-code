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
} from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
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

const CONTEXT_GET_INSTANCE_REVISION = 2;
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

function sendSetStatus(
  request: SetInstalledItemStatusRequest,
  scope: ReturnType<typeof installedItemDeleteScope>,
  expected: InstalledItemStatusIntent,
  next: InstalledItemStatusIntent,
): Promise<CatalogInstalledItemSetStatusResult | typeof IN_PROCESS> {
  return onDaemonSession(async (session) => {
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

async function commitSetStatusIntent(
  request: SetInstalledItemStatusRequest,
  requestedScope: WorkspaceContext | null,
  update: (current: PreferencesData) => Promise<Partial<PreferencesData>>,
  bridge: boolean,
): Promise<PreferencesData> {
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
      if (declinedKind(error) !== null) return inProcess();
      throw error;
    }
    if (answer === IN_PROCESS) return inProcess();
    if (answer.outcome === 'committed') {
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
