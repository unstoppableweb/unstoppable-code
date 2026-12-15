import { codexSpeedFastMode } from '@canopy/protocol/agent-model-config';
import { THINKING_LEVELS, type ThinkingLevel } from '@canopy/protocol/thinking';
import {
  modelConfigForProviderSupportsFastMode,
  type AgentProviderType,
  type ResolvedAgentModelConfig,
} from '@canopy/desktop-shared/types';

/** The most a quick turn thinks: enough for a short answer. */
const QUICK_TURN_THINKING = 'low';

/**
 * A quick turn's settings (voice mode's lookup handoffs), from the chat's own
 * resolved ones: thinking no higher than {@link QUICK_TURN_THINKING}, and fast
 * speed where the provider has it (Codex). A chat that already thinks less, or
 * runs at Ultra fast, keeps that; other providers keep standard speed.
 */
export function quickTurnModelConfig(
  chat: ResolvedAgentModelConfig,
  provider: AgentProviderType,
): ResolvedAgentModelConfig {
  const thinkingLevel =
    chat.thinkingLevel !== 'persistent' &&
    THINKING_LEVELS.indexOf(chat.thinkingLevel) <
      THINKING_LEVELS.indexOf(QUICK_TURN_THINKING)
      ? chat.thinkingLevel
      : QUICK_TURN_THINKING;
  const speed = !modelConfigForProviderSupportsFastMode(provider)
    ? chat.speed
    : chat.speed === 'ultrafast'
      ? 'ultrafast'
      : 'fast';
  return { ...chat, thinkingLevel, speed, fastMode: codexSpeedFastMode(speed) };
}

/** Sessions whose last turn ran quick, so the next turn restores thinking. */
const quickThinkingSessions = new WeakSet<object>();

/**
 * A turn's thinking on a session reused by a path that otherwise sets it
 * only when it creates the session (the Orchestrator and Cowork chats): a
 * quick turn's cap, then the chat's own level again on the next turn those
 * paths dispatch. Those paths create sessions with the chat's own settings
 * and are the only ones that set thinking on their sessions, so the cap
 * lasts until the next dispatched turn; a native wake in between runs at it,
 * as it already runs at the quick turn's Codex speed.
 */
export async function applyQuickTurnThinking(
  session: { setThinkingLevel(level: ThinkingLevel): Promise<void> },
  quick: boolean,
  levels: { readonly turn: ThinkingLevel; readonly chat: ThinkingLevel },
): Promise<void> {
  if (quick) {
    quickThinkingSessions.add(session);
    await session.setThinkingLevel(levels.turn);
    return;
  }
  if (!quickThinkingSessions.has(session)) return;
  // Cleared only once restored, so a failed restore is retried next turn.
  await session.setThinkingLevel(levels.chat);
  quickThinkingSessions.delete(session);
}
