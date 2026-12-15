/*
 * Type-only module augmentation binding `@canopy/core-runtime/node/agent/providers/shared`
 * extension slots to concrete desktop-shared, execution-engine, and provider SDK
 * types (CAN-9909, Lane 3 PR 6).
 *
 * Kept strictly type-only so Electron main host adapters can import it via
 * `import type` without loading any agent implementation module at runtime.
 */
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk';
import type { McpServerConfig as ClaudeMcpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { SessionConfig as CopilotSessionConfig } from '@github/copilot-sdk';
import type { Tool as McpSdkTool } from '@modelcontextprotocol/sdk/types.js';
import type {
  ApprovalCheck,
  ApprovalRequestDetails,
  ApprovalRuleTarget,
  DeferredToolsReloadScopeKey,
  McpQuestion,
  McpQuestionAnswer,
  PersistedChatMessage,
  PersistedChatTab,
  PlanExitRequestEvent,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type { AppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import type { CursorCapabilityProjection } from '@canopy/desktop-shared/lib/cursor-capabilities';
import type { CursorCanopyToolSurface } from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import type { PipelineEditorToolKey } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import type {
  EffectiveCapabilityContent,
  EffectiveCapabilityGrants,
  EffectiveCapabilityOmission,
  EffectiveCapabilitySelections,
  EffectiveCapabilitySnapshot,
} from '@canopy/desktop-shared/node/capabilities/effective-snapshot';
import type { CopilotRecipientHandle } from '@canopy/desktop-shared/node/copilot/recipient-handle';
import type { CopilotPreToolInput } from '@canopy/copilot-recipient/session-policy';
import type { InheritedCursorCapabilities } from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
import type { CursorLaunch } from '@canopy/desktop-shared/node/cursor/runtime-launch';
import type { CursorProviderProcess } from '@canopy/desktop-shared/node/cursor/runtime-process';
import type { CursorTurnGates } from '@canopy/desktop-shared/node/cursor/turn-driver';
import type { CursorRuntimeTarget } from '@canopy/desktop-shared/lib/cursor-runtime-targets';
import type {
  AgentMcpHttpAuthPin,
  MaterializedCapabilityOverlay,
} from '@canopy/desktop-shared/node/delegation/agent-artifacts';
import type {
  LocalDelegationContext,
  LocalDelegationRunner,
} from '@canopy/desktop-shared/node/delegation/local-runner';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import type {
  DelegationTranscriptChange,
  DelegationTranscriptPort,
} from '@canopy/desktop-shared/node/delegation/transcript-port';
import type {
  ResolvedAgentRouteSnapshot,
  RunnerAvailability,
} from '@canopy/desktop-shared/node/delegation';
import type {
  AntigravityRuntime,
  openAntigravityRuntime,
} from '@canopy/desktop-shared/node/antigravity/runtime';
import type { OpenCodeCapabilitySnapshot } from '@canopy/desktop-shared/node/opencode/capability-snapshot';
import type { OpenCodeInferenceRoute } from '@canopy/desktop-shared/node/opencode/inference-route';
import type { OpenCodeMcpLaunch } from '@canopy/desktop-shared/node/opencode/mcp-servers';
import type { OpenCodeUpdateDiagnostics } from '@canopy/desktop-shared/node/opencode/update-diagnostics';
import type {
  McpSchemaInputClassifier,
  OpenCodeSchemaValidator,
} from '@canopy/desktop-shared/node/opencode/schema-validation';
import type {
  ProviderProcess,
  ProviderProcessRequest,
  ProviderProcessSpawner,
} from '@canopy/desktop-shared/node/provider-process/spawn';
import type { CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import type { McpToolCallTranslation } from '@canopy/execution-engine/node/codex-runtime/mcp-tool-call-transform';
import type {
  LedgerChatSettings,
  LedgerChatTarget,
  LedgerChatToolsSession,
  LedgerToolInvocation,
  LedgerToolKey,
  LedgerToolsHost,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import type { TelemetryAttentionReason } from '@canopy/protocol/telemetry';
import type {
  AssertProviderHostTypesLoaded,
  ProviderHostTypesLoaded,
} from '@canopy/core-runtime/node/agent/providers/shared';

/**
 * Compiles only while the augmentation below is merged into the compilation
 * unit; every provider runtime and host adapter names it so a unit that drops
 * this file fails to compile instead of seeing `never` host types.
 */
export type AgentProviderHostTypeAugmentationsLoaded =
  AssertProviderHostTypesLoaded<ProviderHostTypesLoaded>;

declare module '@canopy/core-runtime/node/agent/providers/shared' {
  interface AgentProviderHostExtensionRegistry {
    hostTypesLoaded: true;
    acpMcpServer: AcpMcpServer;
    approvalCheck: ApprovalCheck;
    approvalRequestDetails: ApprovalRequestDetails;
    approvalRuleTarget: ApprovalRuleTarget;
    antigravityRuntime: AntigravityRuntime;
    antigravityOpenRuntimeInput: Omit<
      Parameters<typeof openAntigravityRuntime>[0],
      'spawnProcess'
    >;
    canopyInjectedToolKey: CanopyInjectedToolKey;
    canopyRouteToolKey:
      | CanopyInjectedToolKey
      | AppAdvisorToolKey
      | PipelineEditorToolKey;
    canopyRouteTool: {
      readonly name: string;
      readonly description: string;
      readonly inputSchema: JsonValue;
    };
    claudeMcpServerConfig: ClaudeMcpServerConfig;
    copilotMcpServers: NonNullable<CopilotSessionConfig['mcpServers']>;
    copilotModelEntry: CopilotModelEntry;
    copilotPreToolInput: CopilotPreToolInput;
    copilotRecipientHandle: CopilotRecipientHandle;
    cursorCanopyToolSurface: CursorCanopyToolSurface;
    cursorCapabilityProjection: CursorCapabilityProjection;
    cursorLaunch: CursorLaunch;
    cursorProviderProcess: CursorProviderProcess;
    cursorRuntimeTarget: CursorRuntimeTarget;
    cursorTurnGates: CursorTurnGates;
    deferredToolsReloadScopeKey: DeferredToolsReloadScopeKey;
    delegationParent: DelegationParent;
    delegationTranscriptChange: DelegationTranscriptChange;
    delegationTranscriptPort: DelegationTranscriptPort;
    effectiveCapabilityContent: Omit<EffectiveCapabilityContent, 'files'>;
    effectiveCapabilityGrants: EffectiveCapabilityGrants;
    effectiveCapabilityOmission: EffectiveCapabilityOmission;
    effectiveCapabilitySelections: EffectiveCapabilitySelections;
    effectiveCapabilitySnapshot: EffectiveCapabilitySnapshot;
    inheritedCursorCapabilities: InheritedCursorCapabilities;
    inheritedPluginBinding: {
      readonly installationDigest: string;
      readonly marketplaceId: string;
      readonly pluginName: string;
      readonly mcpServers: readonly {
        serverName: string;
        configDigest: string;
      }[];
      readonly mcpHttpAuthPreferences: readonly AgentMcpHttpAuthPin[];
    };
    jsonValue: JsonValue;
    ledgerToolsHost: LedgerToolsHost;
    ledgerChatSettings: LedgerChatSettings;
    ledgerChatTarget: LedgerChatTarget;
    ledgerChatToolsSession: LedgerChatToolsSession;
    ledgerToolInvocation: LedgerToolInvocation;
    ledgerToolKey: LedgerToolKey;
    localDelegationContext: LocalDelegationContext;
    localDelegationRunner: LocalDelegationRunner;
    materializedCapabilityOverlay: MaterializedCapabilityOverlay;
    mcpProxyRouteRegistration: {
      sessionId: string | null;
      serverId: string;
      configId: string;
      displayName: string;
      upstreamUrl: string;
      headers: Record<string, string>;
      oauthEnabled: boolean;
      authSupplier?: 'oauth' | 'canopy-cloud';
      oauthRequired?: boolean;
      oauthDefinition?: McpServerDefinitionData;
      oauthConfig?: McpServerConfigData;
      requireToolCallGate?: boolean;
      routeKey?: string;
      snapshotKey?: string;
    };
    mcpQuestion: McpQuestion;
    mcpQuestionAnswer: McpQuestionAnswer;
    mcpSchemaInputClassifier: McpSchemaInputClassifier;
    mcpSdkTool: McpSdkTool;
    mcpToolCallTranslation: McpToolCallTranslation;
    openCodeCapabilitySnapshot: OpenCodeCapabilitySnapshot;
    openCodeInferenceRoute: OpenCodeInferenceRoute;
    openCodeMcpLaunch: OpenCodeMcpLaunch;
    openCodeMcpSchemaValidator: OpenCodeSchemaValidator;
    persistedChatMessage: PersistedChatMessage;
    pluginResolvedPath: {
      pluginPath: string;
      pluginName: string;
      marketplaceId: string;
      category: string;
      provider: 'claude' | 'codex';
      mode: 'native' | 'compat';
      primaryAuthPluginPath?: string | null;
    };
    standaloneSkill: {
      ref: { sourceId: string; skillName: string };
      sourceDir: string;
      description: string;
      userInvocable?: boolean;
    };
    telemetryAttentionReason: TelemetryAttentionReason;
    persistedChatTab: PersistedChatTab;
    planExitRequestEvent: PlanExitRequestEvent;
    preferencesData: PreferencesData;
    providerProcess: ProviderProcess;
    providerProcessRequest: ProviderProcessRequest;
    providerProcessSpawner: ProviderProcessSpawner;
    resolvedAgentRouteSnapshot: ResolvedAgentRouteSnapshot;
    runnerAvailability: RunnerAvailability;
    /** The OpenCode turn's ignored-update diagnostic; the host widens it to its session record. */
    sessionDiagnosticRecord: {
      readonly version: 1;
      readonly timestamp: string;
      readonly kind: 'opencode_ignored_updates';
      readonly sessionKey: string;
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly providerType: 'opencode';
      readonly turnUserMessageId?: string;
      readonly opencodeRuntimeVersion?: string;
      readonly opencodeUpdates: OpenCodeUpdateDiagnostics;
    };
  }
}
