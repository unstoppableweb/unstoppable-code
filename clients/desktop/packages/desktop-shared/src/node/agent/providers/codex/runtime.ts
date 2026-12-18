/*
 * In-process Codex provider runtime assembler (CAN-9909, Lane 3 PR 5).
 *
 * Only the composing host (`desktop-runtime.ts` on Electron main, or the core
 * daemon's agent host) imports this module and installs its returned
 * `CodexProviderRuntimePort` into `@canopy/core-runtime/node/agent/providers/codex`.
 */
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

/** Seeds are core-daemon's to write (CAN-9909 P4a); the host routes them. */
export function createCodexProviderRuntime(
  publishSeed: CodexProviderRuntimePort['publishCodexReconstructionSeed'],
): CodexProviderRuntimePort {
  return {
    // codex-worker-runtime
    onCodexWorkerRuntimeReplaced:
      codexWorkerRuntime.onCodexWorkerRuntimeReplaced,
    acquireCodexWorkerRuntime: codexWorkerRuntime.acquireCodexWorkerRuntime,
    shutdownCodexWorkerRuntime: codexWorkerRuntime.shutdownCodexWorkerRuntime,
    resetCodexWorkerRuntimeForTests:
      codexWorkerRuntime.resetCodexWorkerRuntimeForTests,
    codexRuntimeForWorkerRun: codexWorkerRuntime.codexRuntimeForWorkerRun,
    getCodexWorkerRuntime: codexWorkerRuntime.getCodexWorkerRuntime,

    // codex-gateway-proxy-service
    getCodexGatewayProxyService:
      codexGatewayProxyService.getCodexGatewayProxyService,

    // capability-store
    getDesktopCodexCapabilityStore:
      capabilityStore.getDesktopCodexCapabilityStore,
    collectDesktopCodexCapabilityGarbage:
      capabilityStore.collectDesktopCodexCapabilityGarbage,
    resetDesktopCodexCapabilityStoreForTests:
      capabilityStore.resetDesktopCodexCapabilityStoreForTests,

    // codex-discovery
    discoverSelectedCodexCapabilityRootSkills:
      codexDiscovery.discoverSelectedCodexCapabilityRootSkills,
    discoverCodexWorktreeEnvironment:
      codexDiscovery.discoverCodexWorktreeEnvironment,

    // codex-runner
    createCodexDelegationRunner: codexRunner.createCodexDelegationRunner,
    buildCodexDelegationThreadParams:
      codexRunner.buildCodexDelegationThreadParams,

    // app-server-client parsers
    parseGetAccountResponsePayload:
      appServerClient.parseGetAccountResponsePayload,
    parseGetAccountRateLimitsPayload:
      appServerClient.parseGetAccountRateLimitsPayload,
    parseSkillsListPayload: appServerClient.parseSkillsListPayload,
    codexThreadProviderRouteIdentity:
      appServerClient.codexThreadProviderRouteIdentity,

    // approval-policy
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

    // canopy-dynamic-tools & dynamic-tool-spec
    buildCanopyDynamicToolSpecs: canopyDynamicTools.buildCanopyDynamicToolSpecs,
    defineCodexFunctionToolSpec: dynamicToolSpec.defineCodexFunctionToolSpec,

    // capability-transition
    materializeCodexCapabilityTransition:
      capabilityTransition.materializeCodexCapabilityTransition,

    // command-output-clamp
    getCodexCommandOutputTruncationNotice: () =>
      commandOutputClamp.CODEX_COMMAND_OUTPUT_TRUNCATION_NOTICE,
    clampCodexCommandOutput: commandOutputClamp.clampCodexCommandOutput,

    // delivery-history
    readCodexDeliveryHistory: deliveryHistory.readCodexDeliveryHistory,

    // fork-thread
    forkCodexThreadByIdViaOneShot: forkThread.forkCodexThreadByIdViaOneShot,
    waitForPendingCodexFork: forkThread.waitForPendingCodexFork,

    // gateway-model-catalog
    buildGatewayCompatibleCodexCatalog:
      gatewayModelCatalog.buildGatewayCompatibleCodexCatalog,
    ensureGatewayCompatibleCodexCatalog:
      gatewayModelCatalog.ensureGatewayCompatibleCodexCatalog,
    cleanupGatewayCompatibleCodexCatalog:
      gatewayModelCatalog.cleanupGatewayCompatibleCodexCatalog,

    // mcp-launcher-command
    resolveDesktopCodexMcpLauncher:
      mcpLauncherCommand.resolveDesktopCodexMcpLauncher,

    // reconstruction-seed-store
    publishCodexReconstructionSeed: publishSeed,
    readCodexReconstructionSeed:
      reconstructionSeedStore.readCodexReconstructionSeed,

    // resolve-codex-home
    resolveCodexHomeWithoutSpawn: resolveCodexHome.resolveCodexHomeWithoutSpawn,

    // speed-policy
    classifyCodexSpeedRouteProfile: speedPolicy.classifyCodexSpeedRouteProfile,
    buildCodexSpeedRouteFacts: speedPolicy.buildCodexSpeedRouteFacts,
    admitCodexSpeed: speedPolicy.admitCodexSpeed,
    codexLifecycleServiceTier: speedPolicy.codexLifecycleServiceTier,
    assertCodexTurnSpeedAdmitted: speedPolicy.assertCodexTurnSpeedAdmitted,
    resolveAutoRoutingCodexSpeed: speedPolicy.resolveAutoRoutingCodexSpeed,
    assertAutoRoutingCodexSpeed: speedPolicy.assertAutoRoutingCodexSpeed,
    codexSpeedGatewayForOrigin: speedPolicy.codexSpeedGatewayForOrigin,
    reportCodexSpeedTurnFailure: speedPolicy.reportCodexSpeedTurnFailure,

    // speed-route-context
    predictCodexSpeedRouteFacts: speedRouteContext.predictCodexSpeedRouteFacts,
    readCodexSpeedRouteFacts: speedRouteContext.readCodexSpeedRouteFacts,

    // transcript-seed
    persistedMessagesToCodexSeedItems:
      transcriptSeed.persistedMessagesToCodexSeedItems,
    loadPersistedCodexFallbackSeedItems:
      transcriptSeed.loadPersistedCodexFallbackSeedItems,
    loadCodexForkContinuation: transcriptSeed.loadCodexForkContinuation,
  };
}
