import {
  AgentHostInvalidAnswerError,
  AgentHostRequestRefusedError,
  type AgentOwnerModelRoutingPort,
} from '@canopy/core-runtime/node/agent/host-requests';

/*
 * Owner requests the daemon's agent host raises while a turn runs (CAN-9142,
 * CAN-9909 PR 7a). They go to the app that owns the daemon over the daemon's
 * agent owner channel (`worker.agent.hostRequests`), never through the core.
 * Only the kinds listed here are admitted; any other request a host posts is
 * refused before anything is raised. The host sees only a settlement: route
 * flags and the route session id. Keys, tokens, headers, URLs, environment
 * values and route references never reach it, and an account-proxy route is
 * refused here.
 */

/** How long a turn waits for an owner to answer before it fails. */
export const DAEMON_AGENT_OWNER_WAIT_MS = 10_000;

/** The owner request kinds an agent host may raise. */
export const DAEMON_AGENT_ADMITTED_OWNER_KINDS = Object.freeze([
  'owner.model.routing',
  'owner.model.invocation',
] as const);

export type DaemonAgentOwnerKind =
  (typeof DAEMON_AGENT_ADMITTED_OWNER_KINDS)[number];

export const DAEMON_AGENT_OWNER_FAILURE_REASONS = [
  /** No owner instance, no owner answered within the wait, or none was subscribed. */
  'owner_unavailable',
  /** The host asked for a kind that is not admitted; nothing was raised. */
  'kind_not_admitted',
  /** The owner's answer was not a bare settlement for the kind asked. */
  'answer_refused',
  /** The owner routed the turn through the account proxy, which the daemon refuses. */
  'account_proxy_refused',
  /** The turn withdrew the request before the owner answered. */
  'cancelled',
] as const;

export type DaemonAgentOwnerFailureReason =
  (typeof DAEMON_AGENT_OWNER_FAILURE_REASONS)[number];

/** What a host asks its owner for; the route session comes from the post and is echoed in the settlement. */
export interface DaemonAgentOwnerRequest {
  readonly turnRunId: string;
  readonly action: DaemonAgentOwnerKind;
  readonly harness: 'claude';
  readonly model?: string;
  readonly routeSessionId: string;
}

/** Everything a host learns from an answered request. */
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

/**
 * How the daemon's owner channel answers, as its broker settles an owner
 * request: the result and any host-local values beside it.
 */
export interface DaemonAgentOwnerAnswer {
  readonly result: unknown;
  readonly values?: unknown;
}

export interface DaemonAgentOwnerWaitDeps {
  /**
   * Raises an admitted request on the daemon's one owner channel and withdraws
   * it when `signal` aborts. Undefined when the daemon composed no channel.
   */
  readonly raiseOwner:
    | ((
        request: DaemonAgentOwnerRequest,
        signal: AbortSignal,
      ) => Promise<DaemonAgentOwnerAnswer>)
    | undefined;
  readonly waitMs?: number;
  /** A signal that aborts after `ms`; `AbortSignal.timeout` by default. */
  readonly timeout?: (ms: number) => AbortSignal;
}

export function isAdmittedAgentOwnerKind(
  kind: unknown,
): kind is DaemonAgentOwnerKind {
  return DAEMON_AGENT_ADMITTED_OWNER_KINDS.some(
    (admitted) => admitted === kind,
  );
}

/** A host's post as it arrives: its action is checked before anything else. */
export type DaemonAgentOwnerPost = Omit<DaemonAgentOwnerRequest, 'action'> & {
  readonly action: unknown;
};

/** The admitted-kinds gate: an admitted request, or a typed refusal. */
export function gateAgentOwnerRequest(
  post: DaemonAgentOwnerPost,
):
  | { readonly kind: 'admitted'; readonly request: DaemonAgentOwnerRequest }
  | { readonly kind: 'failed'; readonly reason: 'kind_not_admitted' } {
  const { action } = post;
  if (!isAdmittedAgentOwnerKind(action))
    return { kind: 'failed', reason: 'kind_not_admitted' };
  // Copied field by field, so nothing else a host posts is raised.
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

/** Fields an answer may carry that hold neither a credential nor a reference. */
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
/** Fields that name an account-proxy connection: refused, never resolved. */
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

/** Refuses a record with a key outside `allowed`, naming the account proxy first. */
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

/**
 * Reduces an owner's answer to the settlement the host may see, or refuses
 * it. Host-local values (environment, secrets, provider config) refuse the
 * answer outright, as does any field outside the kind's known flags.
 */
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

/**
 * Gates a host's post, then raises it on the daemon's owner channel and waits
 * up to the owner wait. With no channel, or no owner answering in time, it
 * fails `owner_unavailable`; the timeout aborts the raise, which withdraws the
 * request. Nothing is raised for a kind that is not admitted.
 */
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

/**
 * Bridges `raiseAgentOwnerRequest` onto the `worker.agent.hostRequests` model
 * routing port (CAN-9909 PR 7a). In slice 7a these requests are device-level
 * flag-only probes (no per-chat `routingState`): the owner unregisters any
 * ephemeral proxy session before replying, and `settleAgentOwnerAnswer` echoes
 * `routeSessionId` with route flags only (`owner.model.routing` keeps
 * `aiCreditsRouted: false` per the Dec 8 settlement contract, while
 * `owner.model.invocation` carries the owner's `aiCreditsRouted` flag; leased
 * proxy routes with per-turn routing state arrive with provider spawn in 7b).
 * Owner refusals and contract mismatches settle as `answer_refused`; transport
 * or missing-owner failures propagate so `raiseAgentOwnerRequest` reports
 * `owner_unavailable` (or `cancelled`).
 */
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
