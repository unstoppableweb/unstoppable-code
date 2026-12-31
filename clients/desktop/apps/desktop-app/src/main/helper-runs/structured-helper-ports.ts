import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import type {
  HelperAudit,
  HelperPolicyPreflight,
  HelperRouteHost,
  HelperRouteLease,
  HelperRouteRequest,
  StructuredHelperRunner,
} from '@canopy/core-runtime/node/agent/helpers';
import type * as ObservedTasksModule from '../lib/helper-observed-task';
import type { ResolveHelperInvocationOptions } from '../ollama/helper-invocation';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { runInHelperWorker } from '@canopy/desktop-shared/node/lib/helper-worker-context';

type ObservedTasks = typeof ObservedTasksModule;

export interface DesktopStructuredHelperPorts {
  routes: HelperRouteHost;
  policy: HelperPolicyPreflight;
  audit: HelperAudit;
  runner: StructuredHelperRunner;
}

export function helperRouteInvocationOptions(
  request: HelperRouteRequest,
  signal: AbortSignal,
): ResolveHelperInvocationOptions {
  const { routing } = request;
  return {
    ...(routing.allowNoNativeAuthFallback !== undefined
      ? { allowNoNativeAuthFallback: routing.allowNoNativeAuthFallback }
      : {}),
    ...(routing.onDeviceOnly || routing.preserveModelSelection
      ? { preserveModelSelection: true }
      : {}),
    ...(routing.personalGatewaySwap !== undefined
      ? { personalGatewaySwap: routing.personalGatewaySwap }
      : {}),
    ...(request.workspaceId !== undefined
      ? { workspaceId: request.workspaceId }
      : {}),
    ...(request.workOwner !== undefined
      ? { workOwner: request.workOwner }
      : {}),
    ...(request.accountProxyParentSessionId !== undefined
      ? { accountProxyParentSessionId: request.accountProxyParentSessionId }
      : {}),
    signal,
  };
}

export function createDesktopStructuredHelperPorts(): DesktopStructuredHelperPorts {
  const routes: HelperRouteHost = {
    async resolve(request, signal): Promise<HelperRouteLease> {
      const { resolveHelperInvocation } =
        await import('../ollama/helper-invocation');
      const invocation = await resolveHelperInvocation(
        request.model,
        undefined,
        helperRouteInvocationOptions(request, signal),
      );
      return {
        harness: invocation.harness,
        providerType: invocation.providerType,
        source: invocation.source,
        aiCreditsRouted: invocation.aiCreditsRouted,
        ...(invocation.sdkModel !== undefined
          ? { sdkModel: invocation.sdkModel }
          : {}),
        ...(invocation.resolvedModel !== undefined
          ? { resolvedModel: invocation.resolvedModel }
          : {}),
        ...(invocation.envOverride
          ? { envOverride: invocation.envOverride }
          : {}),
        ...(invocation.codexConfig
          ? { codexConfig: invocation.codexConfig }
          : {}),
        ...(invocation.modelGatewayRouted ? { modelGatewayRouted: true } : {}),
        ...(invocation.accountProxyRouted ? { accountProxyRouted: true } : {}),
        ...(invocation.waitForQuotaRecovery
          ? { waitForQuotaRecovery: invocation.waitForQuotaRecovery }
          : {}),
        release: invocation.dispose,
      };
    },
  };

  const policy: HelperPolicyPreflight = {
    async isBlocked(request): Promise<boolean> {
      const { assertBotOrganizationKnown } =
        await import('../agents/bot-owner-admission');
      await assertBotOrganizationKnown(request.workspaceId, request.workOwner);
      const { isLocalMemoryModelBlockedByPolicy } =
        await import('../memory/local/model-policy');
      return request.workOwner !== undefined
        ? isLocalMemoryModelBlockedByPolicy(
            request.model,
            request.workspaceId,
            { workOwner: request.workOwner },
          )
        : isLocalMemoryModelBlockedByPolicy(request.model, request.workspaceId);
    },
  };

  let observedTasks: ObservedTasks | undefined;
  const observedTasksLoad = import('../lib/helper-observed-task').then(
    (module) => {
      observedTasks = module;
      return module;
    },
  );
  observedTasksLoad.catch(() => undefined);
  const audit: HelperAudit = {
    routed(taskKey, route): void {
      const mark = (module: ObservedTasks): void => {
        module.markObservedHelperTaskAiCreditsRouted(
          taskKey,
          route.aiCreditsRouted,
          route.accountProxyRouted,
        );
      };
      if (observedTasks) {
        mark(observedTasks);
        return;
      }
      observedTasksLoad.then(mark).catch((error: unknown) => {
        logMainProcessWarn('[helper-runs] Could not record helper routing', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      });
    },
  };

  const runner: StructuredHelperRunner = {
    run: ({ helperRunId, request, route, abortController }) =>
      runInHelperWorker({ helperRunId, kind: request.kind }, async () => {
        const {
          codexStructuredHelperRunner,
          runStructuredHelper,
          structuredHelperReportOnlyPermission,
        } = await import('../integration/structured-helper-dispatch');
        const model = route.sdkModel ?? request.model;
        const { thinkingLevel } = request;
        if (route.harness === 'codex')
          return codexStructuredHelperRunner.run({
            repoPath: request.cwd,
            model,
            systemPrompt: request.systemPrompt,
            userMessage: request.userMessage,
            combinedPrompt: request.userMessage,
            permissionMode: 'report-only',
            schema: request.schema,
            thinkingLevel,
            modelConfig: request.modelConfig,
            workspaceId: request.workspaceId,
            localMemoryEnabled: request.localMemoryEnabled,
            isResult: request.isResult,
            codexConfigOverride: route.codexConfig as CodexConfig | undefined,
            waitForQuotaRecovery: route.waitForQuotaRecovery,
            abortController,
          });
        return runStructuredHelper({
          kind: request.runnerKind,
          label: request.label,
          repoPath: request.cwd,
          model,
          provider: route.providerType === 'ollama' ? 'ollama' : 'claude',
          executionHarness: route.harness,
          maxTurns: request.maxTurns,
          systemPrompt: request.systemPrompt,
          userMessage: request.userMessage,
          schema: request.schema,
          ...(request.resultValidationSchema
            ? { resultValidationSchema: request.resultValidationSchema }
            : {}),
          ...(request.onResultRejected
            ? { onResultRejected: request.onResultRejected }
            : {}),
          thinkingLevel,
          workspaceId: request.workspaceId,
          localMemoryEnabled: request.localMemoryEnabled,
          isResult: request.isResult,
          claudeEnvOverride: route.envOverride,
          waitForQuotaRecovery: route.waitForQuotaRecovery,
          permission: structuredHelperReportOnlyPermission(),
          ...(request.isolated ? { isolated: true } : {}),
          ...(request.connectorRead
            ? { connectorRead: request.connectorRead }
            : {}),
          abortController,
          timeoutMs: request.timeoutMs,
        });
      }),
  };

  return { routes, policy, audit, runner };
}
