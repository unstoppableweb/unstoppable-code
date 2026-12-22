/*
 * Codex provider runtime port (CAN-9909, Lane 3 PR 5).
 *
 * The Codex provider implementation lives in
 * `@canopy/desktop-shared/node/agent/providers/codex/*`, and only the composing
 * host (`canopy-runtime/desktop-runtime.ts` on Electron main, or the core
 * daemon's agent host) loads it at runtime and installs it here. Every other
 * Electron main module reaches the Codex runtime through this core-runtime
 * port, keeping the implementation-imports baseline shrinking toward empty.
 */
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type {
  CodexSpeedRouteObservation,
  CodexSpeedRouteDecision,
} from '@canopy/protocol/canopy-core';
import type { CodexSpeed } from '@canopy/protocol/automations';

import type { CodexGatewayProxyService } from '../../../model-broker/gateway-proxy';
import type {
  CodexBuildDynamicToolSpecsOptionsContract,
  CodexCapabilityTransitionContract,
  CodexCapabilityTransitionInputContract,
  CodexConfigContract,
  CodexDelegationPreparationContract,
  CodexDiscoveryOptionsContract,
  CodexDiscoveryResultContract,
  CodexForkOptionsContract,
  CodexHostExtension,
  CodexHostParam,
  CodexJsonValue,
  CodexMcpLauncherCommandContract,
  CodexPlatformOperatingSystem,
  CodexSpeedAdmissionContract,
  CodexSpeedRouteEvidenceContract,
  CodexSpeedRouteFactsContract,
  CodexSpeedRouteInputsContract,
  CodexSpeedRouteProfileContract,
  CodexSpeedTurnFailureContract,
  CodexThreadSandboxKind,
  CodexWorkerRunEntry,
  CodexWorkerRuntime,
  DeliveryHistoryVerdict,
} from './types';

export interface CodexProviderRuntimePort {
  // codex-worker-runtime
  readonly onCodexWorkerRuntimeReplaced: (listener: () => void) => () => void;
  readonly acquireCodexWorkerRuntime: () => CodexHostExtension<'codexRuntimeService'>;
  readonly shutdownCodexWorkerRuntime: () => Promise<void>;
  readonly resetCodexWorkerRuntimeForTests: () => Promise<void>;
  readonly codexRuntimeForWorkerRun: (
    entry: CodexWorkerRunEntry,
  ) => CodexHostExtension<'codexRuntimeService'>;
  readonly getCodexWorkerRuntime: () => CodexWorkerRuntime;

  // codex-gateway-proxy-service
  readonly getCodexGatewayProxyService: () => CodexGatewayProxyService;

  // capability-store
  readonly getDesktopCodexCapabilityStore: () => CodexHostExtension<'codexCapabilityStore'>;
  readonly collectDesktopCodexCapabilityGarbage: () => Promise<void>;
  readonly resetDesktopCodexCapabilityStoreForTests: () => void;

  // codex-discovery
  readonly discoverSelectedCodexCapabilityRootSkills: (
    roots: CodexHostParam<'codexSelectedCapabilityRoot', never>[],
  ) => Promise<CodexHostExtension<'slashCommandData', unknown>[]>;
  readonly discoverCodexWorktreeEnvironment: (
    options: CodexDiscoveryOptionsContract,
  ) => Promise<CodexDiscoveryResultContract>;

  // codex-runner
  readonly createCodexDelegationRunner: (
    options: CodexHostParam<'createCodexDelegationRunnerOptions', never>,
  ) => CodexHostExtension<'localDelegationRunner'>;
  readonly buildCodexDelegationThreadParams: (
    options: CodexHostParam<'buildCodexDelegationThreadParamsOptions', never>,
  ) => CodexHostExtension<'threadStartParams'>;

  // app-server-client parsers
  readonly parseGetAccountResponsePayload: (
    payload: unknown,
  ) => CodexHostExtension<'getAccountResponse'>;
  readonly parseGetAccountRateLimitsPayload: (
    payload: unknown,
  ) => CodexHostExtension<'getAccountRateLimitsResponse'>;
  readonly parseSkillsListPayload: (
    payload: unknown,
  ) => CodexHostExtension<'slashCommandData', unknown>[] | null;
  readonly codexThreadProviderRouteIdentity: (
    config: CodexConfigContract | undefined,
  ) => string;

  // approval-policy
  readonly codexApprovalPolicyFor: (
    mode: ApprovalMode,
  ) => CodexHostExtension<'codexAskForApproval'>;
  readonly codexSandboxPolicyFor: (
    mode: ApprovalMode,
    cwd: string,
  ) => CodexHostExtension<'codexSandboxPolicy'>;
  readonly codexSandboxModeFor: (
    mode: ApprovalMode,
  ) => CodexHostExtension<'codexSandboxMode'>;
  readonly codexSandboxDeniedReadPathsFor: (
    platform?: CodexPlatformOperatingSystem,
  ) => string[];
  readonly codexCanopyPermissionProfiles: (
    platform?: CodexPlatformOperatingSystem,
  ) => Record<string, unknown> | null;
  readonly codexDefaultPermissionsFor: (
    mode: ApprovalMode,
    platform?: CodexPlatformOperatingSystem,
  ) => string | null;
  readonly codexThreadSandboxFields: (
    mode: ApprovalMode,
    platform?: CodexPlatformOperatingSystem,
  ) => Record<string, unknown>;
  readonly codexThreadSandboxKind: (
    mode: ApprovalMode,
    platform?: CodexPlatformOperatingSystem,
  ) => CodexThreadSandboxKind;
  readonly codexNeedsSandboxReopen: (
    threadKind: CodexThreadSandboxKind | null,
    mode: ApprovalMode,
    platform?: CodexPlatformOperatingSystem,
  ) => boolean;
  readonly codexTurnSandbox: (
    mode: ApprovalMode,
    cwd: string,
    threadKind: CodexThreadSandboxKind,
    platform?: CodexPlatformOperatingSystem,
  ) => { threadKind: CodexThreadSandboxKind; fields: Record<string, unknown> };

  // canopy-dynamic-tools & dynamic-tool-spec
  readonly buildCanopyDynamicToolSpecs: (
    options: CodexBuildDynamicToolSpecsOptionsContract,
  ) => CodexHostExtension<'codexDynamicToolSpec', unknown>[];
  readonly defineCodexFunctionToolSpec: (
    spec: CodexHostParam<'codexFunctionToolSpecInput', never>,
  ) => CodexHostExtension<'codexFunctionToolSpec'>;

  // capability-transition
  readonly materializeCodexCapabilityTransition: (
    input: CodexCapabilityTransitionInputContract,
  ) => Promise<CodexCapabilityTransitionContract>;

  // command-output-clamp
  readonly getCodexCommandOutputTruncationNotice: () => string;
  readonly clampCodexCommandOutput: (output: string) => string;

  // delivery-history
  readonly readCodexDeliveryHistory: (query: {
    threadId: string;
    turnId?: string;
    attemptId: string;
    previousRun: boolean;
    codexHome?: string;
  }) => Promise<DeliveryHistoryVerdict>;

  // fork-thread
  readonly forkCodexThreadByIdViaOneShot: (
    opts: CodexForkOptionsContract,
  ) => Promise<string>;
  readonly waitForPendingCodexFork: (
    target: { projectId: string; worktreeId: string; chatId: string },
    signal: AbortSignal,
  ) => Promise<string | undefined>;

  // gateway-model-catalog
  readonly buildGatewayCompatibleCodexCatalog: (
    bundledCatalog: unknown,
    gatewayEntries?: CodexHostParam<'gatewayModelEntries', never>,
  ) => Record<string, unknown> | null;
  readonly ensureGatewayCompatibleCodexCatalog: () => Promise<
    string | undefined
  >;
  readonly cleanupGatewayCompatibleCodexCatalog: () => Promise<void>;

  // mcp-launcher-command
  readonly resolveDesktopCodexMcpLauncher: () => CodexMcpLauncherCommandContract;

  // reconstruction-seed-store
  readonly publishCodexReconstructionSeed: (
    seedItems: readonly CodexJsonValue[],
  ) => Promise<string | undefined>;
  readonly readCodexReconstructionSeed: (
    seedId: string,
  ) => Promise<CodexJsonValue[]>;

  // resolve-codex-home
  readonly resolveCodexHomeWithoutSpawn: (
    env?: Readonly<Record<string, string | undefined>>,
  ) => Promise<string>;

  // speed-policy
  readonly classifyCodexSpeedRouteProfile: (
    evidence: CodexSpeedRouteEvidenceContract,
  ) => CodexSpeedRouteProfileContract;
  readonly buildCodexSpeedRouteFacts: (
    evidence: CodexSpeedRouteEvidenceContract,
  ) => CodexSpeedRouteFactsContract;
  readonly admitCodexSpeed: (
    speed: CodexSpeed,
    evidence: CodexSpeedRouteEvidenceContract,
  ) => Promise<CodexSpeedAdmissionContract>;
  readonly codexLifecycleServiceTier: (
    config: Pick<AgentModelConfig, 'speed' | 'fastMode'> | null | undefined,
  ) => string | null;
  readonly assertCodexTurnSpeedAdmitted: (
    config: Pick<AgentModelConfig, 'speed' | 'fastMode'> | null | undefined,
    ultrafastAdmitted: boolean,
  ) => void;
  readonly resolveAutoRoutingCodexSpeed: (input: {
    requestModelConfig?: AgentModelConfig | null;
    requestCodexFastModeEnabled?: boolean | null;
    tab?: {
      providerType?: AgentProviderType | null;
      modelConfig?: AgentModelConfig | null;
      codexFastModeEnabled?: boolean | null;
      retainedCodexSpeed?: CodexSpeed | null;
    } | null;
    defaults?: Partial<Record<AgentProviderType, AgentModelConfig>> | null;
  }) => CodexSpeed;
  readonly assertAutoRoutingCodexSpeed: (speed: CodexSpeed) => void;
  readonly codexSpeedGatewayForOrigin: (
    origin: string | null | undefined,
  ) => 'ai-credits' | 'org-gateway';
  readonly reportCodexSpeedTurnFailure: (
    admission: CodexSpeedAdmissionContract | undefined,
    runtimeModel: string | null | undefined,
    failure: CodexSpeedTurnFailureContract,
  ) => boolean;

  // speed-route-context
  readonly predictCodexSpeedRouteFacts: (
    inputs: CodexSpeedRouteInputsContract,
  ) => Promise<CodexSpeedRouteFactsContract>;
  readonly readCodexSpeedRouteFacts: (
    request: CodexHostParam<'readCodexSpeedRouteRequest', never>,
    decide?: (
      facts: CodexSpeedRouteObservation,
    ) => Promise<CodexSpeedRouteDecision>,
  ) => Promise<CodexSpeedRouteFactsContract>;

  // transcript-seed
  readonly persistedMessagesToCodexSeedItems: (
    messages: readonly PersistedChatMessage[],
  ) => CodexJsonValue[];
  readonly loadPersistedCodexFallbackSeedItems: (options: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    excludeMessageId?: string;
  }) => Promise<CodexJsonValue[]>;
  readonly loadCodexForkContinuation: (options: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    excludeMessageId?: string;
  }) => Promise<
    { threadId: string } | { seedItems: CodexJsonValue[] } | undefined
  >;
}

export class CodexProviderRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CodexProviderRuntimePort.');
    this.name = 'CodexProviderRuntimeNotConfiguredError';
  }
}

export class CodexProviderRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super(
      'Another agent host already configured its CodexProviderRuntimePort.',
    );
    this.name = 'CodexProviderRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCodexProviderRuntimeTestResolver:
    | (() => CodexProviderRuntimePort)
    | undefined;
}

interface DeferredSubscription {
  subscribe: (runtime: CodexProviderRuntimePort) => () => void;
  unsubscribe?: () => void;
  active: boolean;
}

let configuredRuntime: CodexProviderRuntimePort | undefined;
let configuredByTestResolver = false;
let testRuntimeResolver: (() => CodexProviderRuntimePort) | undefined;
let testRuntimeResolverDisabled = false;
const deferredSubscriptions = new Set<DeferredSubscription>();

function activeTestRuntimeResolver():
  | (() => CodexProviderRuntimePort)
  | undefined {
  if (testRuntimeResolverDisabled) return undefined;
  return (
    testRuntimeResolver ?? globalThis.__canopyCodexProviderRuntimeTestResolver
  );
}

function attachDeferredSubscriptions(runtime: CodexProviderRuntimePort): void {
  for (const sub of Array.from(deferredSubscriptions)) {
    if (!sub.active) continue;
    sub.unsubscribe?.();
    sub.unsubscribe = sub.subscribe(runtime);
  }
}

function deferRuntimeSubscription(
  subscribe: (runtime: CodexProviderRuntimePort) => () => void,
): () => void {
  if (configuredRuntime) {
    return subscribe(configuredRuntime);
  }
  const entry: DeferredSubscription = { subscribe, active: true };
  deferredSubscriptions.add(entry);
  return (): void => {
    entry.active = false;
    entry.unsubscribe?.();
    entry.unsubscribe = undefined;
    deferredSubscriptions.delete(entry);
  };
}

export function configureCodexProviderRuntime(
  runtime: CodexProviderRuntimePort,
): void {
  if (
    configuredRuntime &&
    configuredRuntime !== runtime &&
    !configuredByTestResolver
  ) {
    throw new CodexProviderRuntimeAlreadyConfiguredError();
  }
  const changed = configuredRuntime !== runtime;
  configuredRuntime = runtime;
  configuredByTestResolver = false;
  if (changed) {
    attachDeferredSubscriptions(runtime);
  }
}

export function hasCodexProviderRuntime(): boolean {
  return configuredRuntime !== undefined;
}

export function codexProviderRuntime(): CodexProviderRuntimePort {
  if (configuredRuntime) return configuredRuntime;
  const resolver = activeTestRuntimeResolver();
  if (resolver) {
    const resolved = resolver();
    configuredRuntime = resolved;
    configuredByTestResolver = true;
    attachDeferredSubscriptions(resolved);
    return resolved;
  }
  throw new CodexProviderRuntimeNotConfiguredError();
}

export function setCodexProviderRuntimeTestResolver(
  resolver: (() => CodexProviderRuntimePort) | undefined,
): void {
  testRuntimeResolver = resolver;
  testRuntimeResolverDisabled = false;
  globalThis.__canopyCodexProviderRuntimeTestResolver = resolver;
}

export function resetCodexProviderRuntimeForTests(): void {
  for (const sub of Array.from(deferredSubscriptions)) {
    sub.unsubscribe?.();
    sub.unsubscribe = undefined;
  }
  deferredSubscriptions.clear();
  configuredRuntime = undefined;
  configuredByTestResolver = false;
  testRuntimeResolver = undefined;
  testRuntimeResolverDisabled = true;
}

// ---------------------------------------------------------------------------
// Proxy functions forwarding through the configured CodexProviderRuntimePort.
// ---------------------------------------------------------------------------

export const onCodexWorkerRuntimeReplaced: CodexProviderRuntimePort['onCodexWorkerRuntimeReplaced'] =
  (listener) =>
    deferRuntimeSubscription((runtime) =>
      runtime.onCodexWorkerRuntimeReplaced(listener),
    );
export const acquireCodexWorkerRuntime: CodexProviderRuntimePort['acquireCodexWorkerRuntime'] =
  () => codexProviderRuntime().acquireCodexWorkerRuntime();
export const shutdownCodexWorkerRuntime: CodexProviderRuntimePort['shutdownCodexWorkerRuntime'] =
  () => codexProviderRuntime().shutdownCodexWorkerRuntime();
export const resetCodexWorkerRuntimeForTests: CodexProviderRuntimePort['resetCodexWorkerRuntimeForTests'] =
  () => codexProviderRuntime().resetCodexWorkerRuntimeForTests();
export const codexRuntimeForWorkerRun: CodexProviderRuntimePort['codexRuntimeForWorkerRun'] =
  (entry) => codexProviderRuntime().codexRuntimeForWorkerRun(entry);
export const getCodexWorkerRuntime: CodexProviderRuntimePort['getCodexWorkerRuntime'] =
  () => codexProviderRuntime().getCodexWorkerRuntime();

export const getCodexGatewayProxyService: CodexProviderRuntimePort['getCodexGatewayProxyService'] =
  () => codexProviderRuntime().getCodexGatewayProxyService();

export const getDesktopCodexCapabilityStore: CodexProviderRuntimePort['getDesktopCodexCapabilityStore'] =
  () => codexProviderRuntime().getDesktopCodexCapabilityStore();
export const collectDesktopCodexCapabilityGarbage: CodexProviderRuntimePort['collectDesktopCodexCapabilityGarbage'] =
  () => codexProviderRuntime().collectDesktopCodexCapabilityGarbage();
export const resetDesktopCodexCapabilityStoreForTests: CodexProviderRuntimePort['resetDesktopCodexCapabilityStoreForTests'] =
  () => codexProviderRuntime().resetDesktopCodexCapabilityStoreForTests();

export const discoverSelectedCodexCapabilityRootSkills: CodexProviderRuntimePort['discoverSelectedCodexCapabilityRootSkills'] =
  (roots) =>
    codexProviderRuntime().discoverSelectedCodexCapabilityRootSkills(roots);
export const discoverCodexWorktreeEnvironment: CodexProviderRuntimePort['discoverCodexWorktreeEnvironment'] =
  (options) => codexProviderRuntime().discoverCodexWorktreeEnvironment(options);

export const createCodexDelegationRunner: CodexProviderRuntimePort['createCodexDelegationRunner'] =
  (options) => codexProviderRuntime().createCodexDelegationRunner(options);
export const buildCodexDelegationThreadParams: CodexProviderRuntimePort['buildCodexDelegationThreadParams'] =
  (options) => codexProviderRuntime().buildCodexDelegationThreadParams(options);

export const parseGetAccountResponsePayload: CodexProviderRuntimePort['parseGetAccountResponsePayload'] =
  (payload) => codexProviderRuntime().parseGetAccountResponsePayload(payload);
export const parseGetAccountRateLimitsPayload: CodexProviderRuntimePort['parseGetAccountRateLimitsPayload'] =
  (payload) => codexProviderRuntime().parseGetAccountRateLimitsPayload(payload);
export const parseSkillsListPayload: CodexProviderRuntimePort['parseSkillsListPayload'] =
  (payload) => codexProviderRuntime().parseSkillsListPayload(payload);
export const codexThreadProviderRouteIdentity: CodexProviderRuntimePort['codexThreadProviderRouteIdentity'] =
  (config) => codexProviderRuntime().codexThreadProviderRouteIdentity(config);

export const codexApprovalPolicyFor: CodexProviderRuntimePort['codexApprovalPolicyFor'] =
  (mode) => codexProviderRuntime().codexApprovalPolicyFor(mode);
export const codexSandboxPolicyFor: CodexProviderRuntimePort['codexSandboxPolicyFor'] =
  (mode, cwd) => codexProviderRuntime().codexSandboxPolicyFor(mode, cwd);
export const codexSandboxModeFor: CodexProviderRuntimePort['codexSandboxModeFor'] =
  (mode) => codexProviderRuntime().codexSandboxModeFor(mode);
export const codexSandboxDeniedReadPathsFor: CodexProviderRuntimePort['codexSandboxDeniedReadPathsFor'] =
  (platform) => codexProviderRuntime().codexSandboxDeniedReadPathsFor(platform);
export const codexCanopyPermissionProfiles: CodexProviderRuntimePort['codexCanopyPermissionProfiles'] =
  (platform) => codexProviderRuntime().codexCanopyPermissionProfiles(platform);
export const codexDefaultPermissionsFor: CodexProviderRuntimePort['codexDefaultPermissionsFor'] =
  (mode, platform) =>
    codexProviderRuntime().codexDefaultPermissionsFor(mode, platform);
export const codexThreadSandboxFields: CodexProviderRuntimePort['codexThreadSandboxFields'] =
  (mode, platform) =>
    codexProviderRuntime().codexThreadSandboxFields(mode, platform);
export const codexThreadSandboxKind: CodexProviderRuntimePort['codexThreadSandboxKind'] =
  (mode, platform) =>
    codexProviderRuntime().codexThreadSandboxKind(mode, platform);
export const codexNeedsSandboxReopen: CodexProviderRuntimePort['codexNeedsSandboxReopen'] =
  (currentKind, nextMode, platform) =>
    codexProviderRuntime().codexNeedsSandboxReopen(
      currentKind,
      nextMode,
      platform,
    );
export const codexTurnSandbox: CodexProviderRuntimePort['codexTurnSandbox'] = (
  mode,
  cwd,
  threadKind,
  platform,
) => codexProviderRuntime().codexTurnSandbox(mode, cwd, threadKind, platform);

export const buildCanopyDynamicToolSpecs: CodexProviderRuntimePort['buildCanopyDynamicToolSpecs'] =
  (options) => codexProviderRuntime().buildCanopyDynamicToolSpecs(options);
export const defineCodexFunctionToolSpec: CodexProviderRuntimePort['defineCodexFunctionToolSpec'] =
  (spec) => codexProviderRuntime().defineCodexFunctionToolSpec(spec);

export const materializeCodexCapabilityTransition: CodexProviderRuntimePort['materializeCodexCapabilityTransition'] =
  (input) => codexProviderRuntime().materializeCodexCapabilityTransition(input);

export const getCodexCommandOutputTruncationNotice: CodexProviderRuntimePort['getCodexCommandOutputTruncationNotice'] =
  () => codexProviderRuntime().getCodexCommandOutputTruncationNotice();
export const clampCodexCommandOutput: CodexProviderRuntimePort['clampCodexCommandOutput'] =
  (output) => codexProviderRuntime().clampCodexCommandOutput(output);

export const readCodexDeliveryHistory: CodexProviderRuntimePort['readCodexDeliveryHistory'] =
  (query) => codexProviderRuntime().readCodexDeliveryHistory(query);

export const forkCodexThreadByIdViaOneShot: CodexProviderRuntimePort['forkCodexThreadByIdViaOneShot'] =
  (opts) => codexProviderRuntime().forkCodexThreadByIdViaOneShot(opts);
export const waitForPendingCodexFork: CodexProviderRuntimePort['waitForPendingCodexFork'] =
  (target, signal) =>
    codexProviderRuntime().waitForPendingCodexFork(target, signal);

export const buildGatewayCompatibleCodexCatalog: CodexProviderRuntimePort['buildGatewayCompatibleCodexCatalog'] =
  (bundledCatalog, gatewayEntries) =>
    codexProviderRuntime().buildGatewayCompatibleCodexCatalog(
      bundledCatalog,
      gatewayEntries,
    );
export const ensureGatewayCompatibleCodexCatalog: CodexProviderRuntimePort['ensureGatewayCompatibleCodexCatalog'] =
  () => codexProviderRuntime().ensureGatewayCompatibleCodexCatalog();
export const cleanupGatewayCompatibleCodexCatalog: CodexProviderRuntimePort['cleanupGatewayCompatibleCodexCatalog'] =
  () => codexProviderRuntime().cleanupGatewayCompatibleCodexCatalog();

export const resolveDesktopCodexMcpLauncher: CodexProviderRuntimePort['resolveDesktopCodexMcpLauncher'] =
  () => codexProviderRuntime().resolveDesktopCodexMcpLauncher();

export const publishCodexReconstructionSeed: CodexProviderRuntimePort['publishCodexReconstructionSeed'] =
  (seedItems) =>
    codexProviderRuntime().publishCodexReconstructionSeed(seedItems);
export const readCodexReconstructionSeed: CodexProviderRuntimePort['readCodexReconstructionSeed'] =
  (seedId) => codexProviderRuntime().readCodexReconstructionSeed(seedId);

export const resolveCodexHomeWithoutSpawn: CodexProviderRuntimePort['resolveCodexHomeWithoutSpawn'] =
  (env) => codexProviderRuntime().resolveCodexHomeWithoutSpawn(env);

export const classifyCodexSpeedRouteProfile: CodexProviderRuntimePort['classifyCodexSpeedRouteProfile'] =
  (evidence) => codexProviderRuntime().classifyCodexSpeedRouteProfile(evidence);
export const buildCodexSpeedRouteFacts: CodexProviderRuntimePort['buildCodexSpeedRouteFacts'] =
  (evidence) => codexProviderRuntime().buildCodexSpeedRouteFacts(evidence);
export const admitCodexSpeed: CodexProviderRuntimePort['admitCodexSpeed'] = (
  speed,
  evidence,
) => codexProviderRuntime().admitCodexSpeed(speed, evidence);
export const codexLifecycleServiceTier: CodexProviderRuntimePort['codexLifecycleServiceTier'] =
  (modelConfig) =>
    codexProviderRuntime().codexLifecycleServiceTier(modelConfig);
export const assertCodexTurnSpeedAdmitted: CodexProviderRuntimePort['assertCodexTurnSpeedAdmitted'] =
  (speed, admission) =>
    codexProviderRuntime().assertCodexTurnSpeedAdmitted(speed, admission);
export const resolveAutoRoutingCodexSpeed: CodexProviderRuntimePort['resolveAutoRoutingCodexSpeed'] =
  (input) => codexProviderRuntime().resolveAutoRoutingCodexSpeed(input);
export const assertAutoRoutingCodexSpeed: CodexProviderRuntimePort['assertAutoRoutingCodexSpeed'] =
  (speed) => codexProviderRuntime().assertAutoRoutingCodexSpeed(speed);
export const codexSpeedGatewayForOrigin: CodexProviderRuntimePort['codexSpeedGatewayForOrigin'] =
  (origin) => codexProviderRuntime().codexSpeedGatewayForOrigin(origin);
export const reportCodexSpeedTurnFailure: CodexProviderRuntimePort['reportCodexSpeedTurnFailure'] =
  (admission, runtimeModel, failure) =>
    codexProviderRuntime().reportCodexSpeedTurnFailure(
      admission,
      runtimeModel,
      failure,
    );

export const predictCodexSpeedRouteFacts: CodexProviderRuntimePort['predictCodexSpeedRouteFacts'] =
  (inputs) => codexProviderRuntime().predictCodexSpeedRouteFacts(inputs);
export const readCodexSpeedRouteFacts: CodexProviderRuntimePort['readCodexSpeedRouteFacts'] =
  (request, decide) =>
    codexProviderRuntime().readCodexSpeedRouteFacts(request, decide);

export const persistedMessagesToCodexSeedItems: CodexProviderRuntimePort['persistedMessagesToCodexSeedItems'] =
  (messages) =>
    codexProviderRuntime().persistedMessagesToCodexSeedItems(messages);
export const loadPersistedCodexFallbackSeedItems: CodexProviderRuntimePort['loadPersistedCodexFallbackSeedItems'] =
  (options) =>
    codexProviderRuntime().loadPersistedCodexFallbackSeedItems(options);
export const loadCodexForkContinuation: CodexProviderRuntimePort['loadCodexForkContinuation'] =
  (options) => codexProviderRuntime().loadCodexForkContinuation(options);

export type { CodexDelegationPreparationContract };
