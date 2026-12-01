import { createHash } from 'node:crypto';
import type {
  AgentActionBrand,
  AgentActionCall,
  AgentActionCallScope,
  DelegatedChildGrant,
} from '@canopy/agent-actions';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { CloudChatAfterResponse } from '@/lib/cloud/cloud-chat-actor';
import type { OwnedChat } from '@/lib/cloud/cloud-service';

/**
 * The trusted caller of one agent-actions request: the cloud chat whose
 * session credential authenticated it, and that chat's owner.
 */
export interface WebAgentActionHost {
  readonly user: CurrentCanopyApiUser;
  readonly chat: OwnedChat;
  readonly scope: AgentActionCallScope;
  readonly workspaceName: string;
  readonly agentSpawnDepth: number;
  /**
   * Set when the calling chat is a managed delegation child (CAN-6298): its
   * own row, never its root's, authenticated the call. It gets the
   * restricted child surface its grant allows (CAN-6302).
   */
  readonly delegation?: {
    readonly delegationId: string;
    readonly parentChatId: string;
    /** Read from Core per request; the narrowest grant when unreadable. */
    readonly grant: DelegatedChildGrant;
  };
  /**
   * Whether the calling chat gets the managed delegation tools (CAN-6301):
   * the cloud managed delegation rollout flag is on for its owner and the
   * chat runs conversation protocol 2. Read once per request.
   */
  readonly managedDelegation: boolean;
  /** The chat's catalog brand key. */
  readonly brandId: string;
  readonly brand: AgentActionBrand;
  readonly after?: CloudChatAfterResponse;
}

export type WebAgentActionCall = AgentActionCall<WebAgentActionHost>;

const AGENT_ACTION_ID_NAMESPACE = 'b0c5a4a8-2f1e-5d3b-9b8e-6c0f3c2d1a47';

/** A name-based (v5) UUID, so a replayed write maps to the same row id. */
export function agentActionUuid(name: string): string {
  const digest = createHash('sha1')
    .update(Buffer.from(AGENT_ACTION_ID_NAMESPACE.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The request id of the turn an agent write submits: the opening prompt of
 * a started chat, a posted message, or a fork's follow-up. A watcher bound
 * to the write waits for the turn with this id.
 */
export function webAgentTurnRequestId(
  userId: number,
  idempotencyKey: string,
): string {
  return agentActionUuid(`turn:${String(userId)}:${idempotencyKey}`);
}

/**
 * Core names a conversation (protocol 2) session's running turn by its
 * inference run's source key, `conversation-turn:<turnId>:generation:<n>`.
 */
const CONVERSATION_TURN_SOURCE_KEY =
  /^conversation-turn:([^:]+):generation:\d+$/;

/**
 * Core's id for the turn a call runs in, read from its turn key
 * (`<coreAgentSessionId>:<activeTurnId>`, see `resolveAgentActionTurnKey`).
 * The active turn is a bare id or a conversation source key; this returns
 * the turn id either way, and null for another session's key. Callers that
 * hand it to Core validate its form themselves.
 */
export function coreTurnIdOfCall(call: WebAgentActionCall): string | null {
  const prefix = `${call.host.chat.coreAgentSessionId}:`;
  const turnKey = call.turnKey;
  if (turnKey === undefined || !turnKey.startsWith(prefix)) return null;
  const activeTurnId = turnKey.slice(prefix.length);
  const turnId =
    CONVERSATION_TURN_SOURCE_KEY.exec(activeTurnId)?.[1] ?? activeTurnId;
  return turnId.length > 0 ? turnId : null;
}

/** The call one MCP tool invocation makes, from the trusted host. */
export function webAgentActionCall(
  host: WebAgentActionHost,
  identity: { turnKey?: string; toolUseId?: string; signal?: AbortSignal },
): WebAgentActionCall {
  return {
    scope: host.scope,
    ...(identity.turnKey === undefined ? {} : { turnKey: identity.turnKey }),
    actorKey: `user:${String(host.user.id)}`,
    ...(identity.toolUseId === undefined
      ? {}
      : { toolUseId: identity.toolUseId }),
    ...(identity.signal === undefined ? {} : { signal: identity.signal }),
    host,
  };
}
