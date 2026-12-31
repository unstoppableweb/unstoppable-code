import {
  AgentHostInvalidAnswerError,
  AgentHostRequestRefusedError,
  type AgentOwnerModelRoutingPort,
} from '@canopy/core-runtime/node/agent/host-requests';

export const DAEMON_AGENT_OWNER_WAIT_MS = 10_000;

export const DAEMON_AGENT_ADMITTED_OWNER_KINDS = Object.freeze([
  'owner.model.routing',
  'owner.model.invocation',
] as const);

export type DaemonAgentOwnerKind =
  (typeof DAEMON_AGENT_ADMITTED_OWNER_KINDS)[number];

export const DAEMON_AGENT_OWNER_FAILURE_REASONS = [
  'owner_unavailable',
  'kind_not_admitted',
  'answer_refused',
  'account_proxy_refused',
  'cancelled',
] as const;

export type DaemonAgentOwnerFailureReason =
  (typeof DAEMON_AGENT_OWNER_FAILURE_REASONS)[number];

export interface DaemonAgentOwnerRequest {
  readonly turnRunId: string;
  readonly action: DaemonAgentOwnerKind;
  readonly harness: 'claude';
  readonly model?: string;
  readonly routeSessionId: string;
}

export interface DaemonAgentOwnerSettlement {
  readonly routeSessionId: string;
  readonly aiCreditsRouted: boolean;
  readonly modelGatewayRouted: boolean;
  readonly accountProxyRouted: false;
}

export type DaemonAgentOwnerOutcome =
  | ({ readonly kind: 'answered' } & DaemonAgentOwnerSettlement)
  | {
      readonly kind: 'failed';
      readonly reason: DaemonAgentOwnerFailureReason;
    };

export interface DaemonAgentOwnerAnswer {
  readonly result: unknown;
  readonly values?: unknown;
}

export interface DaemonAgentOwnerWaitDeps {
  readonly raiseOwner:
    | ((
        request: DaemonAgentOwnerRequest,
        signal: AbortSignal,
      ) => Promise<DaemonAgentOwnerAnswer>)
    | undefined;
  readonly waitMs?: number;
  readonly timeout?: (ms: number) => AbortSignal;
}

export function isAdmittedAgentOwnerKind(
  kind: unknown,
): kind is DaemonAgentOwnerKind {
  return DAEMON_AGENT_ADMITTED_OWNER_KINDS.some(
    (admitted) => admitted === kind,
  );
}

export type DaemonAgentOwnerPost = Omit<DaemonAgentOwnerRequest, 'action'> & {
  readonly action: unknown;
};

export function gateAgentOwnerRequest(
  post: DaemonAgentOwnerPost,
):
  | { readonly kind: 'admitted'; readonly request: DaemonAgentOwnerRequest }
  | { readonly kind: 'failed'; readonly reason: 'kind_not_admitted' } {
  const { action } = post;
  if (!isAdmittedAgentOwnerKind(action))
    return { kind: 'failed', reason: 'kind_not_admitted' };
  return {
    kind: 'admitted',
    request: {
      turnRunId: post.turnRunId,
      action,
      harness: post.harness,
      ...(post.model !== undefined && { model: post.model }),
      routeSessionId: post.routeSessionId,
    },
  };
}

const RESULT_KIND: Readonly<Record<DaemonAgentOwnerKind, string>> = {
  'owner.model.routing': 'model.routing',
  'owner.model.invocation': 'model.invocation',
};

const INVOCATION_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'source',
  'harness',
  'runtimeModel',
  'aiCreditsRouted',
  'modelGatewayRouted',
  'accountProxyRouted',
]);
const ROUTING_KEYS: ReadonlySet<string> = new Set(['kind', 'override']);
const OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  'modelGatewayRouted',
  'accountProxyRouted',
]);
const ACCOUNT_PROXY_KEYS: ReadonlySet<string> = new Set([
  'accountProxyConnectionId',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Failure = Extract<DaemonAgentOwnerOutcome, { kind: 'failed' }>;

const failed = (reason: DaemonAgentOwnerFailureReason): Failure => ({
  kind: 'failed',
  reason,
});

function strayKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): Failure | null {
  const stray = Object.keys(value).filter((key) => !allowed.has(key));
  if (stray.some((key) => ACCOUNT_PROXY_KEYS.has(key)))
    return failed('account_proxy_refused');
  return stray.length > 0 ? failed('answer_refused') : null;
}

function flagsOf(
  value: Record<string, unknown>,
  aiCredits: boolean,
): Omit<DaemonAgentOwnerSettlement, 'routeSessionId'> | Failure {
  if (
    typeof value.modelGatewayRouted !== 'boolean' ||
    typeof value.accountProxyRouted !== 'boolean'
  )
    return failed('answer_refused');
  if (value.accountProxyRouted) return failed('account_proxy_refused');
  return {
    aiCreditsRouted: aiCredits,
    modelGatewayRouted: value.modelGatewayRouted,
    accountProxyRouted: false,
  };
}

export function settleAgentOwnerAnswer(
  request: DaemonAgentOwnerRequest,
  answer: DaemonAgentOwnerAnswer,
): DaemonAgentOwnerOutcome {
  if (answer.values !== undefined) return failed('answer_refused');
  const { result } = answer;
  if (!isRecord(result) || result.status !== 'owner')
    return failed('answer_refused');
  const value = result.value;
  if (!isRecord(value) || value.kind !== RESULT_KIND[request.action])
    return failed('answer_refused');
  let flags: ReturnType<typeof flagsOf>;
  if (request.action === 'owner.model.invocation') {
    const stray = strayKeys(value, INVOCATION_KEYS);
    if (stray) return stray;
    if (typeof value.aiCreditsRouted !== 'boolean')
      return failed('answer_refused');
    flags = flagsOf(value, value.aiCreditsRouted);
  } else {
    const stray = strayKeys(value, ROUTING_KEYS);
    if (stray) return stray;
    const override = value.override;
    if (override === null)
      flags = {
        aiCreditsRouted: false,
        modelGatewayRouted: false,
        accountProxyRouted: false,
      };
    else if (!isRecord(override)) return failed('answer_refused');
    else {
      const strayOverride = strayKeys(override, OVERRIDE_KEYS);
      if (strayOverride) return strayOverride;
      flags = flagsOf(override, false);
    }
  }
  if ('reason' in flags) return flags;
  return { kind: 'answered', routeSessionId: request.routeSessionId, ...flags };
}

export async function raiseAgentOwnerRequest(
  deps: DaemonAgentOwnerWaitDeps,
  post: DaemonAgentOwnerPost,
  signal: AbortSignal,
): Promise<DaemonAgentOwnerOutcome> {
  const gate = gateAgentOwnerRequest(post);
  if (gate.kind === 'failed') return gate;
  if (signal.aborted) return failed('cancelled');
  const { raiseOwner } = deps;
  if (!raiseOwner) return failed('owner_unavailable');
  const waitMs = deps.waitMs ?? DAEMON_AGENT_OWNER_WAIT_MS;
  const timeout = deps.timeout
    ? deps.timeout(waitMs)
    : AbortSignal.timeout(waitMs);
  let answer: DaemonAgentOwnerAnswer;
  try {
    answer = await raiseOwner(gate.request, AbortSignal.any([signal, timeout]));
  } catch {
    return failed(signal.aborted ? 'cancelled' : 'owner_unavailable');
  }
  if (signal.aborted) return failed('cancelled');
  return settleAgentOwnerAnswer(gate.request, answer);
}

export function createAgentOwnerModelRoutingDeps(
  modelRouting: AgentOwnerModelRoutingPort,
  options: Omit<DaemonAgentOwnerWaitDeps, 'raiseOwner'> = {},
): DaemonAgentOwnerWaitDeps {
  return {
    ...options,
    raiseOwner: async (request, signal): Promise<DaemonAgentOwnerAnswer> => {
      try {
        if (request.action === 'owner.model.invocation') {
          const invocation = await modelRouting.resolveInvocation(
            {
              turnRunId: request.turnRunId,
              harness: request.harness,
              routeSessionId: request.routeSessionId,
              ...(request.model !== undefined ? { model: request.model } : {}),
            },
            signal,
          );
          return {
            result: {
              status: 'owner',
              value: { kind: 'model.invocation', ...invocation },
            },
          };
        }
        const override = await modelRouting.resolveRouting(
          {
            turnRunId: request.turnRunId,
            provider: request.harness,
            routeSessionId: request.routeSessionId,
            ...(request.model !== undefined ? { model: request.model } : {}),
          },
          signal,
        );
        return {
          result: {
            status: 'owner',
            value: { kind: 'model.routing', override },
          },
        };
      } catch (error) {
        if (
          error instanceof AgentHostRequestRefusedError ||
          error instanceof AgentHostInvalidAnswerError
        )
          return { result: { status: 'failure' } };
        throw error;
      }
    },
  };
}
