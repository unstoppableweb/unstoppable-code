/*
 * The Claude session's way to its host (CAN-9909, Lane 3 PR 4b). Each export
 * keeps the name the session imported from Electron main before the move and
 * forwards to `claudeRuntimeHostPort().session` at call time, so no host
 * service is captured at module load and test resolvers still take effect.
 */
import { claudeRuntimeHostPort } from '@canopy/core-runtime/node/agent/providers/claude';
import type {
  ClaudeSessionHostBillingPort as Billing,
  ClaudeSessionHostObservabilityPort as Observability,
  ClaudeSessionHostProcessPort as Process,
  ClaudeSessionHostToolsPort as Tools,
  ClaudeSessionHostWorkspacePort as Workspace,
} from './session-host-port';

export type {
  AgentInterfacePort,
  ApprovalSessionHandle,
  ClaudeAmbientSecretEnv,
  ClaudeManagedDelegationSession as ManagedDelegationSession,
  ClaudeSkillUsageTracker as SkillUsageTracker,
  LedgerChatSettings,
  LedgerChatTarget,
  LedgerChatToolsSession,
} from './session-host-port';

const billing = (): Billing => claudeRuntimeHostPort().session.billing;
const observability = (): Observability =>
  claudeRuntimeHostPort().session.observability;
const tools = (): Tools => claudeRuntimeHostPort().session.tools;
const workspace = (): Workspace => claudeRuntimeHostPort().session.workspace;
const hostProcess = (): Process => claudeRuntimeHostPort().session.process;

// Logging.
export const logMainProcessWarn = (message: string, context?: unknown): void =>
  claudeRuntimeHostPort().logWarn(message, context);
export const logMainProcessError: Observability['logError'] = (...args) =>
  observability().logError(...args);

// Billing, gateways, native auth, account proxy and work owner.
export const buildClaudeProxyEnv: Billing['buildClaudeProxyEnv'] = (...args) =>
  billing().buildClaudeProxyEnv(...args);
export const buildBrokeredOrgGatewayClaudeEnv: Billing['buildBrokeredOrgGatewayClaudeEnv'] =
  (...args) => billing().buildBrokeredOrgGatewayClaudeEnv(...args);
export const resolveSessionAiCreditsAttribution: Billing['resolveSessionAiCreditsAttribution'] =
  (...args) => billing().resolveSessionAiCreditsAttribution(...args);
export const emitAiCreditsRoutingStatus: Billing['emitAiCreditsRoutingStatus'] =
  (...args) => billing().emitAiCreditsRoutingStatus(...args);
export const emitAiCreditsUsageLimitReached: Billing['emitAiCreditsUsageLimitReached'] =
  (...args) => billing().emitAiCreditsUsageLimitReached(...args);
export const emitAiCreditsNoBillingSource: Billing['emitAiCreditsNoBillingSource'] =
  (...args) => billing().emitAiCreditsNoBillingSource(...args);
export const getAiCreditsRoutingContext: Billing['getAiCreditsRoutingContext'] =
  (...args) => billing().getAiCreditsRoutingContext(...args);
export const hasUserSuppliedProviderCredential: Billing['hasUserSuppliedProviderCredential'] =
  (...args) => billing().hasUserSuppliedProviderCredential(...args);
export const isAiCreditsChosenOverAccountProxy: Billing['isAiCreditsChosenOverAccountProxy'] =
  (...args) => billing().isAiCreditsChosenOverAccountProxy(...args);
export const resolveAiCreditsRoutingDecision: Billing['resolveAiCreditsRoutingDecision'] =
  (...args) => billing().resolveAiCreditsRoutingDecision(...args);
export const routingAttemptOf: Billing['routingAttemptOf'] = (...args) =>
  billing().routingAttemptOf(...args);
export const resolveOrgGatewayCredential: Billing['resolveOrgGatewayCredential'] =
  (...args) => billing().resolveOrgGatewayCredential(...args);
export const markOrgGatewayCredentialRejected: Billing['markOrgGatewayCredentialRejected'] =
  (...args) => billing().markOrgGatewayCredentialRejected(...args);
export const checkModelGatewayRoute: Billing['checkModelGatewayRoute'] = (
  ...args
) => billing().checkModelGatewayRoute(...args);
export const getCurrentModelGatewayIndex: Billing['getCurrentModelGatewayIndex'] =
  () => billing().getCurrentModelGatewayIndex();
export const getMockLlmOrigin: Billing['getMockLlmOrigin'] = () =>
  billing().getMockLlmOrigin();
export const detectAiCreditsNoBillingSource: Billing['detectAiCreditsNoBillingSource'] =
  (...args) => billing().detectAiCreditsNoBillingSource(...args);
export const startQuotaObservation: Billing['startQuotaObservation'] = (
  ...args
) => billing().startQuotaObservation(...args);
export const markProviderQuotaReached: Billing['markProviderQuotaReached'] = (
  ...args
) => billing().markProviderQuotaReached(...args);
export const isProviderNativelyAuthenticated: Billing['isProviderNativelyAuthenticated'] =
  (...args) => billing().isProviderNativelyAuthenticated(...args);
export const isProviderNativelyAuthenticatedBeforeRefusal: Billing['isProviderNativelyAuthenticatedBeforeRefusal'] =
  (...args) => billing().isProviderNativelyAuthenticatedBeforeRefusal(...args);
export const isProviderNativelyAuthenticatedForRouting: Billing['isProviderNativelyAuthenticatedForRouting'] =
  (...args) => billing().isProviderNativelyAuthenticatedForRouting(...args);
export const refreshProviderAuthAfterNativeFailure: Billing['refreshProviderAuthAfterNativeFailure'] =
  (...args) => billing().refreshProviderAuthAfterNativeFailure(...args);
export const peekProviderAccountIdentity: Billing['peekProviderAccountIdentity'] =
  (...args) => billing().peekProviderAccountIdentity(...args);
export const resolveAccountProxySessionRoute: Billing['resolveAccountProxySessionRoute'] =
  (...args) => billing().resolveAccountProxySessionRoute(...args);
export const watchAccountProxySwitches: Billing['watchAccountProxySwitches'] = (
  ...args
) => billing().watchAccountProxySwitches(...args);
export const captureSessionWorkOwner: Billing['captureSessionWorkOwner'] = (
  ...args
) => billing().captureSessionWorkOwner(...args);
export const resolveSessionWorkOwner: Billing['resolveSessionWorkOwner'] = (
  ...args
) => billing().resolveSessionWorkOwner(...args);

// Usage limits, retries, attention and observability.
export const recordChatEventDropped: Observability['recordChatEventDropped'] = (
  ...args
) => observability().recordChatEventDropped(...args);
export const recordUsageLimitedChat: Observability['recordUsageLimitedChat'] = (
  ...args
) => observability().recordUsageLimitedChat(...args);
export const buildUsageLimitedEntry: Observability['buildUsageLimitedEntry'] = (
  ...args
) => observability().buildUsageLimitedEntry(...args);
export const buildAccountProxyUsageLimitedEntry: Observability['buildAccountProxyUsageLimitedEntry'] =
  (...args) => observability().buildAccountProxyUsageLimitedEntry(...args);
export const classifyAccountChangeResume: Observability['classifyAccountChangeResume'] =
  (...args) => observability().classifyAccountChangeResume(...args);
export const resolveWorkspaceRecordingSnapshot: Observability['resolveWorkspaceRecordingSnapshot'] =
  (...args) => observability().resolveWorkspaceRecordingSnapshot(...args);
export const noteChatSessionEvent: Observability['noteChatSessionEvent'] = (
  ...args
) => observability().noteChatSessionEvent(...args);
export const getAttentionTracker: Observability['getAttentionTracker'] = () =>
  observability().getAttentionTracker();
export const getExecutionObservabilityIngest: Observability['getExecutionObservabilityIngest'] =
  () => observability().getExecutionObservabilityIngest();
export const captureClaudeContextSnapshot: Observability['captureClaudeContextSnapshot'] =
  (...args) => observability().captureClaudeContextSnapshot(...args);
export const claudeContextEndTokens: Observability['claudeContextEndTokens'] = (
  ...args
) => observability().claudeContextEndTokens(...args);

// Plugins, MCP routes, approvals, delegation and the Canopy tool runtime.
export const resolvePlugins: Tools['resolvePlugins'] = (...args) =>
  tools().resolvePlugins(...args);
export const resolveEffectiveChatPluginContext: Tools['resolveEffectiveChatPluginContext'] =
  (...args) => tools().resolveEffectiveChatPluginContext(...args);
export const loadCachedInventory: Tools['loadCachedInventory'] = () =>
  tools().loadCachedInventory();
export const normalizeInvocationToken: Tools['normalizeInvocationToken'] = (
  ...args
) => tools().normalizeInvocationToken(...args);
export const createSkillUsageTracker: Tools['createSkillUsageTracker'] = (
  ...args
) => tools().createSkillUsageTracker(...args);
export const getMcpHttpProxyService: Tools['getMcpHttpProxyService'] = () =>
  tools().getMcpHttpProxyService();
export const rejectAllForSession: Tools['rejectAllPendingMcpRequestsForSession'] =
  (...args) => tools().rejectAllPendingMcpRequestsForSession(...args);
export const mayExposeLedgerTools: Tools['mayExposeLedgerTools'] = (...args) =>
  tools().mayExposeLedgerTools(...args);
export const openLedgerChatTools: Tools['openLedgerChatTools'] = (...args) =>
  tools().openLedgerChatTools(...args);
export const ambientTurnClaudeToolRefusal: Tools['ambientTurnClaudeToolRefusal'] =
  (...args) => tools().ambientTurnClaudeToolRefusal(...args);
export const botModeToolRefusal: Tools['botModeToolRefusal'] = (...args) =>
  tools().botModeToolRefusal(...args);
export const managedDelegationEnabled: Tools['managedDelegationEnabled'] = (
  ...args
) => tools().managedDelegationEnabled(...args);
export const createManagedDelegationSession: Tools['createManagedDelegationSession'] =
  (...args) => tools().createManagedDelegationSession(...args);

// Workspace, code graph, plans, preferences and secrets.
export const isCodeGraphAvailableForWorkspace: Workspace['isCodeGraphAvailableForWorkspace'] =
  (...args) => workspace().isCodeGraphAvailableForWorkspace(...args);
export const buildCodeGraphAvailabilityPrompt: Workspace['buildCodeGraphAvailabilityPrompt'] =
  (...args) => workspace().buildCodeGraphAvailabilityPrompt(...args);
type CodeGraph = Workspace['codeGraph'];
/** The steering text Claude gets when a code graph exists for the worktree. */
export const claudeCodeGraphSteeringContext = (): string =>
  workspace().codeGraph.steeringContext;
export const buildClaudeCodeGraphPreToolUseContext: CodeGraph['buildPreToolUseContext'] =
  (...args) => workspace().codeGraph.buildPreToolUseContext(...args);
export const isClaudeCodeGraphBuildToolName: CodeGraph['isBuildToolName'] = (
  ...args
) => workspace().codeGraph.isBuildToolName(...args);
export const isClaudeCodeGraphPostToolUse: CodeGraph['isPostToolUse'] = (
  ...args
) => workspace().codeGraph.isPostToolUse(...args);
export const isClaudeCodeGraphToolName: CodeGraph['isToolName'] = (...args) =>
  workspace().codeGraph.isToolName(...args);
export const loadConfiguredClaudeCodeGraphSourceExtensions: CodeGraph['loadConfiguredSourceExtensions'] =
  (...args) => workspace().codeGraph.loadConfiguredSourceExtensions(...args);
export const beginClaudeCodeGraphToolCall: CodeGraph['beginToolCall'] = (
  ...args
) => workspace().codeGraph.beginToolCall(...args);
export const isClaudeCodeGraphOrientationCurrent: CodeGraph['isOrientationCurrent'] =
  (...args) => workspace().codeGraph.isOrientationCurrent(...args);
export const readClaudeCodeGraphToolAnswer: CodeGraph['readToolAnswer'] = (
  ...args
) => workspace().codeGraph.readToolAnswer(...args);
export const recordClaudeCodeGraphOrientation: CodeGraph['recordOrientation'] =
  (...args) => workspace().codeGraph.recordOrientation(...args);
export const buildPlanFileSystemInstruction: Workspace['buildPlanFileSystemInstruction'] =
  (...args) => workspace().buildPlanFileSystemInstruction(...args);
export const commitPendingPlanExit: Workspace['commitPendingPlanExit'] = (
  ...args
) => workspace().commitPendingPlanExit(...args);
export const trackedPlanHost = (): Workspace['trackedPlans'] =>
  workspace().trackedPlans;
export const addSessionSlashCommands: Workspace['addSessionSlashCommands'] = (
  ...args
) => workspace().addSessionSlashCommands(...args);
export const bindInMemoryAttachments: Workspace['bindInMemoryAttachments'] = (
  ...args
) => workspace().bindInMemoryAttachments(...args);
export const readLatestPreferencesFile: Workspace['readLatestPreferencesFile'] =
  () => workspace().readLatestPreferencesFile();
export const readLocalMemoryEnabledPreference: Workspace['readLocalMemoryEnabledPreference'] =
  () => workspace().readLocalMemoryEnabledPreference();
export const secretFileReadRedirect: Workspace['secretFileReadRedirect'] = (
  ...args
) => workspace().secretFileReadRedirect(...args);
export const ambientSecretDenyRules: Workspace['ambientSecretDenyRules'] = () =>
  workspace().ambientSecretDenyRules();
export const ambientSecretModeChanged: Workspace['ambientSecretModeChanged'] = (
  ...args
) => workspace().ambientSecretModeChanged(...args);
export const openClaudeAmbientSecretEnv: Workspace['openClaudeAmbientSecretEnv'] =
  (...args) => workspace().openClaudeAmbientSecretEnv(...args);

// The hosted Claude CLI child.
export const spawnClaudeCodeProcessOffMain: Process['spawnClaudeCodeProcessOffMain'] =
  (...args) => hostProcess().spawnClaudeCodeProcessOffMain(...args);
export const withholdClaudeProcessStdoutCreditUntil: Process['withholdClaudeProcessStdoutCreditUntil'] =
  (...args) => hostProcess().withholdClaudeProcessStdoutCreditUntil(...args);
export const recordHostedClaudeProcessDiagnostic: Process['recordHostedClaudeProcessDiagnostic'] =
  (...args) => hostProcess().recordHostedClaudeProcessDiagnostic(...args);
export const createE2eClaudeQueryWithPrelude: Process['createE2eClaudeQueryWithPrelude'] =
  (input) => hostProcess().createE2eClaudeQueryWithPrelude(input);
export const admitClaudeSessionMods: Process['admitClaudeSessionMods'] = (
  ...args
) => hostProcess().admitClaudeSessionMods(...args);
