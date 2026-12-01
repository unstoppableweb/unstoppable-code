// ---------------------------------------------------------------------------
// The web core session a cloud chat's agent actions act as (CAN-6339).
//
// The agent-actions endpoint authenticates the chat's session credential,
// not a browser session or a desktop key, so it has no web core
// connection. Actions served by web core operations call them in process
// (`in-process.ts`) as this session: the chat owner's principal, behind the
// same grant and availability gates. It never opens a connection.
// ---------------------------------------------------------------------------

import 'server-only';
import { AgentPortError } from '@canopy/agent-actions';
import { loadCurrentAccountUser } from '@/lib/account/auth-gate-service';
import { bindVerifiedSessionUser } from '@/lib/session-user-scope';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import type { WebAgentActionHost } from './host-context';

/** An origin no route serves: handlers read only its bound user and URL. */
const IN_PROCESS_URL = 'http://web-core.internal/agent-actions';

/**
 * The chat owner's web core session, read fresh from the account, so a
 * membership the owner lost since the chat's credential was issued no
 * longer reaches that organization's runs.
 */
export function webAgentCoreSession(
  host: WebAgentActionHost,
): Promise<WebCoreSession> {
  return webAgentCoreSessionFor({
    userId: host.user.id,
    chatId: host.chat.chatId,
    brandId: host.brandId,
  });
}

/**
 * The same session for a chat's owner named by ids, for a server task that
 * acts for the chat outside a request, such as the watcher poller.
 */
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
  // Handlers that resolve the session user from the request get the owner.
  bindVerifiedSessionUser(request, user);
  return {
    auth: { kind: 'agent-chat', chatId: chat.chatId },
    brandId: chat.brandId,
    principalId,
    user,
    request,
  };
}
