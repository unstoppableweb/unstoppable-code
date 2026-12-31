import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

import type { AgentSessionOptions } from '../../session/types';
import { createPortSlot } from '../port-slot';
import type {
  AgentWorkerContextSnapshot,
  ProviderAuthorizeCursorMcpTool,
  ProviderChatPluginOverlayOptions,
  ProviderChildLedgerTools,
  ProviderDeferredToolsReloadCoordinator,
  ProviderDelegationHostCommon,
  ProviderDelegationNativePolicy,
  ProviderHostLoggingPort,
  ProviderHostNullable,
  ProviderHostOptional,
  ProviderHostType,
  ProviderInheritedPluginBinding,
  ProviderInterfaceAdapterPort,
  ProviderLocalMemoryPolicy,
  ProviderMcpHttpProxyService,
  ProviderResolvePluginsOptions,
  ProviderResolvedEffectiveChatPluginContext,
  ProviderResolvedPlugins,
  ProviderStdioMcpBroker,
  ProviderTurnVisualLedger,
  ProviderWorktreeTargetIds,
} from '../shared-host-types';

export interface OpenCodeAiCreditsAttribution {
  workspaceName?: string;
  worktreeName?: string;
  workOwner?: WorkOwner;
  organizationProjectId?: string;
}

export type OpenCodeProcessOwner =
  ProviderHostType<'providerProcessRequest'> extends {
    readonly owner: infer TOwner;
  }
    ? TOwner
    : { readonly kind: string; readonly id: string };

export interface OpenCodeExecutionRuntimeHandle {
  runtimeIdentity: {
    version: string;
    executableSha256?: string;
    platform: string;
  };
  executable: string;
  spawnProcess: ProviderHostType<'providerProcessSpawner'>;
  processOwner: OpenCodeProcessOwner;
  env: NodeJS.ProcessEnv;
  projectVariableNames?: readonly string[];
  providerConfig: Record<string, unknown>;
  generation: number;
  signal: AbortSignal;
  close(): Promise<void>;
  rawModelId: string;
  supportsVision: boolean;
  supportedThinkingLevels: readonly ThinkingLevel[];
  inferenceRoute?: ProviderHostType<'openCodeInferenceRoute'>;
  accountScope: 'native' | 'ai_credits';
  inferenceFunding?: 'ai-credits' | 'org-gateway';
  failureError?: (
    fallback?: unknown,
    requestRejected?: boolean,
  ) => Error & { api_error_status?: number };
}

export interface OpenCodeExecutionRuntimeInput {
  model: string;
  sessionId: string;
  cwd?: string;
  signal: AbortSignal;
  attribution: () => Promise<OpenCodeAiCreditsAttribution>;
  workspaceId?: string;
  restrictedEnvironment?: boolean;
  executionKind?: 'agent' | 'pipeline';
  environment?: Record<string, string>;
  scopedModelDiscovery?: boolean;
  expectedInferenceBindingKey?: string;
}

export interface OpenCodeHomeCapabilities {
  inherited: ProviderHostType<'inheritedCursorCapabilities'>;
  inheritedPluginRefs: readonly {
    marketplaceId: string;
    pluginName: string;
    pluginPath?: string;
  }[];
}

export interface OpenCodeHostPort {
  readonly logging: ProviderHostLoggingPort;
  readonly interfaceAdapter: ProviderInterfaceAdapterPort;
  readonly workerContext: {
    assertAgentWorkerContext(entry: string): AgentWorkerContextSnapshot;
    currentAgentWorkerContext(): AgentWorkerContextSnapshot | undefined;
    readonly spawnProviderProcess: ProviderHostType<'providerProcessSpawner'>;
  };
  readonly connection: {
    assertOpenCodeConnectionGeneration(expectedGeneration: number): void;
    openExecutionRuntime(
      input: OpenCodeExecutionRuntimeInput,
    ): Promise<OpenCodeExecutionRuntimeHandle>;
    resolveSessionAiCreditsAttribution(
      opts: AgentSessionOptions,
    ): Promise<OpenCodeAiCreditsAttribution>;
  };
  readonly approvals: {
    authorizeCursorMcpTool: ProviderAuthorizeCursorMcpTool;
    readonly deferredToolsReloadCoordinator: ProviderDeferredToolsReloadCoordinator;
  };
  readonly mcp: {
    sessionRouteToken?(): string;
    getMcpHttpProxyService(): ProviderMcpHttpProxyService;
    getStdioMcpBroker(): Promise<ProviderStdioMcpBroker>;
    readonly validateOpenCodeMcpSchema: ProviderHostType<'openCodeMcpSchemaValidator'>;
  };
  readonly delegation: ProviderDelegationHostCommon & {
    readonly childLedgerTools: readonly {
      readonly key: ProviderHostType<'ledgerToolKey'>;
      readonly description: string;
      readonly inputSchema: ProviderHostType<'jsonValue'>;
      readonly readOnly: boolean;
    }[];
    childLedgerGuidance(ledger: ProviderChildLedgerTools | undefined): string;
    retainChildLedgerTools(
      context: ProviderHostType<'localDelegationContext'>,
      delegation: ProviderHostOptional<'delegationParent'>,
      open:
        | ((
            context: ProviderHostType<'localDelegationContext'>,
          ) => Promise<ProviderChildLedgerTools | undefined>)
        | undefined,
    ): Promise<ProviderChildLedgerTools | undefined>;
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
    openCodeDelegationPolicyIdentity(
      tools: ProviderDelegationNativePolicy,
      retainedRoots: readonly string[],
      signal: AbortSignal,
    ): Promise<unknown>;
  };
  readonly tools: {
    mayExposeLedgerTools(
      target: ProviderHostType<'ledgerChatTarget'>,
      host?: ProviderHostType<'ledgerToolsHost'>,
    ): boolean;
    openLedgerChatTools(input: {
      target: ProviderHostType<'ledgerChatTarget'>;
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity';
      readSettings: () => ProviderHostType<'ledgerChatSettings'>;
      selectedRepoId?: string;
    }): Promise<ProviderHostNullable<'ledgerChatToolsSession'>>;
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
    buildDeferredToolsGuidance(
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity',
    ): string;
    buildLedgerPlanModeInstruction(
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity',
    ): string;
    buildLocalMemoryPromptNudge(
      enabled: boolean,
      privateMemory?: boolean,
    ): string | undefined | Promise<string | undefined>;
    chatVisualsPromptEligible(
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity',
      surface: 'worktree' | 'cowork',
    ): boolean;
    openTurnLedger(target: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    }): ProviderTurnVisualLedger;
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
    }): Promise<OpenCodeHomeCapabilities>;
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
    readChatTabsFile(
      projectId: string,
      worktreeId: string,
    ): Promise<{
      readonly tabs: readonly ProviderHostType<'persistedChatTab'>[];
    }>;
    readChatTranscript(
      projectId: string,
      worktreeId: string,
      chatId: string,
    ): Promise<readonly ProviderHostType<'persistedChatMessage'>[]>;
    publishOpenCodePlanProposal(request: {
      projectId: string;
      worktreeId: string;
      chatId: string;
      plan: string;
      userMessageId?: string;
      isCurrent: () => boolean;
      presentPlanExit: (
        event: ProviderHostType<'planExitRequestEvent'>,
      ) => void;
    }): Promise<void>;
    recordSessionDiagnostic(
      record: ProviderHostType<'sessionDiagnosticRecord'>,
    ): void;
  };
}

export class OpenCodeHostPortNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its OpenCodeHostPort.');
    this.name = 'OpenCodeHostPortNotConfiguredError';
  }
}

export class OpenCodeHostPortAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its OpenCodeHostPort.');
    this.name = 'OpenCodeHostPortAlreadyConfiguredError';
  }
}

declare global {
  var __canopyOpenCodeHostPortTestResolver:
    | (() => OpenCodeHostPort)
    | undefined;
}

const slot = createPortSlot<OpenCodeHostPort>({
  readGlobalTestResolver: () => globalThis.__canopyOpenCodeHostPortTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyOpenCodeHostPortTestResolver = resolver;
  },
  createNotConfiguredError: () => new OpenCodeHostPortNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new OpenCodeHostPortAlreadyConfiguredError(),
});

export const configureOpenCodeHostPort = (port: OpenCodeHostPort): void =>
  slot.configure(port);
export const hasOpenCodeHostPort = (): boolean => slot.has();
export const openCodeHostPort = (): OpenCodeHostPort => slot.get();
export const setOpenCodeHostPortTestResolver = (
  resolver: (() => OpenCodeHostPort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetOpenCodeHostPortForTests = (): void => slot.resetForTests();
