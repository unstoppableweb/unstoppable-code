import { DiscoveryError } from '../project-discovery/errors';
import type { ChatLifecycleTarget } from '../services/active-chat-input';

export type BotChatTurnAccess = 'allowed' | 'refused' | 'unknown';

export async function botChatTurnAccess(
  target: ChatLifecycleTarget,
): Promise<BotChatTurnAccess> {
  const {
    captureCanonicalChatProducerContext,
    captureChatWatcherEvidence,
    resolveCanonicalChatAddress,
  } = await import('../services/active-chat-input');
  if ((await captureCanonicalChatProducerContext(target)) !== null)
    return 'allowed';
  const { getWorkspaceContextService } =
    await import('../lib/workspace-context-service');
  if (getWorkspaceContextService().accountId() === null) return 'unknown';
  try {
    const address = await resolveCanonicalChatAddress(target);
    if (address === null) return 'refused';
    await captureChatWatcherEvidence(address);
    return 'unknown';
  } catch (error) {
    return error instanceof DiscoveryError &&
      (error.code === 'not_found' || error.code === 'advisor_access_disabled')
      ? 'refused'
      : 'unknown';
  }
}
