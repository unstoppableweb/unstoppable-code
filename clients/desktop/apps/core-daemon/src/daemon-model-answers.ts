import {
  createDaemonModelDefaultHandler,
  createDaemonModelPolicyHandler,
  UNAVAILABLE_MODEL_POLICY_FACTS,
  type AgentHostRequestOf,
  type AgentHostSelfCustodyHandlers,
  type DaemonNoModelCause,
  type ModelDefaultPreferences,
  type ModelPolicyFactsPort,
  type WorkOwnershipReader,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { DaemonTurnCredentials } from './chat-turn-credentials';
import { isNativeClaudeModel } from './agent-host-worker';
import {
  custodyRefusalOf,
  type DaemonClaudeLoginChecks,
  type DaemonClaudeTurnCustodyDeps,
} from './agent-self-custody-claude';
import { governedModelIdOf } from './connector-read-helper-policy';
import { isOllamaModel } from './preference-model-facts';

export interface DaemonModelAnswersOptions {
  readonly login: Pick<
    DaemonClaudeLoginChecks,
    'requireRoute' | 'requireLogin'
  >;
  readonly workOwnership: WorkOwnershipReader;
  readonly forRun?: DaemonTurnCredentials['forRun'];
  readonly readPreferences: () => Promise<ModelDefaultPreferences | undefined>;
  readonly modelPolicyFacts?: ModelPolicyFactsPort;
  readonly onRefused?: DaemonClaudeTurnCustodyDeps['onRefused'];
}

function noModelRefusal(
  cause: DaemonNoModelCause,
  error: unknown,
): ReturnType<typeof custodyRefusalOf> {
  switch (cause) {
    case 'provider':
      return {
        reason: 'route_unsupported',
        message: "Only Claude's own login is supported here.",
      };
    case 'preferences':
      return {
        reason: 'route_unsupported',
        message: 'The saved preferences are unreadable.',
      };
    case 'model':
      return {
        reason: 'route_unsupported',
        message: "The saved default is not one of Claude's own models.",
      };
    case 'deadline':
      return {
        reason: 'native_auth',
        message: 'The Claude login could not be checked in time.',
      };
    case 'login':
      return custodyRefusalOf(error);
  }
}

function policyModelId(model: string): string | undefined {
  if (isOllamaModel(model)) return undefined;
  const governed = governedModelIdOf(model);
  if (!governed.includes('/'))
    throw new Error('This model has no organization policy id.');
  return governed;
}

type ProbeKind = 'owner.model.routing' | 'owner.model.invocation';

const PROBE_REFUSED = {
  status: 'failure',
  message: 'This turn has no verified native model route.',
} as const;

async function nativeProbeModel(
  { login, forRun }: DaemonModelAnswersOptions,
  request: AgentHostRequestOf<ProbeKind>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const grant = forRun?.(request.turnRunId);
  const harness =
    request.kind === 'owner.model.routing' ? request.provider : request.harness;
  if (!grant || harness !== 'claude') return undefined;
  const { binding, boundModel } = grant;
  const { workspaceId, worktreeId } = binding.scope;
  if (
    binding.provider !== 'claude' ||
    binding.route !== 'native' ||
    grant.profile !== 'default' ||
    !boundModel ||
    request.model !== boundModel ||
    !isNativeClaudeModel(boundModel) ||
    (request.workspaceId !== undefined &&
      request.workspaceId !== workspaceId) ||
    (request.worktreeId !== undefined && request.worktreeId !== worktreeId) ||
    (request.workOwner !== undefined && request.workOwner?.kind !== 'personal')
  )
    return undefined;
  try {
    await login.requireRoute(workspaceId, signal);
    await login.requireLogin(signal);
    await login.requireRoute(workspaceId, signal);
    if (!signal.aborted && forRun?.(request.turnRunId)?.binding === binding)
      return boundModel;
  } catch {}
  return undefined;
}

export function createDaemonModelAnswers(
  options: DaemonModelAnswersOptions,
): Required<
  Pick<
    AgentHostSelfCustodyHandlers,
    'owner.model.default' | 'helper.policy.check' | ProbeKind
  >
> {
  const { login } = options;
  return {
    'owner.model.routing': async (request, signal) =>
      (await nativeProbeModel(options, request, signal))
        ? { status: 'model.routing', override: null }
        : PROBE_REFUSED,
    'owner.model.invocation': async (request, signal) => {
      const runtimeModel = await nativeProbeModel(options, request, signal);
      if (!runtimeModel) return PROBE_REFUSED;
      return {
        status: 'model.invocation',
        invocation: {
          source: 'claude-managed',
          harness: 'claude',
          runtimeModel,
          aiCreditsRouted: false,
          modelGatewayRouted: false,
          accountProxyRouted: false,
        },
      };
    },
    'owner.model.default': createDaemonModelDefaultHandler({
      readPreferences: options.readPreferences,
      requireClaudeOwnLogin: async (workspaceId, signal) => {
        await login.requireRoute(workspaceId, signal);
        await login.requireLogin(signal);
      },
      isNativeClaudeModel,
      onNoModel: (cause, error) => {
        const { reason, message } = noModelRefusal(cause, error);
        options.onRefused?.(reason, `No default model: ${message}`);
      },
    }),
    'helper.policy.check': createDaemonModelPolicyHandler({
      facts: options.modelPolicyFacts ?? UNAVAILABLE_MODEL_POLICY_FACTS,
      ownership: options.workOwnership,
      governedModelId: policyModelId,
      onRefused: (message): void => {
        options.onRefused?.('route_unsupported', `Model policy: ${message}`);
      },
    }),
  };
}
