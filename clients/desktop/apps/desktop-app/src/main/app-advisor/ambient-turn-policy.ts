import {
  ambientClaudeToolRefusal,
  ambientToolRefusal,
} from '@canopy/protocol/bots/ambient-turn-tools';
import { BRAND } from '@canopy/brand/current';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import type { AppAdvisorToolKey } from '@canopy/execution-engine/lib/app-advisor-tools';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';

export { isSlackAmbientMessageId };
export {
  AMBIENT_TURN_APPROVAL_DENIAL,
  AMBIENT_TURN_TOOL_REFUSAL,
  isAmbientTurnActionAllowed,
} from '@canopy/protocol/bots/ambient-turn-tools';

const BOT_TOOL_PREFIX =
  buildInjectedToolNamesForBrand(BRAND).appAdvisor.claudeNamespacePrefix;

export interface AmbientTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const ambientChats = new Set<string>();
const heldAmbientChats = new Map<string, number>();

function chatKey(chat: AmbientTurnChat): string {
  return `${chat.projectId}\u0000${chat.worktreeId}\u0000${chat.chatId}`;
}

export function recordOrchestratorTurn(
  chat: AmbientTurnChat,
  userMessageId: string,
  options: { readonly resumes?: boolean } = {},
): void {
  const key = chatKey(chat);
  if (isSlackAmbientMessageId(userMessageId)) {
    ambientChats.add(key);
    return;
  }
  if (options.resumes === true) return;
  ambientChats.delete(key);
}

export function holdAmbientTurn(chat: AmbientTurnChat): () => void {
  const key = chatKey(chat);
  heldAmbientChats.set(key, (heldAmbientChats.get(key) ?? 0) + 1);
  return () => {
    const left = (heldAmbientChats.get(key) ?? 1) - 1;
    if (left > 0) heldAmbientChats.set(key, left);
    else heldAmbientChats.delete(key);
  };
}

export function isAmbientTurnActive(
  chat: AmbientTurnChat,
  turnUserMessageId?: string,
): boolean {
  return (
    ambientChats.has(chatKey(chat)) ||
    heldAmbientChats.has(chatKey(chat)) ||
    isSlackAmbientMessageId(turnUserMessageId)
  );
}

export function ambientTurnToolRefusal(
  chat: AmbientTurnChat,
  key: AppAdvisorToolKey,
  rawArgs: unknown,
): string | null {
  return isAmbientTurnActive(chat) ? ambientToolRefusal(key, rawArgs) : null;
}

export function ambientTurnClaudeToolRefusal(
  chat: AmbientTurnChat,
  turnUserMessageId: string | undefined,
  toolName: string,
  toolInput: unknown,
): string | null {
  return isAmbientTurnActive(chat, turnUserMessageId)
    ? ambientClaudeToolRefusal(toolName, toolInput, BOT_TOOL_PREFIX)
    : null;
}

export function isLatestUserMessageAmbient(
  messages: readonly { readonly role: string; readonly id: string }[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') return isSlackAmbientMessageId(message.id);
  }
  return false;
}
