import type { CodexProviderRuntimePort } from '@canopy/core-runtime/node/agent/providers/codex';
import * as appServerClient from './app-server-client';
import * as approvalPolicy from './approval-policy';
import * as canopyDynamicTools from './canopy-dynamic-tools';
import * as capabilityStore from './capability-store';
import * as capabilityTransition from './capability-transition';
import * as codexDiscovery from './codex-discovery';
import * as codexGatewayProxyService from './codex-gateway-proxy-service';
import * as codexRunner from './codex-runner';
import * as codexWorkerRuntime from './codex-worker-runtime';
import * as commandOutputClamp from './command-output-clamp';
import * as deliveryHistory from './delivery-history';
import * as dynamicToolSpec from './dynamic-tool-spec';
import * as forkThread from './fork-thread';
import * as gatewayModelCatalog from './gateway-model-catalog';
import * as mcpLauncherCommand from './mcp-launcher-command';
import * as reconstructionSeedStore from './reconstruction-seed-store';
import * as resolveCodexHome from './resolve-codex-home';
import * as speedPolicy from './speed-policy';
import * as speedRouteContext from './speed-route-context';
import * as transcriptSeed from './transcript-seed';

export function createCodexProviderRuntime(
  publishSeed: CodexProviderRuntimePort['publishCodexReconstructionSeed'],
): CodexProviderRuntimePort {
  return {
    onCodexWorkerRuntimeReplaced:
      codexWorkerRuntime.onCodexWorkerRuntimeReplaced,
    acquireCodexWorkerRuntime: codexWorkerRuntime.acquireCodexWorkerRuntime,
    shutdownCodexWorkerRuntime: codexWorkerRuntime.shutdownCodexWorkerRuntime,
    resetCodexWorkerRuntimeForTests:
      codexWorkerRuntime.resetCodexWorkerRuntimeForTests,
    codexRuntimeForWorkerRun: codexWorkerRuntime.codexRuntimeForWorkerRun,
    getCodexWorkerRuntime: codexWorkerRuntime.getCodexWorkerRuntime,

    getCodexGatewayProxyService:
      codexGatewayProxyService.getCodexGatewayProxyService,

    getDesktopCodexCapabilityStore:
      capabilityStore.getDesktopCodexCapabilityStore,
    collectDesktopCodexCapabilityGarbage:
      capabilityStore.collectDesktopCodexCapabilityGarbage,
    resetDesktopCodexCapabilityStoreForTests:
      capabilityStore.resetDesktopCodexCapabilityStoreForTests,

    discoverSelectedCodexCapabilityRootSkills:
      codexDiscovery.discoverSelectedCodexCapabilityRootSkills,
    discoverCodexWorktreeEnvironment:
      codexDiscovery.discoverCodexWorktreeEnvironment,

    createCodexDelegationRunner: codexRunner.createCodexDelegationRunner,
    buildCodexDelegationThreadParams:
      codexRunner.buildCodexDelegationThreadParams,

    parseGetAccountResponsePayload:
      appServerClient.parseGetAccountResponsePayload,
    parseGetAccountRateLimitsPayload:
      appServerClient.parseGetAccountRateLimitsPayload,
    parseSkillsListPayload: appServerClient.parseSkillsListPayload,
    codexThreadProviderRouteIdentity:
      appServerClient.codexThreadProviderRouteIdentity,

    codexApprovalPolicyFor: approvalPolicy.codexApprovalPolicyFor,
    codexSandboxPolicyFor: approvalPolicy.codexSandboxPolicyFor,
    codexSandboxModeFor: approvalPolicy.codexSandboxModeFor,
    codexSandboxDeniedReadPathsFor:
      approvalPolicy.codexSandboxDeniedReadPathsFor,
    codexCanopyPermissionProfiles: approvalPolicy.codexCanopyPermissionProfiles,
    codexDefaultPermissionsFor: approvalPolicy.codexDefaultPermissionsFor,
    codexThreadSandboxFields: approvalPolicy.codexThreadSandboxFields,
    codexThreadSandboxKind: approvalPolicy.codexThreadSandboxKind,
    codexNeedsSandboxReopen: approvalPolicy.codexNeedsSandboxReopen,
    codexTurnSandbox: approvalPolicy.codexTurnSandbox,

    buildCanopyDynamicToolSpecs: canopyDynamicTools.buildCanopyDynamicToolSpecs,
    defineCodexFunctionToolSpec: dynamicToolSpec.defineCodexFunctionToolSpec,

    materializeCodexCapabilityTransition:
      capabilityTransition.materializeCodexCapabilityTransition,

    getCodexCommandOutputTruncationNotice: () =>
      commandOutputClamp.CODEX_COMMAND_OUTPUT_TRUNCATION_NOTICE,
    clampCodexCommandOutput: commandOutputClamp.clampCodexCommandOutput,

    readCodexDeliveryHistory: deliveryHistory.readCodexDeliveryHistory,

    trackPendingCodexFork: forkThread.trackPendingCodexFork,
    waitForPendingCodexFork: forkThread.waitForPendingCodexFork,

    buildGatewayCompatibleCodexCatalog:
      gatewayModelCatalog.buildGatewayCompatibleCodexCatalog,
    ensureGatewayCompatibleCodexCatalog:
      gatewayModelCatalog.ensureGatewayCompatibleCodexCatalog,
    cleanupGatewayCompatibleCodexCatalog:
      gatewayModelCatalog.cleanupGatewayCompatibleCodexCatalog,

    resolveDesktopCodexMcpLauncher:
      mcpLauncherCommand.resolveDesktopCodexMcpLauncher,

    publishCodexReconstructionSeed: publishSeed,
    readCodexReconstructionSeed:
      reconstructionSeedStore.readCodexReconstructionSeed,

    resolveCodexHomeWithoutSpawn: resolveCodexHome.resolveCodexHomeWithoutSpawn,

    classifyCodexSpeedRouteProfile: speedPolicy.classifyCodexSpeedRouteProfile,
    buildCodexSpeedRouteFacts: speedPolicy.buildCodexSpeedRouteFacts,
    admitCodexSpeed: speedPolicy.admitCodexSpeed,
    codexLifecycleServiceTier: speedPolicy.codexLifecycleServiceTier,
    assertCodexTurnSpeedAdmitted: speedPolicy.assertCodexTurnSpeedAdmitted,
    resolveAutoRoutingCodexSpeed: speedPolicy.resolveAutoRoutingCodexSpeed,
    assertAutoRoutingCodexSpeed: speedPolicy.assertAutoRoutingCodexSpeed,
    codexSpeedGatewayForOrigin: speedPolicy.codexSpeedGatewayForOrigin,
    reportCodexSpeedTurnFailure: speedPolicy.reportCodexSpeedTurnFailure,

    predictCodexSpeedRouteFacts: speedRouteContext.predictCodexSpeedRouteFacts,
    readCodexSpeedRouteFacts: speedRouteContext.readCodexSpeedRouteFacts,

    persistedMessagesToCodexSeedItems:
      transcriptSeed.persistedMessagesToCodexSeedItems,
    loadPersistedCodexFallbackSeedItems:
      transcriptSeed.loadPersistedCodexFallbackSeedItems,
    loadCodexForkContinuation: transcriptSeed.loadCodexForkContinuation,
  };
}
