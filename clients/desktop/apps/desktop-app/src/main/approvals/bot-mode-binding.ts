import {
  isBotModesEnabled,
  isBotModesShellEnabled,
} from '../bots/bot-modes-rollout';
import type { BotModeGateDeps } from '../app-advisor/bot-mode-gate';
import { turnDecides } from '../bots/bot-mode-origins';

export interface BotModeBindingContext {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly workspaceRoot: string;
  readonly chatTurn: boolean;
}

export function bindBotModeToolRefusal(
  ctx: BotModeBindingContext,
  deps?: BotModeGateDeps,
): (
  tool: string,
  input: unknown,
  toolUseId?: string,
) => Promise<string | null> | null {
  const chat = {
    projectId: ctx.projectId,
    worktreeId: ctx.worktreeId,
    chatId: ctx.chatId,
    chatTurn: ctx.chatTurn,
    cwd: ctx.workspaceRoot,
  };
  const decider = turnDecides(chat);
  if (decider === 'none') return () => null;
  const enforced = (): boolean => {
    try {
      return deps
        ? deps.isEnabled() && deps.isShellEnabled()
        : isBotModesEnabled() && isBotModesShellEnabled();
    } catch {
      return false;
    }
  };
  return (tool, input, toolUseId) => {
    if (decider !== 'bot' && !enforced()) return null;
    const call =
      toolUseId === undefined || toolUseId === ''
        ? chat
        : { ...chat, toolUseId };
    return import('../app-advisor/bot-mode-gate').then(
      (gate) => gate.botModeToolRefusal(call, tool, input, deps) ?? null,
    );
  };
}
