/*
 * What the Antigravity provider runtime asks of the host process
 * (CAN-9909, Lane 3 PR 6).
 */
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { SessionResumeFailure } from '@canopy/protocol/session-recovery';

import type { AgentChatTarget, AgentSessionOptions } from '../../session/types';
import { createPortSlot } from '../port-slot';
import type {
  AgentWorkerContextSnapshot,
  ProviderAttentionTracker,
  ProviderAuthorizeCursorMcpTool,
  ProviderChatPluginOverlayOptions,
  ProviderChildLedgerTools,
  ProviderDelegationHostCommon,
  ProviderHostLoggingPort,
  ProviderHostNullable,
  ProviderHostOptional,
  ProviderHostType,
  ProviderInterfaceAdapterPort,
  ProviderMcpHttpProxyService,
  ProviderResolvePluginsOptions,
  ProviderResolvedEffectiveChatPluginContext,
  ProviderResolvedPlugins,
  ProviderStdioMcpBroker,
  ProviderTranscriptContext,
  ProviderTranscriptForkContext,
  ProviderWorkspaceRepoEntry,
  ProviderWorktreeTargetIds,
  WorkspaceType,
} from '../shared-host-types';

export interface AntigravityHostPort {
  readonly logging: ProviderHostLoggingPort;
  readonly interfaceAdapter: ProviderInterfaceAdapterPort;
  readonly workerContext: {
    assertAgentWorkerContext(entry: string): AgentWorkerContextSnapshot;
  };
  readonly connection: {
    isAntigravityConnectionEnabled(): Promise<boolean>;
    markAntigravityCatalogStale(): void;
    openAntigravityRuntime(
      input: ProviderHostType<'antigravityOpenRuntimeInput'>,
    ): Promise<ProviderHostType<'antigravityRuntime'>>;
  };
  readonly mcp: {
    getMcpHttpProxyService(): ProviderMcpHttpProxyService;
    getStdioMcpBroker(): Promise<ProviderStdioMcpBroker>;
    createMcpToolArgumentClassifier(): ProviderHostType<'mcpSchemaInputClassifier'>;
    authorizeCursorMcpTool: ProviderAuthorizeCursorMcpTool;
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
    buildCodeGraphToolPromptLines(
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity',
    ): string[];
    buildDeferredToolsGuidance(
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity',
    ): string;
    buildLedgerPlanModeInstruction(
      harness: 'claude' | 'codex' | 'cursor' | 'opencode' | 'antigravity',
    ): string;
  };
  readonly plugins: {
    resolveEffectiveChatPluginContext(
      selections: ChatTabPluginSelections | undefined,
      target: { projectId: string; worktreeId: string; chatId: string },
      overlay?: ProviderChatPluginOverlayOptions,
    ): Promise<ProviderResolvedEffectiveChatPluginContext>;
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
    getWorkspaceType(projectId: string): WorkspaceType | null;
    getWorkspaceWorktreeDir(projectId: string, worktreeId: string): string;
    resolveRegisteredChatWorktree(
      projectId: string,
      worktreeId: string,
    ): ProviderWorktreeTargetIds;
    listWorkspaceWorktreeRepoEntries(
      workspaceId: string,
      worktreePath: string,
    ): Promise<ProviderWorkspaceRepoEntry[]>;
    resolveAgentAttachmentsDirCandidates(
      projectId: string,
      worktreeId: string,
    ): string[];
    guardBotEntry(
      projectId: string,
      directories: readonly string[],
    ): Promise<void>;
    createTranscriptForkContext(
      scope: AgentChatTarget,
      providerLabel: 'Cursor' | 'Copilot' | 'Google',
      markerName?: string,
    ): ProviderTranscriptForkContext;
    readTranscriptRecoveryPrompt(
      scope: AgentChatTarget,
      userMessageId?: string,
    ): Promise<ProviderTranscriptContext>;
    isWorktreeChatMessageCommitted(
      scope: { projectId: string; worktreeId: string; chatId: string },
      messageId: string,
    ): Promise<boolean>;
    commitPendingPlanExit(
      event: ProviderHostType<'planExitRequestEvent'>,
    ): Promise<void>;
    getAttentionTracker(): ProviderAttentionTracker;
  };
}

export class AntigravityHostPortNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its AntigravityHostPort.');
    this.name = 'AntigravityHostPortNotConfiguredError';
  }
}

export class AntigravityHostPortAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its AntigravityHostPort.');
    this.name = 'AntigravityHostPortAlreadyConfiguredError';
  }
}

declare global {
  var __canopyAntigravityHostPortTestResolver:
    | (() => AntigravityHostPort)
    | undefined;
}

const slot = createPortSlot<AntigravityHostPort>({
  readGlobalTestResolver: () =>
    globalThis.__canopyAntigravityHostPortTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyAntigravityHostPortTestResolver = resolver;
  },
  createNotConfiguredError: () => new AntigravityHostPortNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new AntigravityHostPortAlreadyConfiguredError(),
});

export const configureAntigravityHostPort = (port: AntigravityHostPort): void =>
  slot.configure(port);
export const hasAntigravityHostPort = (): boolean => slot.has();
export const antigravityHostPort = (): AntigravityHostPort => slot.get();
export const setAntigravityHostPortTestResolver = (
  resolver: (() => AntigravityHostPort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetAntigravityHostPortForTests = (): void =>
  slot.resetForTests();

export type { AgentSessionOptions, SessionResumeFailure };
