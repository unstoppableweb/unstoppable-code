import type {
  CodexSpeedRouteObservation,
  CodexSpeedRouteDecision,
} from '@canopy/protocol/canopy-core';
import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import type {
  CodexSpeedChatBilling,
  ReadCodexSpeedRouteRequest,
} from '@canopy/execution-engine/types/codex-speed-capabilities';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import { resolveCodexMockAppServerOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import {
  getExecutionHarnessForModel,
  getModelSource,
  type AiCreditsScopeRequest,
  type AiCreditsRoutingState,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  buildCodexSpeedRouteFacts,
  observeCodexSpeedRoute,
  codexSpeedGatewayForOrigin,
  type CodexSpeedRouteEvidence,
} from './speed-policy';
import { reportMainAppError } from './host-bridge';

export type {
  CodexSpeedRouteContext,
  ReadCodexSpeedRouteRequest,
} from '@canopy/execution-engine/types/codex-speed-capabilities';

export interface CodexSpeedRouteInputs {
  workspaceId?: string;
  model: string | null;
  modelSelection: 'explicit' | 'auto';
  executionHarness?: ModelHarness;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
  ownerScope?: AiCreditsScopeRequest;
}

async function predictGateway(
  model: string,
  inputs: CodexSpeedRouteInputs,
): Promise<'ai-credits' | 'org-gateway' | 'unknown' | null> {
  const host = codexProviderHostPort();
  const owner = await host.workOwner.resolveAiCreditsScopeOwner(
    inputs.ownerScope,
  );
  const requirement =
    await host.modelGatewayAndRouting.getModelGatewayRequirementForOwner(
      owner,
      'predictCodexSpeedRouteFacts',
    );
  if (requirement.kind === 'blocked') return 'unknown';
  if (requirement.kind === 'enforced') return 'org-gateway';
  const entry = resolveGatewayModelEntry(model);
  if (entry?.gatewayOnly === true) {
    return codexSpeedGatewayForOrigin(entry.origin);
  }
  const attempt = host.aiCredits.routingAttemptOf(
    await host.aiCredits.resolveAiCreditsRoutingDecision(
      inputs.aiCreditsRouting,
      'codex',
      () =>
        host.auth.isProviderNativelyAuthenticatedForRouting(
          'codex',
          'ai-credits-routing',
        ),
      inputs.subscriptionBillingOverride,
    ),
  );
  if (!attempt) return null;
  return entry ? codexSpeedGatewayForOrigin(entry.origin) : 'unknown';
}

async function predictAccountProxy(
  model: string,
  inputs: CodexSpeedRouteInputs,
): Promise<boolean> {
  const host = codexProviderHostPort();
  if (
    host.aiCredits.isAiCreditsChosenOverAccountProxy(
      inputs.aiCreditsRouting,
      inputs.subscriptionBillingOverride,
    )
  ) {
    return false;
  }
  return host.accountProxy.previewAccountProxySessionRoute({
    harness: 'codex',
    model,
    resolveWorkOwner: () =>
      host.workOwner.resolveAiCreditsScopeOwner(inputs.ownerScope),
  });
}

type Project = (
  evidence: CodexSpeedRouteEvidence,
) => CodexSpeedRouteFacts | Promise<CodexSpeedRouteFacts>;

export async function predictCodexSpeedRouteFacts(
  inputs: CodexSpeedRouteInputs,
  project: Project = buildCodexSpeedRouteFacts,
): Promise<CodexSpeedRouteFacts> {
  const model = inputs.model;
  if (!model) {
    return project({
      modelSelection: inputs.modelSelection,
      selectedModel: null,
      harness: inputs.executionHarness ?? null,
      unresolvedRoute: true,
    });
  }
  const harness =
    inputs.executionHarness ?? getExecutionHarnessForModel(model) ?? null;
  const modelSource = getModelSource(model) ?? null;
  const base: CodexSpeedRouteEvidence = {
    modelSelection: inputs.modelSelection,
    selectedModel: model,
    runtimeModel: model,
    modelSource,
    harness,
    providerType:
      modelSource === 'ollama'
        ? 'ollama'
        : harness === 'codex'
          ? 'codex'
          : harness === 'cursor'
            ? 'cursor'
            : 'claude',
  };
  if (harness !== 'codex' || modelSource === 'ollama') {
    return project(base);
  }
  return project(await resolveCodexRouteEvidence(model, inputs, base));
}

async function resolveCodexRouteEvidence(
  model: string,
  inputs: CodexSpeedRouteInputs,
  base: CodexSpeedRouteEvidence,
): Promise<CodexSpeedRouteEvidence> {
  try {
    const accountProxy = await predictAccountProxy(model, inputs);
    const gateway = accountProxy ? null : await predictGateway(model, inputs);
    if (gateway === 'unknown') {
      return { ...base, unresolvedRoute: true };
    }
    const host = codexProviderHostPort();
    const environment =
      host.workspaceAndChat.resolveCodexRuntimeEnvironmentProfile({
        runtime: 'agent',
        ...(inputs.workspaceId !== undefined
          ? { workspaceId: inputs.workspaceId }
          : {}),
      }).environment;
    return {
      ...base,
      gateway,
      environment,
      ...(accountProxy
        ? {
            codexConfig: {
              model_provider: host.accountProxy.codexProviderId,
            },
          }
        : {}),
      mockProvider: Boolean(resolveCodexMockAppServerOverride()),
    };
  } catch {
    return { ...base, unresolvedRoute: true };
  }
}

function storedBilling(
  tab: CodexSpeedChatBilling,
  shown: CodexSpeedChatBilling | undefined,
): CodexSpeedChatBilling | undefined {
  try {
    return {
      aiCreditsRouting: tab.aiCreditsRouting,
      subscriptionBillingOverride: tab.subscriptionBillingOverride,
    };
  } catch (error) {
    if (!shown) throw error;
    reportMainAppError(error, { source: 'codex-speed-stored-billing' });
    return undefined;
  }
}

function sameBilling(
  left: CodexSpeedChatBilling,
  right: CodexSpeedChatBilling,
): boolean {
  return (
    (left.aiCreditsRouting?.active === true) ===
      (right.aiCreditsRouting?.active === true) &&
    (left.subscriptionBillingOverride === true) ===
      (right.subscriptionBillingOverride === true)
  );
}

export async function readCodexSpeedRouteFacts(
  request: ReadCodexSpeedRouteRequest,
  decide?: (
    facts: CodexSpeedRouteObservation,
  ) => Promise<CodexSpeedRouteDecision>,
): Promise<CodexSpeedRouteFacts> {
  const { context } = request;
  const project: Project = decide
    ? async (evidence) =>
        buildCodexSpeedRouteFacts(
          evidence,
          await decide(observeCodexSpeedRoute(evidence, false)),
        )
    : buildCodexSpeedRouteFacts;
  if (context.kind !== 'chat') {
    return predictCodexSpeedRouteFacts(
      {
        ownerScope:
          context.kind === 'home' && context.projectId !== undefined
            ? { kind: 'work', projectId: context.projectId }
            : { kind: 'navigation' },
        ...(context.kind === 'home' && context.projectId !== undefined
          ? { workspaceId: context.projectId }
          : {}),
        model: request.model ?? null,
        modelSelection: request.modelSelection ?? 'explicit',
        ...(context.kind === 'home' && context.executionHarness !== undefined
          ? { executionHarness: context.executionHarness }
          : {}),
        ...(context.kind === 'home' &&
        context.billingFramework === 'subscription'
          ? { subscriptionBillingOverride: true }
          : {}),
        ...(context.kind === 'home' && context.billingFramework === 'ai-credits'
          ? {
              aiCreditsRouting: {
                active: true,
                scope: 'persistent',
                activatedAt: Date.now(),
              },
            }
          : {}),
      },
      project,
    );
  }
  const { tabs } =
    await codexProviderHostPort().workspaceAndChat.readChatTabsFile(
      context.projectId,
      context.worktreeId,
    );
  const tab = tabs.find((candidate) => candidate.id === context.chatId);
  const model =
    request.model === undefined ? (tab?.model ?? null) : request.model;
  const stored = tab && storedBilling(tab, context.billing);
  const billing = stored ?? context.billing;
  if (!billing) {
    return project({
      modelSelection: request.modelSelection ?? 'explicit',
      selectedModel: model,
      harness: model ? getExecutionHarnessForModel(model) : null,
      unresolvedRoute: true,
    });
  }
  const executionHarness =
    tab?.executionHarness !== undefined &&
    (request.model === undefined || request.model === tab.model)
      ? tab.executionHarness
      : undefined;
  const facts = await predictCodexSpeedRouteFacts(
    {
      ownerScope: {
        kind: 'work',
        projectId: context.projectId,
        worktreeId: context.worktreeId,
        chatId: context.chatId,
      },
      workspaceId: context.projectId,
      model,
      modelSelection:
        request.modelSelection ??
        (tab?.modelSelectionMode === 'auto' ? 'auto' : 'explicit'),
      ...(executionHarness !== undefined ? { executionHarness } : {}),
      ...(billing.aiCreditsRouting !== undefined
        ? { aiCreditsRouting: billing.aiCreditsRouting }
        : {}),
      ...(billing.subscriptionBillingOverride !== undefined
        ? { subscriptionBillingOverride: billing.subscriptionBillingOverride }
        : {}),
    },
    project,
  );
  return tab &&
    context.billing &&
    !(stored && sameBilling(stored, context.billing))
    ? { ...facts, billingUnsaved: true }
    : facts;
}
