/*
 * What the Copilot provider runtime asks of the host process
 * (CAN-9909, Lane 3 PR 6).
 */
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';

import type { AgentChatTarget } from '../../session/types';
import { createPortSlot } from '../port-slot';
import type {
  AgentWorkerContextSnapshot,
  ProviderApprovalOutcome,
  ProviderApprovalSessionHandle,
  ProviderAuthorizeCursorMcpTool,
  ProviderChatPluginOverlayOptions,
  ProviderDeferredToolsReloadCoordinator,
  ProviderDelegationHostCommon,
  ProviderHostLoggingPort,
  ProviderHostOptional,
  ProviderHostType,
  ProviderInheritedPluginBinding,
  ProviderInterfaceAdapterPort,
  ProviderLocalMemoryPolicy,
  ProviderMcpHttpProxyService,
  ProviderResolvePluginsOptions,
  ProviderResolvedEffectiveChatPluginContext,
  ProviderResolvedPlugins,
  ProviderTranscriptForkContext,
  ProviderWorktreeTargetIds,
} from '../shared-host-types';

export interface CopilotManagedRuntimeOptions {
  owner: {
    readonly kind: 'turn' | 'subagent' | 'pipeline' | 'discovery';
    readonly id: string;
  };
  signal: AbortSignal;
  cwd?: string;
  workspaceId?: string;
  requireAccount?: boolean;
  purpose?: 'session' | 'models' | 'quota' | 'thinking-levels' | 'setup-probe';
  executionKind?: 'agent' | 'pipeline';
  restrictedEnvironment?: boolean;
  environment?: Record<string, string>;
}

export interface CopilotHomeCapabilities {
  inherited: ProviderHostType<'inheritedCursorCapabilities'>;
  inheritedPluginRefs: readonly {
    marketplaceId: string;
    pluginName: string;
    pluginPath?: string;
  }[];
}

export interface CopilotHostPort {
  readonly logging: ProviderHostLoggingPort;
  readonly interfaceAdapter: ProviderInterfaceAdapterPort;
  readonly workerContext: {
    assertAgentWorkerContext(entry: string): AgentWorkerContextSnapshot;
  };
  readonly connection: {
    openManagedCopilotRuntime(
      options: CopilotManagedRuntimeOptions,
    ): Promise<ProviderHostType<'copilotRecipientHandle'>>;
    assertCopilotConnectionGeneration(expectedGeneration: number): void;
    assertCopilotModelAvailable(
      model: string | undefined,
      signal?: AbortSignal,
    ): Promise<ProviderHostType<'copilotModelEntry'>>;
  };
  readonly approvals: {
    authorizeCursorMcpTool: ProviderAuthorizeCursorMcpTool;
    authorizeCopilotNativeTool(
      input: ProviderHostType<'copilotPreToolInput'>,
      context: {
        cwd: string;
        approval: ProviderApprovalSessionHandle;
        planMode: boolean;
        signal: AbortSignal;
        toolUseId: string;
      },
    ): Promise<ProviderApprovalOutcome>;
    readonly deferredToolsReloadCoordinator: ProviderDeferredToolsReloadCoordinator;
  };
  readonly mcp: {
    getMcpHttpProxyService(): ProviderMcpHttpProxyService;
  };
  readonly delegation: ProviderDelegationHostCommon & {
    captureHomeCapabilities(input: {
      root: string;
      projection: ProviderHostType<'cursorCapabilityProjection'>;
      inheritedPluginBindings?: readonly ProviderInheritedPluginBinding[];
      prepared: { skillIds: readonly string[]; commandIds: readonly string[] };
      signal: AbortSignal;
    }): Promise<{
      overlay: ProviderHostOptional<'materializedCapabilityOverlay'>;
      skipped: readonly string[];
    }>;
  };
  readonly tools: {
    buildCoworkInjectedToolPrompt(
      provider:
        | 'claude'
        | 'codex'
        | 'cursor'
        | 'copilot'
        | 'antigravity'
        | 'opencode',
      includeChatVisuals: boolean,
      includeDeferredTools?: boolean,
    ): string;
    buildWorktreeInjectedToolPrompt(
      provider:
        | 'claude'
        | 'codex'
        | 'cursor'
        | 'copilot'
        | 'antigravity'
        | 'opencode',
      includeCodeGraphTools: boolean,
      includeSplitAgentTools: boolean,
      includeChatVisuals: boolean,
      includeDeferredTools?: boolean,
    ): string;
    buildLocalMemoryPromptNudge(
      enabled: boolean,
      privateMemory?: boolean,
    ): string | undefined;
  };
  readonly plugins: {
    resolveEffectiveChatPluginContext(
      selections: ChatTabPluginSelections | undefined,
      target: { projectId: string; worktreeId: string; chatId: string },
      overlay?: ProviderChatPluginOverlayOptions,
    ): Promise<ProviderResolvedEffectiveChatPluginContext>;
    requestChatTombstones(
      overlay: ProviderChatPluginOverlayOptions,
    ): ProviderChatPluginOverlayOptions;
    discoverHomeCapabilities(input: {
      cwd: string;
      selections: ChatTabPluginSelections;
      tombstones?: PluginSelectionTombstones;
      signal?: AbortSignal;
    }): Promise<CopilotHomeCapabilities>;
    refreshInvocableInventoryAfterMutation(reason: string): void;
    resolvePlugins(
      selections: ChatTabPluginSelections,
      projectId: string,
      worktreeId: string,
      chatId: string,
      options?: ProviderResolvePluginsOptions,
    ): Promise<ProviderResolvedPlugins>;
    buildCursorCapabilityProjection(
      standaloneSkills: readonly ProviderHostType<'standaloneSkill'>[],
      plugins: readonly ProviderHostType<'pluginResolvedPath'>[],
      pluginsWithMcpServers: ReadonlySet<string>,
      cursorNotices: string[],
      warnings: string[],
      inherited?: ProviderHostType<'inheritedCursorCapabilities'>,
      additionalPluginMembers?: ReadonlySet<string>,
    ): ProviderHostType<'cursorCapabilityProjection'>;
  };
  readonly workspace: {
    isCoworkWorkspace(projectId: string): boolean;
    getWorktreeDataDir(projectId: string, worktreeId: string): string;
    resolveWorktreeTargetIds(
      projectId: string,
      worktreeId: string,
    ): ProviderWorktreeTargetIds | null;
    readPreferencesFile(): Promise<ProviderHostType<'preferencesData'>>;
    resolveLocalMemoryPolicy(options: {
      projectId: string;
      worktreeId: string;
    }): Promise<ProviderLocalMemoryPolicy>;
    createTranscriptForkContext(
      scope: AgentChatTarget,
      providerLabel: 'Cursor' | 'Copilot' | 'Google',
      markerName?: string,
    ): ProviderTranscriptForkContext;
    hasTranscriptMessage(
      scope: { projectId: string; worktreeId: string },
      chatId: string,
      messageId: string,
    ): Promise<boolean>;
  };
}

export class CopilotHostPortNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CopilotHostPort.');
    this.name = 'CopilotHostPortNotConfiguredError';
  }
}

export class CopilotHostPortAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its CopilotHostPort.');
    this.name = 'CopilotHostPortAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCopilotHostPortTestResolver: (() => CopilotHostPort) | undefined;
}

const slot = createPortSlot<CopilotHostPort>({
  readGlobalTestResolver: () => globalThis.__canopyCopilotHostPortTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyCopilotHostPortTestResolver = resolver;
  },
  createNotConfiguredError: () => new CopilotHostPortNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new CopilotHostPortAlreadyConfiguredError(),
});

export const configureCopilotHostPort = (port: CopilotHostPort): void =>
  slot.configure(port);
export const hasCopilotHostPort = (): boolean => slot.has();
export const copilotHostPort = (): CopilotHostPort => slot.get();
export const setCopilotHostPortTestResolver = (
  resolver: (() => CopilotHostPort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetCopilotHostPortForTests = (): void => slot.resetForTests();
