import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { AAD_FIELD_SEPARATOR } from '@/lib/crypto/envelope-encryption';
import { getLinearAppToken, type GetLinearAppTokenOptions } from './app-token';
import { isLinearId, readLinearAppConfig } from './config';
import { postLinearGraphql as postGraphql } from './graphql';
import type { LinearFetch } from './oauth';

const log = loggerFor('linear-app/session-ack');

export const LINEAR_SESSION_ACK_THOUGHT =
  'Received. A Bot with a Linear trigger picks this up on its owner’s computer.';

export const LINEAR_SESSION_ACK_DEADLINE_MS = 8_000;

const RETRY_MIN_REMAINING_MS = 1_500;

export type LinearSessionAckOutcome =
  | 'acked'
  | 'ignored'
  | 'not_installed'
  | 'failed'
  | 'timed_out';

const linearId = z.string().refine(isLinearId);

const createdSessionEvent = z.object({
  type: z.literal('AgentSessionEvent'),
  action: z.literal('created'),
  organizationId: linearId,
  appUserId: linearId,
  oauthClientId: linearId,
  agentSession: z.object({ id: linearId }),
});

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
  readonly receivedAt?: Date;
  readonly deadlineMs?: number;
}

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
      acknowledge(parsed.data, options, deadline).catch((): AckResult => ({
        outcome: 'failed',
        reason: 'internal',
      })),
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
