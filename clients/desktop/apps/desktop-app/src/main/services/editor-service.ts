import {
  getExecutionHarnessForModel,
  getProviderForModel,
  getAgentModelSelectionId,
  isAgentModel,
  resolvePersistedChatExecutionHarness,
  type ChatTabPluginSelections,
  type InvocableInventoryEnableRef,
  type ModelHarness,
  type PersistedChatTab,
  type ResolveInvocableSelectionRequest,
  type RemoteControlEditorListSlashCommandsPayload,
  type RemoteControlEditorSlashCommandOption,
  type WorktreeData,
  type WorktreeDiscovery,
} from '@canopy/desktop-shared/types';
import type { RemoteControlEditorSkippedMod } from '@canopy/protocol/remote-control/shell';
import type {
  CatalogInvocableInventoryResolveParams,
  CoreWorktreeSlashCommandsListResult,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  appendEnableRef,
  resolveDiscoveryProviderType,
} from '@canopy/desktop-shared/lib/slash-invocable-inventory';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { listWorktreeSlashCommandsInDaemon } from '../canopy-runtime/daemon-worktree-slash-commands-route';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { mergePluginSelections } from '../lib/plugin-selection-utils';
import { validateId } from '../lib/validation';
import { getAgentModel } from '../agents/agent-model-store';
import { invocableResolveParams } from '../plugins/invocable-inventory-service';
import { getFeatureFlagService } from '../feature-flags';
import { readLatestChatDiscovery } from '../ipc/worktree-discovery';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

async function readWorktree(
  projectId: string,
  worktreeId: string,
  caller: CanopyCallerDescriptor,
): Promise<WorktreeData | null> {
  try {
    const { legacyResult } =
      await getDesktopCanopyRuntime().queryWorktreeGetForLegacyIpc(
        { worktreeId, scope: { workspaceId: projectId } },
        { caller },
      );
    return legacyResult;
  } catch {
    return null;
  }
}

export async function listEditorSlashCommands(
  payload: RemoteControlEditorListSlashCommandsPayload,
  { caller }: { readonly caller: CanopyCallerDescriptor },
): Promise<RemoteControlEditorSlashCommandOption[]> {
  validateId(payload.projectId, 'projectId');
  validateId(payload.worktreeId, 'worktreeId');

  if (!caller.grants.includes('core.worktree.read')) return [];
  const saved = await listWorktreeSlashCommandsInDaemon(
    { workspaceId: payload.projectId, worktreeId: payload.worktreeId },
    async (): Promise<CoreWorktreeSlashCommandsListResult> => {
      const worktree = await readWorktree(
        payload.projectId,
        payload.worktreeId,
        caller,
      );
      if (!worktree?.discovery) return { discovered: false, commands: [] };
      return {
        discovered: true,
        ...(worktree.discovery.providerType
          ? { providerType: worktree.discovery.providerType }
          : {}),
        commands: worktree.discovery.slashCommands.map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          ...(cmd.displayName ? { displayName: cmd.displayName } : {}),
          ...(cmd.insertText ? { insertText: cmd.insertText } : {}),
        })),
      };
    },
  );
  if (!saved.discovered) {
    return [];
  }

  const providerType = payload.providerType ?? saved.providerType;
  if (
    providerType &&
    saved.providerType &&
    saved.providerType !== providerType
  ) {
    return [];
  }

  return saved.commands.map((cmd) => ({
    name: cmd.name,
    description: cmd.description,
    ...(cmd.displayName ? { displayName: cmd.displayName } : {}),
    ...(cmd.insertText ? { insertText: cmd.insertText } : {}),
  }));
}

export interface InvocableChatScope {
  projectId: string;
  worktreeId: string;
  standalone: boolean;
}

function inventoryProviderForTab(
  tab: PersistedChatTab,
  started: boolean = Boolean(tab.sdkSessionId) ||
    (tab.transcript?.messageCount ?? tab.messages.length) > 0,
): ModelHarness {
  if (started) return resolvePersistedChatExecutionHarness(tab, true);
  const provider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  return (
    tab.executionHarness ??
    (tab.model ? getExecutionHarnessForModel(tab.model) : undefined) ??
    (provider === 'claude' || provider === undefined ? 'claude' : 'codex')
  );
}

export async function readInvocableChatFacts(
  scope: { workspaceId: string; worktreeId: string },
  tab: PersistedChatTab,
  enableRef?: InvocableInventoryEnableRef,
  started?: boolean,
): Promise<{
  localSelections: ChatTabPluginSelections | undefined;
  enabledLocalSelections: ChatTabPluginSelections | undefined;
  provider: ModelHarness;
  discoveryProviderType: string | undefined;
  skippedMods: RemoteControlEditorSkippedMod[] | undefined;
}> {
  const agent = isAgentModel(tab.model)
    ? await getAgentModel(
        getAgentModelSelectionId(tab.model),
        scope.workspaceId,
        { recordMissingReceipt: false },
      )
    : null;
  const turn = (
    own: ChatTabPluginSelections | undefined,
  ): ChatTabPluginSelections | undefined =>
    agent ? mergePluginSelections(own, agent.pluginSelections) : own;
  return {
    localSelections: turn(tab.pluginSelections),
    enabledLocalSelections:
      enableRef &&
      turn(
        appendEnableRef(
          normalizePluginSelections(tab.pluginSelections),
          enableRef,
        ),
      ),
    provider:
      started === undefined
        ? inventoryProviderForTab(tab)
        : inventoryProviderForTab(tab, started),
    discoveryProviderType: resolveDiscoveryProviderType(tab),
    skippedMods: chatSkippedModsForecast(
      tab,
      readLatestChatDiscovery(scope.workspaceId, scope.worktreeId, tab.id) ??
        tab.discovery,
    ),
  };
}

export function chatSkippedModsForecast(
  tab: PersistedChatTab,
  discovery: WorktreeDiscovery | undefined,
): RemoteControlEditorSkippedMod[] | undefined {
  const forecast = discovery?.skippedMods;
  if (
    forecast === undefined ||
    forecast.length === 0 ||
    discovery?.providerType !== resolveDiscoveryProviderType(tab) ||
    !getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
    )
  )
    return undefined;
  return forecast.map((entry) => ({
    pluginId: entry.pluginId,
    reason: entry.reason,
  }));
}

export async function readInvocableResolveFacts(
  scope: { workspaceId: string; worktreeId: string },
  tab: PersistedChatTab,
  request: Omit<
    ResolveInvocableSelectionRequest,
    'projectPath' | 'chatTombstones'
  >,
): Promise<CatalogInvocableInventoryResolveParams> {
  let projectPath: string | undefined;
  try {
    projectPath = resolveWorktreeCwd(
      scope.workspaceId,
      scope.worktreeId,
      tab.selectedRepoId,
    );
  } catch {
    projectPath = undefined;
  }
  return invocableResolveParams({
    ...request,
    ...(tab.disabledGlobalPluginSelections && {
      chatTombstones: tab.disabledGlobalPluginSelections,
    }),
    ...(projectPath && { projectPath }),
  });
}
