import type { CodexSpeed } from '@canopy/protocol/codex-speed';
import {
  THINKING_LEVELS,
  type StandardThinkingLevel,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';

const QUICK_TURN_THINKING: StandardThinkingLevel = 'low';

const QUICK_TURN_MODELS: Readonly<Record<string, readonly string[]>> = {
  claude: ['haiku'],
  codex: ['gpt-6-luna', 'gpt-6.1-terra'],
};

const ALREADY_QUICK = /haiku|luna|spark/u;

export function quickTurnThinkingLevel(
  chat: ThinkingLevel,
): StandardThinkingLevel {
  return chat !== 'persistent' &&
    THINKING_LEVELS.indexOf(chat) < THINKING_LEVELS.indexOf(QUICK_TURN_THINKING)
    ? chat
    : QUICK_TURN_THINKING;
}

export function quickTurnSpeed(speed: CodexSpeed): CodexSpeed {
  return speed === 'ultrafast' ? 'ultrafast' : 'fast';
}

export interface QuickTurnCatalog {
  readonly resolveAlias: (model: string) => string;
  readonly contextWindow: (model: string) => number | undefined;
}

export function quickTurnModelOf(
  model: string,
  harness: string,
  { resolveAlias, contextWindow }: QuickTurnCatalog,
): string | undefined {
  const candidates = QUICK_TURN_MODELS[harness];
  if (!candidates) return undefined;
  const resolved = resolveAlias(model);
  if (ALREADY_QUICK.test(resolved)) return undefined;
  const window = contextWindow(model);
  if (window === undefined) return undefined;
  return candidates.find((candidate) => {
    if (resolveAlias(candidate) === resolved) return false;
    const fits = contextWindow(candidate);
    return fits !== undefined && fits >= window;
  });
}

const quickThinkingSessions = new WeakSet<object>();
const quickModelSessions = new WeakMap<object, string>();

export const hasQuickTurnSettings = (session: object): boolean =>
  quickThinkingSessions.has(session) || quickModelSessions.has(session);

export async function applyQuickTurnThinking<Level extends ThinkingLevel>(
  session: { setThinkingLevel(level: Level): Promise<void> },
  quick: boolean,
  levels: { readonly turn: Level; readonly chat: Level },
): Promise<void> {
  if (quick) {
    quickThinkingSessions.add(session);
    await session.setThinkingLevel(levels.turn);
    return;
  }
  if (!quickThinkingSessions.has(session)) return;
  await session.setThinkingLevel(levels.chat);
  quickThinkingSessions.delete(session);
}

export async function applyQuickTurnModel(
  session: { setModel(model: string): Promise<void> },
  turn: {
    readonly quick: string | undefined;
    readonly chat: string | undefined;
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
  await session.setModel(turn.chat ?? restore);
  quickModelSessions.delete(session);
}

const RAN_MODELS_MAX = 256;
const ranModels = new Map<string, string>();

export function noteQuickTurnModel(turnRunId: string, model: string): void {
  ranModels.set(turnRunId, model);
  for (const oldest of ranModels.keys()) {
    if (ranModels.size <= RAN_MODELS_MAX) break;
    ranModels.delete(oldest);
  }
}

export const quickTurnModelRun = (turnRunId: string): string | undefined =>
  ranModels.get(turnRunId);
