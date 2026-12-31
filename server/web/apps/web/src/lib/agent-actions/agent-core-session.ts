import 'server-only';
import { AgentPortError } from '@canopy/agent-actions';
import { loadCurrentAccountUser } from '@/lib/account/auth-gate-service';
import { bindVerifiedSessionUser } from '@/lib/session-user-scope';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import type { WebAgentActionHost } from './host-context';

const IN_PROCESS_URL = 'http://web-core.internal/agent-actions';

export function webAgentCoreSession(
  host: WebAgentActionHost,
): Promise<WebCoreSession> {
  return webAgentCoreSessionFor({
    userId: host.user.id,
    chatId: host.chat.chatId,
    brandId: host.brandId,
  });
}

export async function webAgentCoreSessionFor(chat: {
  readonly userId: number;
  readonly chatId: string;
  readonly brandId: string;
}): Promise<WebCoreSession> {
  const user = await loadCurrentAccountUser(chat.userId);
  const principalId = user === null ? null : webCorePrincipalId(user);
  if (user === null || user.status !== 'ACTIVE' || principalId === null)
    throw new AgentPortError(
      'authorization_conflict',
      "This chat's owner can't run workflows.",
    );
  const request = new Request(IN_PROCESS_URL);
  bindVerifiedSessionUser(request, user);
  return {
    auth: { kind: 'agent-chat', chatId: chat.chatId },
    brandId: chat.brandId,
    principalId,
    user,
    request,
  };
}
