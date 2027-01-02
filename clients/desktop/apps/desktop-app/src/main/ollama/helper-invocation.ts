import {
  createAccountProxyQuotaWait,
  type AccountProxyQuotaWait,
} from '../account-proxy/quota-wait';
import {
  type ChatModel,
  type AiCreditsRoutingState,
  type ModelHarnessSource,
} from '@canopy/desktop-shared/types';
import {
  decideHelperRoute,
  type HelperHarness,
} from '@canopy/desktop-shared/lib/helper-route-decision';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { resolveClaudeCompatibleInvocation } from '@canopy/desktop-shared/node/claude/ollama-claude-compatible';
import {
  resolveAiCreditsRoutingOverride,
  type ResolveAiCreditsRoutingOverrideOptions,
} from '../agents/ai-credits-routing';
import { resolveCodexCompatibleOllamaInvocation } from './codex-compatible';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  checkModelGatewayRoute,
  resolveHelperModelForEnforcedGateway,
} from '../lib/model-gateway-state';
import {
  resolveBackgroundWorkOwner,
  resolveInvocationWorkOwner,
} from '../agents/work-owner';
import { randomUUID } from 'node:crypto';
import type * as NoBillingSourceRefusal from '../agents/no-billing-source-refusal';

type NoBillingSourceRefusalModule = typeof NoBillingSourceRefusal;

export interface HelperInvocation {
  waitForQuotaRecovery?: AccountProxyQuotaWait;
  providerType: 'claude' | 'ollama' | 'codex';
  source: ModelHarnessSource;
  harness: HelperHarness;
  resolvedModel?: string;
  sdkModel?: string;
  envOverride?: Record<string, string>;
  codexConfig?: CodexConfig;
  aiCreditsRouted: boolean;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
  accountProxyAccountKey?: string;
  accountProxyConnectionId?: string;
  payerIdentity?: string;
  dispose: () => void;
}

let noBillingSourceRefusal: Promise<NoBillingSourceRefusalModule> | undefined;
function loadNoBillingSourceRefusal(): Promise<NoBillingSourceRefusalModule> {
  noBillingSourceRefusal ??= import('../agents/no-billing-source-refusal');
  return noBillingSourceRefusal;
}

export interface ResolveHelperInvocationOptions {
  signal?: AbortSignal;
  preserveModelSelection?: boolean;
  personalGatewaySwap?: boolean;
  subscriptionBillingOverride?: boolean;
  allowNoNativeAuthFallback?: boolean;
  refuseNoBillingSource?: boolean;
  workspaceId?: string;
  workOwner?: WorkOwner | null;
  executionContext?: string;
  accountProxyParentSessionId?: string;
  accountProxyChatSessionId?: string;
  requiredAccountProxyConnectionId?: string;
  retainRoutesUntilDisposed?: boolean;
  retainGatewayRoutes?: boolean;
  paidRouteOnly?: boolean;
  onRoutesRetained?: () => void;
}

export async function resolveHelperWorkOwner(
  options: ResolveHelperInvocationOptions,
): Promise<WorkOwner | undefined> {
  if (Object.prototype.hasOwnProperty.call(options, 'workOwner')) {
    return options.workOwner ?? undefined;
  }
  return 'executionContext' in options
    ? resolveBackgroundWorkOwner(
        {
          ...(options.workspaceId ? { projectId: options.workspaceId } : {}),
        },
        options.executionContext,
      )
    : resolveInvocationWorkOwner({
        ...(options.workspaceId ? { projectId: options.workspaceId } : {}),
      });
}

export async function resolveHelperInvocation(
  requestedModel: ChatModel | undefined,
  routingState?: AiCreditsRoutingState,
  options: ResolveHelperInvocationOptions = {},
): Promise<HelperInvocation> {
  const workOwnerPromise = resolveHelperWorkOwner(options);
  const owner = await workOwnerPromise;
  if (options.preserveModelSelection) {
    const admission = await checkModelGatewayRoute(requestedModel, owner);
    if (!admission.ok) throw new Error(admission.message);
  }
  const enforcedModel = options.preserveModelSelection
    ? requestedModel
    : await resolveHelperModelForEnforcedGateway(requestedModel, owner);
  const model =
    options.preserveModelSelection || options.personalGatewaySwap === false
      ? enforcedModel
      : await (
          await loadNoBillingSourceRefusal()
        ).resolveHelperModelForPersonalGateway(
          enforcedModel,
          owner,
          options.workspaceId,
        );
  const buildRoutingOptions =
    async (): Promise<ResolveAiCreditsRoutingOverrideOptions> => {
      const workOwner = await workOwnerPromise;
      return {
        ...(options.subscriptionBillingOverride !== undefined
          ? { subscriptionBillingOverride: options.subscriptionBillingOverride }
          : {}),
        ...(options.allowNoNativeAuthFallback !== undefined
          ? { allowNoNativeAuthFallback: options.allowNoNativeAuthFallback }
          : {}),
        refuseNoBillingSource: options.refuseNoBillingSource ?? true,
        ...(options.workspaceId !== undefined
          ? { workspaceId: options.workspaceId }
          : {}),
        ...(options.accountProxyParentSessionId !== undefined
          ? { accountProxyParentSessionId: options.accountProxyParentSessionId }
          : {}),
        ...(options.accountProxyChatSessionId !== undefined
          ? { accountProxyChatSessionId: options.accountProxyChatSessionId }
          : {}),
        ...(options.requiredAccountProxyConnectionId !== undefined && {
          requiredAccountProxyConnectionId:
            options.requiredAccountProxyConnectionId,
        }),
        workOwner,
        signal: options.signal,
      };
    };
  const { source, harness } = decideHelperRoute(requestedModel, model);
  const routeSessionId = `ephemeral:helper:${randomUUID()}`;
  let disposed = false;
  let releaseQuotaRoutes: (() => void) | undefined;
  let releaseInvocationRoutes: (() => void) | undefined;
  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    getCodexGatewayProxyService().unregisterRoutesForSession(routeSessionId);
    releaseQuotaRoutes?.();
    releaseInvocationRoutes?.();
  };
  const holdUntilDisposed = (): void => {
    if (!options.retainRoutesUntilDisposed || disposed) return;
    releaseInvocationRoutes ??=
      getCodexGatewayProxyService().retainRoutesForSession(routeSessionId);
    options.onRoutesRetained?.();
    if (options.signal?.aborted) dispose();
    else options.signal?.addEventListener('abort', dispose, { once: true });
  };

  const quotaWait = (
    accountKey: string | undefined,
  ): AccountProxyQuotaWait | undefined => {
    const wait = createAccountProxyQuotaWait(harness, accountKey);
    if (!wait) return undefined;
    return async (failure, signal): Promise<void> => {
      if (disposed) throw new Error('Helper invocation was released.');
      signal?.throwIfAborted();
      releaseQuotaRoutes ??=
        getCodexGatewayProxyService().retainRoutesForSession(routeSessionId);
      await wait(failure, signal);
      signal?.throwIfAborted();
      if (disposed) throw new Error('Helper invocation was released.');
    };
  };

  try {
    if (source === 'ollama') {
      if (harness === 'codex') {
        const invocation = await resolveCodexCompatibleOllamaInvocation(model, {
          ensureRunningReason: 'helper',
          assertInstalled: true,
        });
        return {
          providerType: 'ollama',
          source,
          harness,
          sdkModel: invocation.runtimeModel,
          resolvedModel: model,
          codexConfig: invocation.codexConfig,
          aiCreditsRouted: false,
          dispose,
        };
      }
      const base = await resolveClaudeCompatibleInvocation(model, {
        providerType: 'ollama',
        ensureRunningReason: 'helper',
        assertInstalled: true,
      });
      return {
        ...base,
        source,
        harness,
        resolvedModel: model,
        aiCreditsRouted: false,
        dispose,
      };
    }

    if (harness === 'codex') {
      const override = await resolveAiCreditsRoutingOverride(
        model,
        'codex',
        routingState,
        routeSessionId,
        await buildRoutingOptions(),
      );
      if (override) {
        if (override.accountProxyRouted || options.retainGatewayRoutes)
          holdUntilDisposed();
        return {
          providerType: 'codex',
          source,
          harness,
          sdkModel: override.model,
          resolvedModel: model,
          codexConfig: override.codexConfig,
          aiCreditsRouted: override.accountProxyRouted !== true,
          ...(override.payerIdentity !== undefined && {
            payerIdentity: override.payerIdentity,
          }),
          ...(override.modelGatewayRouted ? { modelGatewayRouted: true } : {}),
          ...(override.accountProxyRouted
            ? {
                accountProxyRouted: true,
                waitForQuotaRecovery: quotaWait(
                  override.accountProxyAccountKey,
                ),
                ...(override.accountProxyAccountKey
                  ? { accountProxyAccountKey: override.accountProxyAccountKey }
                  : {}),
                ...(override.accountProxyConnectionId !== undefined && {
                  accountProxyConnectionId: override.accountProxyConnectionId,
                }),
              }
            : {}),
          dispose,
        };
      }
      return {
        providerType: 'codex',
        source,
        harness,
        resolvedModel: model,
        ...(model ? { sdkModel: model } : {}),
        aiCreditsRouted: false,
        dispose,
      };
    }

    const base = await resolveClaudeCompatibleInvocation(model);

    if (base.envOverride && options.paidRouteOnly !== true) {
      return {
        ...base,
        source,
        harness,
        resolvedModel: model,
        aiCreditsRouted: false,
        dispose,
      };
    }

    const override = await resolveAiCreditsRoutingOverride(
      model,
      'claude',
      routingState,
      routeSessionId,
      await buildRoutingOptions(),
    );
    if (override?.accountProxyRouted) {
      holdUntilDisposed();
      return {
        ...base,
        source,
        harness,
        resolvedModel: model,
        envOverride: override.env,
        aiCreditsRouted: false,
        accountProxyRouted: true,
        ...(override.payerIdentity !== undefined && {
          payerIdentity: override.payerIdentity,
        }),
        waitForQuotaRecovery: quotaWait(override.accountProxyAccountKey),
        ...(override.accountProxyAccountKey
          ? { accountProxyAccountKey: override.accountProxyAccountKey }
          : {}),
        ...(override.accountProxyConnectionId !== undefined && {
          accountProxyConnectionId: override.accountProxyConnectionId,
        }),
        dispose,
      };
    }
    if (override) {
      if (options.retainGatewayRoutes) holdUntilDisposed();
      return {
        providerType: 'claude',
        source,
        harness,
        sdkModel: override.model,
        resolvedModel: model,
        envOverride: override.env,
        aiCreditsRouted: true,
        ...(override.modelGatewayRouted ? { modelGatewayRouted: true } : {}),
        ...(override.payerIdentity !== undefined && {
          payerIdentity: override.payerIdentity,
        }),
        dispose,
      };
    }
    return {
      ...base,
      source,
      harness,
      resolvedModel: model,
      aiCreditsRouted: false,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
