import { AI_CREDITS_PIPELINE_ROUTE_HEADER } from '@canopy/protocol/llm-gateway';
import type { PipelineRemoteOwner } from '@canopy/core-runtime/node/pipeline/host';
import type {
  WorkerPipelineOwnerResult,
  WorkerPipelineOwnerValues,
} from '@canopy/protocol/canopy-core';
import type { CloudRunnerActivation } from '@canopy/protocol/pipeline-relay';

export const PIPELINE_RUNNER_CODEX_PROVIDER_ID = 'canopy_ai_credits';

type OwnerValues = Omit<WorkerPipelineOwnerValues, 'requestId'>;
type AiCreditsSession = NonNullable<CloudRunnerActivation['aiCredits']>;

interface Route {
  readonly provider: 'claude' | 'codex';
  readonly model: string;
  readonly routeId: string;
}

function routeOf(
  answer: WorkerPipelineOwnerResult,
  provider: string | undefined,
): Route | null {
  if (answer.kind === 'model.routing') {
    const override = answer.override;
    return override?.routeId === undefined
      ? null
      : {
          provider: override.provider,
          model: override.model,
          routeId: override.routeId,
        };
  }
  if (
    answer.kind === 'model.invocation' &&
    answer.aiCreditsRouted &&
    answer.routeId !== undefined &&
    (provider === 'claude' || provider === 'codex')
  )
    return {
      provider,
      model: answer.runtimeModel,
      routeId: answer.routeId,
    };
  return null;
}

function claudeEnv(session: AiCreditsSession, route: Route): OwnerValues {
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: `${session.proxyOrigin}/api/v1/llm-proxy/anthropic`,
    ANTHROPIC_AUTH_TOKEN: session.token,
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_INLINE_TOOLS: 'false',
    ANTHROPIC_CUSTOM_HEADERS: `${AI_CREDITS_PIPELINE_ROUTE_HEADER}: ${route.routeId}`,
  };
  if (!route.model.startsWith('anthropic/'))
    env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  return { env };
}

function codexConfig(session: AiCreditsSession, route: Route): OwnerValues {
  return {
    codexConfig: {
      model_provider: PIPELINE_RUNNER_CODEX_PROVIDER_ID,
      model: route.model,
      model_providers: {
        [PIPELINE_RUNNER_CODEX_PROVIDER_ID]: {
          name: 'AI Credits',
          base_url: `${session.proxyOrigin}/api/v1/llm-proxy/openai/responses`,
          wire_api: 'responses',
          requires_openai_auth: false,
          experimental_bearer_token: session.token,
          http_headers: { [AI_CREDITS_PIPELINE_ROUTE_HEADER]: route.routeId },
        },
      },
    },
  };
}

export function pipelineRunnerOwnerRoutes(
  aiCredits: CloudRunnerActivation['aiCredits'],
): PipelineRemoteOwner['resolveOwnerValues'] {
  if (aiCredits === undefined || aiCredits === null) return undefined;
  const session: AiCreditsSession = {
    ...aiCredits,
    proxyOrigin: aiCredits.proxyOrigin.replace(/\/+$/, ''),
  };
  return (request, answer) => {
    const action = request.request;
    const provider =
      action.action === 'owner.model.invocation'
        ? action.harness
        : action.action === 'owner.model.routing'
          ? action.provider
          : undefined;
    const route = routeOf(answer, provider);
    if (route === null) return Promise.resolve(undefined);
    return Promise.resolve(
      route.provider === 'claude'
        ? claudeEnv(session, route)
        : codexConfig(session, route),
    );
  };
}
