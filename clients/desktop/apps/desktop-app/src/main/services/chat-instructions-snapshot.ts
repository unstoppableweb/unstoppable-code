import type {
  AgentProviderType,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { ChatScopeKey } from './chat-state-contracts';

/** The one chat state method the save uses; callers pass the one they hold. */
interface SnapshotChatState {
  updateCompatibilityTab(
    scope: ChatScopeKey,
    chatId: string,
    update: (tab: PersistedChatTab) => PersistedChatTab | null,
    mutationId?: string,
    options?: { metadataOnly?: boolean },
  ): Promise<unknown>;
}

/** Chats whose last snapshot save failed, so the next turn saves again. */
const failedSaves = new Set<string>();

const chatKey = (target: ChatScopeKey & { chatId: string }): string =>
  JSON.stringify([target.projectId, target.worktreeId, target.chatId]);

/**
 * Whether the chat's last snapshot save failed. Its next turn then saves even
 * when the window sent the current snapshot, since a paired window's
 * write-back is refused (CAN-9346) and nothing else saves it (CAN-9425).
 */
export function globalInstructionsSnapshotSaveFailed(
  target: ChatScopeKey & { chatId: string },
): boolean {
  return failedSaves.has(chatKey(target));
}

/**
 * The host's own save of the instruction snapshot it built for a provider
 * session, so a chat open only in a paired window keeps it (CAN-9225). It
 * saves only while that session is still the chat's live one, on the
 * provider the turn was sent for (a lane fallback may run another) and, for
 * a resumed session, under the session id the chat still names: a provider
 * switch in between never takes the old snapshot. Answers
 * false when the chat has moved on, so the caller publishes nothing stale.
 * Callers pass the chat state they already hold (the chat boundary).
 * A failed write is tried once more, with the same checks, and is otherwise
 * left for the chat's next turn (CAN-9425).
 */
export async function commitGlobalInstructionsSnapshot(
  chatState: SnapshotChatState,
  target: ChatScopeKey & { chatId: string },
  session: { sdkSessionId?: string; providerType?: AgentProviderType },
  snapshot: string,
  liveSessionSnapshot: () => string | undefined,
): Promise<boolean> {
  let current = true;
  const key = chatKey(target);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await chatState.updateCompatibilityTab(
        { projectId: target.projectId, worktreeId: target.worktreeId },
        target.chatId,
        (tab) => {
          current =
            (session.sdkSessionId === undefined ||
              tab.sdkSessionId === session.sdkSessionId) &&
            (session.providerType === undefined ||
              tab.providerType === undefined ||
              tab.providerType === session.providerType) &&
            liveSessionSnapshot() === snapshot;
          return current && tab.globalInstructionsSnapshot !== snapshot
            ? { ...tab, globalInstructionsSnapshot: snapshot }
            : null;
        },
        undefined,
        { metadataOnly: true },
      );
      failedSaves.delete(key);
      return current;
    } catch {
      if (attempt >= 2) {
        failedSaves.add(key);
        logMainProcessWarn(
          "[chat-state] A chat's instruction snapshot wasn't saved",
        );
        return current;
      }
    }
  }
}
