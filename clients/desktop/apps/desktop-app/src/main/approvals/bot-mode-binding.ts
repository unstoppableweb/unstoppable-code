import {
  isBotModesEnabled,
  isBotModesShellEnabled,
} from '../bots/bot-modes-rollout';
import type { BotModeGateDeps } from '../app-advisor/bot-mode-gate';
import { turnDecides } from '../bots/bot-mode-origins';

/** The chat an approval session was created for (CAN-10173 R8). */
export interface BotModeBindingContext {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  /** The session folder: the cwd the gate classifies file writes against. */
  readonly workspaceRoot: string;
  /** The session creator's declaration (CAN-10162 C4); see `turnDecides`. */
  readonly chatTurn: boolean;
}

/**
 * The per-call Bot mode check, bound once to the chat its approval session
 * was created for. A call's chat and folder are never anything the provider
 * or the model sends. For a session outside a Bot's project its creator
 * didn't declare a chat turn, or one outside a Bot's project with either
 * switch off, it returns null at once and loads nothing; a Bot's chat always
 * asks the gate (CAN-10525), imported on first use. The text never echoes
 * input.
 */
export function bindBotModeToolRefusal(
  ctx: BotModeBindingContext,
  deps?: BotModeGateDeps,
): (
  tool: string,
  input: unknown,
  toolUseId?: string,
) => Promise<string | null> | null {
  // The chat's ids let the gate read the Bots that started its turn
  // (CAN-10162 C3), as the Claude session's check does.
  const chat = {
    projectId: ctx.projectId,
    worktreeId: ctx.worktreeId,
    chatId: ctx.chatId,
    chatTurn: ctx.chatTurn,
    cwd: ctx.workspaceRoot,
  };
  // Decided once, from the creator's declaration (CAN-10162 C4).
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
    // A worktree chat too: the Bots that started its turn cap it (C4). A
    // Bot's chat always asks the gate, which keeps a held turn's floor with
    // a switch off (CAN-10525).
    if (decider !== 'bot' && !enforced()) return null;
    // With the harness's tool-use id a held call becomes an approval
    // request (CAN-10415); Codex passes one per request (CAN-10459).
    const call =
      toolUseId === undefined || toolUseId === ''
        ? chat
        : { ...chat, toolUseId };
    return import('../app-advisor/bot-mode-gate').then(
      (gate) => gate.botModeToolRefusal(call, tool, input, deps) ?? null,
    );
  };
}
