// ---------------------------------------------------------------------------
// The agent session ack (CAN-10231). Assigning, delegating or @mentioning the
// "Unstoppable" app in Linear opens an agent session; Linear shows the app as
// unresponsive unless it posts an activity within 10 seconds. The Linear
// receiver (CAN-10229) calls `acknowledgeLinearAgentSession` with each
// verified `AgentSessionEvent`, after it answers Linear, and this posts one
// fixed `thought` with the workspace's app token. Session events are never
// forwarded as trigger events: the Issue and Comment webhooks carry those.
// https://linear.app/developers/agent-interaction
//
// One ack per session, across retries, processes and restarts: the activity
// id is derived from the session id, so a repeat names the same activity.
// Logs carry ids and the outcome only, never the token or the event's text.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { AAD_FIELD_SEPARATOR } from '@/lib/crypto/envelope-encryption';
import { getLinearAppToken, type GetLinearAppTokenOptions } from './app-token';
import { isLinearId, readLinearAppConfig } from './config';
import { LINEAR_GRAPHQL_URL, type LinearFetch } from './oauth';

const log = loggerFor('linear-app/session-ack');

/**
 * Shown in Linear under the app's name. Fixed and true for every session: the
 * cloud only relays, and only a member who set up a Linear trigger has a Bot
 * that acts on it.
 */
export const LINEAR_SESSION_ACK_THOUGHT =
  'Received. A Bot with a Linear trigger picks this up on its owner’s computer.';

/**
 * Our whole budget from the receiver getting the event, inside Linear's 10
 * seconds from the session's start.
 */
export const LINEAR_SESSION_ACK_DEADLINE_MS = 8_000;

/** A second send only while at least this much of the budget is left. */
const RETRY_MIN_REMAINING_MS = 1_500;

export type LinearSessionAckOutcome =
  /** Linear accepted the thought. */
  | 'acked'
  /** Not a new session of this app: another action, app or shape. */
  | 'ignored'
  /** No enabled install in that workspace, or the app is not configured. */
  | 'not_installed'
  /** Linear refused it or could not be reached, and no posted ack was found. */
  | 'failed'
  /** The budget ran out; a send still in flight may yet land. */
  | 'timed_out';

const linearId = z.string().refine(isLinearId);

/** Only the fields the ack reads; everything else in the payload is ignored. */
const createdSessionEvent = z.object({
  type: z.literal('AgentSessionEvent'),
  action: z.literal('created'),
  organizationId: linearId,
  appUserId: linearId,
  oauthClientId: linearId,
  agentSession: z.object({ id: linearId }),
});

/** A UUID v4-shaped id that is the same for every ack of one session. */
export function linearSessionAckActivityId(agentSessionId: string): string {
  const bytes = createHash('sha256')
    .update(['linear-session-ack', agentSessionId].join(AAD_FIELD_SEPARATOR))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ACTIVITY_MUTATION =
  'mutation ($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }';
const ACTIVITY_QUERY =
  'query ($id: String!) { agentActivity(id: $id) { id agentSession { id } } }';

type GraphqlResult =
  | { readonly kind: 'data'; readonly data: unknown }
  /** Linear answered without data: a GraphQL error or a 4xx. */
  | { readonly kind: 'refused' }
  /** No answer, a 429 or a 5xx: the request may or may not have applied. */
  | { readonly kind: 'unreachable' };

async function postGraphql(
  fetchImpl: LinearFetch,
  accessToken: string,
  request: { readonly query: string; readonly variables: unknown },
  timeoutMs: number,
): Promise<GraphqlResult> {
  try {
    const response = await fetchImpl(LINEAR_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 429 || response.status >= 500)
      return { kind: 'unreachable' };
    if (!response.ok) return { kind: 'refused' };
    const body: unknown = await response.json().catch(() => null);
    const data: unknown =
      typeof body === 'object' && body !== null
        ? Reflect.get(body, 'data')
        : null;
    return typeof data === 'object' && data !== null
      ? { kind: 'data', data }
      : { kind: 'refused' };
  } catch {
    return { kind: 'unreachable' };
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

async function sendThought(
  fetchImpl: LinearFetch,
  accessToken: string,
  agentSessionId: string,
  timeoutMs: number,
): Promise<'acked' | 'refused' | 'unreachable'> {
  const result = await postGraphql(
    fetchImpl,
    accessToken,
    {
      query: ACTIVITY_MUTATION,
      variables: {
        input: {
          id: linearSessionAckActivityId(agentSessionId),
          agentSessionId,
          content: { type: 'thought', body: LINEAR_SESSION_ACK_THOUGHT },
        },
      },
    },
    timeoutMs,
  );
  if (result.kind !== 'data') return result.kind;
  return field(field(result.data, 'agentActivityCreate'), 'success') === true
    ? 'acked'
    : 'refused';
}

/**
 * Whether this session's ack is already in Linear. A repeat of an ack that
 * landed (a lost answer, Linear's retry, another process) is refused as a
 * duplicate id; reading the id back tells that apart from a real refusal.
 */
async function ackIsPosted(
  fetchImpl: LinearFetch,
  accessToken: string,
  agentSessionId: string,
  timeoutMs: number,
): Promise<boolean> {
  const id = linearSessionAckActivityId(agentSessionId);
  const result = await postGraphql(
    fetchImpl,
    accessToken,
    { query: ACTIVITY_QUERY, variables: { id } },
    timeoutMs,
  );
  if (result.kind !== 'data') return false;
  const activity = field(result.data, 'agentActivity');
  return (
    field(activity, 'id') === id &&
    field(field(activity, 'agentSession'), 'id') === agentSessionId
  );
}

interface AckResult {
  readonly outcome: LinearSessionAckOutcome;
  /** A fixed code for the log line; never text from Linear. */
  readonly reason?: string;
}

async function acknowledge(
  event: z.infer<typeof createdSessionEvent>,
  options: GetLinearAppTokenOptions,
  deadline: number,
): Promise<AckResult> {
  const config = (options.config ?? readLinearAppConfig)();
  if (config === null) return { outcome: 'not_installed' };
  if (event.oauthClientId !== config.clientId)
    return { outcome: 'ignored', reason: 'other_app' };
  const token = await getLinearAppToken(event.organizationId, {
    ...options,
    config: () => config,
  }).catch(() => 'unavailable' as const);
  if (token === 'unavailable')
    return { outcome: 'failed', reason: 'token_unavailable' };
  if (token === null) return { outcome: 'not_installed' };
  if (token.appUserId !== event.appUserId)
    return { outcome: 'ignored', reason: 'other_app_user' };

  const fetchImpl: LinearFetch =
    options.fetch ?? ((input, init) => fetch(input, init));
  const sessionId = event.agentSession.id;
  const left = (): number => Math.max(deadline - Date.now(), 1);
  let sent = await sendThought(fetchImpl, token.accessToken, sessionId, left());
  // The same activity id makes a second send safe if the first landed.
  if (sent === 'unreachable' && deadline - Date.now() >= RETRY_MIN_REMAINING_MS)
    sent = await sendThought(fetchImpl, token.accessToken, sessionId, left());
  if (sent === 'acked') return { outcome: 'acked' };
  if (await ackIsPosted(fetchImpl, token.accessToken, sessionId, left()))
    return { outcome: 'acked', reason: 'already_posted' };
  return {
    outcome: 'failed',
    reason: sent === 'refused' ? 'linear_refused' : 'linear_unreachable',
  };
}

export interface LinearSessionAckOptions extends GetLinearAppTokenOptions {
  /** When the receiver got Linear's request; the budget counts from it. */
  readonly receivedAt?: Date;
  readonly deadlineMs?: number;
}

/**
 * Posts the fixed ack for a verified `AgentSessionEvent` webhook body, once
 * per session, within `LINEAR_SESSION_ACK_DEADLINE_MS` of `receivedAt`. Any
 * other body is `ignored`. Never throws; the outcome is logged with ids only.
 * The receiver runs it after answering Linear (`after()` from `next/server`),
 * so the webhook's answer never waits for it.
 */
export async function acknowledgeLinearAgentSession(
  event: unknown,
  options: LinearSessionAckOptions = {},
): Promise<LinearSessionAckOutcome> {
  const parsed = createdSessionEvent.safeParse(event);
  if (!parsed.success) return 'ignored';
  const ids = {
    organizationId: parsed.data.organizationId,
    agentSessionId: parsed.data.agentSession.id,
  };
  const deadline =
    (options.receivedAt?.getTime() ?? Date.now()) +
    (options.deadlineMs ?? LINEAR_SESSION_ACK_DEADLINE_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<AckResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ outcome: 'timed_out' }),
      Math.max(deadline - Date.now(), 0),
    );
  });
  try {
    const { outcome, reason } = await Promise.race([
      acknowledge(parsed.data, options, deadline).catch(
        (): AckResult => ({ outcome: 'failed', reason: 'internal' }),
      ),
      timedOut,
    ]);
    const meta = { ...ids, outcome, reason };
    if (outcome === 'acked') log.info('linear.session_ack', meta);
    else log.warn('linear.session_ack', meta);
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}
