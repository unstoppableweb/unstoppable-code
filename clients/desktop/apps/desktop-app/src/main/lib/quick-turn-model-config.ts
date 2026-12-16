import { codexSpeedFastMode } from '@canopy/protocol/agent-model-config';
import { THINKING_LEVELS, type ThinkingLevel } from '@canopy/protocol/thinking';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  getListedModelContextWindow,
  getModelSource,
  isAgentModel,
  modelConfigForProviderSupportsFastMode,
  resolveModelAlias,
  type AgentProviderType,
  type ChatModel,
  type ResolvedAgentModelConfig,
} from '@canopy/desktop-shared/types';
import {
  chatHasNativeBackgroundWork,
  getSessionAiCreditsRoutedState,
} from '@canopy/core-runtime/node/agent/session';
import { checkChatModelAdmission } from '../agents/chat-model-eligibility';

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

/**
 * The models a quick turn runs on, per harness, fastest first. A chat whose
 * model has a larger context window than a candidate skips it, so a long
 * chat never lands on a model it can't fit (and so never compacts for a
 * lookup).
 */
const QUICK_TURN_MODELS: Readonly<Record<string, readonly ChatModel[]>> = {
  // Haiku 5.5: the fastest Claude model, with Opus 5.5's 1M window.
  claude: ['haiku'],
  // Luna: the fast Codex model (272k); Terra for chats on a 500k window.
  codex: ['gpt-6-luna', 'gpt-6.1-terra'],
};

/** Models already as quick as a quick turn's: such a chat keeps its own. */
const ALREADY_QUICK = /haiku|luna|spark/u;

/**
 * The model a quick turn runs on instead of `model` (the chat's own, as it
 * runs) on `harness`, or undefined to keep it: another harness, an Agent
 * (its model is part of its definition), a local model, a model that is
 * already quick, or none that fits the chat's context window.
 */
export function quickTurnModel(
  model: ChatModel | undefined,
  harness: string,
): ChatModel | undefined {
  const candidates = QUICK_TURN_MODELS[harness];
  if (!candidates || !model || isAgentModel(model)) return undefined;
  if (getModelSource(model) === 'ollama') return undefined;
  const resolved = resolveModelAlias(model);
  if (ALREADY_QUICK.test(resolved)) return undefined;
  // The listed window: a Codex model's comes from its listing.
  const window = getListedModelContextWindow(model);
  if (window === undefined) return undefined;
  return candidates.find((candidate) => {
    if (resolveModelAlias(candidate) === resolved) return false;
    const fits = getListedModelContextWindow(candidate);
    return fits !== undefined && fits >= window;
  });
}

/**
 * {@link quickTurnModel} when the turn may use it: it reuses the chat's live
 * session (a session being created starts on the chat's model, and only a
 * started one can switch), which runs on this computer's own sign-in or the
 * account proxy (an AI Credits or gateway route is fixed when the session
 * starts) and has no background work of its own running (a wake from it
 * before the next turn would run on the quick model); the turn isn't at
 * Ultra fast; and the organization's model policy and gateway allow it.
 * Otherwise undefined, and the turn keeps the chat's model.
 */
export async function admittedQuickTurnModel(input: {
  readonly model: ChatModel | undefined;
  readonly harness: string;
  readonly chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  /** Whether the turn reuses the session that was live before it. */
  readonly sessionReused: boolean;
  /** The turn's speed: Ultra fast is admitted per model, so it keeps its own. */
  readonly speed: ResolvedAgentModelConfig['speed'];
  readonly workOwner: () => Promise<WorkOwner | undefined>;
}): Promise<ChatModel | undefined> {
  const { projectId, worktreeId, chatId } = input.chat;
  if (
    !input.sessionReused ||
    input.speed === 'ultrafast' ||
    getSessionAiCreditsRoutedState(projectId, worktreeId, chatId) !== false ||
    chatHasNativeBackgroundWork(projectId, worktreeId, chatId)
  )
    return undefined;
  const quick = quickTurnModel(input.model, input.harness);
  if (quick === undefined) return undefined;
  const admission = await checkChatModelAdmission({
    model: quick,
    workOwner: await input.workOwner(),
  });
  return admission.ok ? quick : undefined;
}

/** Sessions running a quick turn's model, with the model to go back to. */
const quickModelSessions = new WeakMap<object, ChatModel>();

/**
 * A turn's model on a live session: a quick turn's model, then the chat's
 * own again on the next turn dispatched on it. The session's registry keeps
 * the chat's model throughout, so the session is never replaced for it; a
 * turn with no model of its own goes back to the one the quick turn left.
 */
export async function applyQuickTurnModel(
  session: { setModel(model: ChatModel): Promise<void> },
  turn: {
    readonly quick: ChatModel | undefined;
    readonly chat: ChatModel | undefined;
  },
): Promise<void> {
  const restore = quickModelSessions.get(session);
  if (turn.quick !== undefined) {
    if (restore === undefined && turn.chat !== undefined)
      quickModelSessions.set(session, turn.chat);
    await session.setModel(turn.quick);
    return;
  }
  if (restore === undefined) return;
  // Cleared only once restored, so a failed restore is retried next turn.
  await session.setModel(turn.chat ?? restore);
  quickModelSessions.delete(session);
}
