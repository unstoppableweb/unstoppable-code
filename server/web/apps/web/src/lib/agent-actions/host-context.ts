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

export interface WebAgentActionHost {
  readonly user: CurrentCanopyApiUser;
  readonly chat: OwnedChat;
  readonly scope: AgentActionCallScope;
  readonly workspaceName: string;
  readonly agentSpawnDepth: number;
  readonly delegation?: {
    readonly delegationId: string;
    readonly parentChatId: string;
    readonly grant: DelegatedChildGrant;
  };
  readonly managedDelegation: boolean;
  readonly brandId: string;
  readonly brand: AgentActionBrand;
  readonly after?: CloudChatAfterResponse;
}

export type WebAgentActionCall = AgentActionCall<WebAgentActionHost>;

const AGENT_ACTION_ID_NAMESPACE = 'b0c5a4a8-2f1e-5d3b-9b8e-6c0f3c2d1a47';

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

export function webAgentTurnRequestId(
  userId: number,
  idempotencyKey: string,
): string {
  return agentActionUuid(`turn:${String(userId)}:${idempotencyKey}`);
}

const CONVERSATION_TURN_SOURCE_KEY =
  /^conversation-turn:([^:]+):generation:\d+$/;

export function coreTurnIdOfCall(call: WebAgentActionCall): string | null {
  const prefix = `${call.host.chat.coreAgentSessionId}:`;
  const turnKey = call.turnKey;
  if (turnKey === undefined || !turnKey.startsWith(prefix)) return null;
  const activeTurnId = turnKey.slice(prefix.length);
  const turnId =
    CONVERSATION_TURN_SOURCE_KEY.exec(activeTurnId)?.[1] ?? activeTurnId;
  return turnId.length > 0 ? turnId : null;
}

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
