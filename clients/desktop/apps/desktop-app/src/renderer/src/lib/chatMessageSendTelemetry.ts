import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from './cowork';

const OPERATION_NAME = 'canopy.chat_message_send';

export type ChatMessageSendSurface =
  | 'home'
  | 'worktree_chat'
  | 'standalone_chat'
  | 'app_advisor';

export const HOME_COMPOSER_KEY = 'home';

const composersWithSuggestedPrompt = new Set<string>();

export function chatMessageSendSurfaceForProject(
  projectId: string,
): Exclude<ChatMessageSendSurface, 'home'> | null {
  if (projectId === PIPELINE_EDITOR_PROJECT_ID) return null;
  if (isBotProjectId(projectId)) return 'app_advisor';
  return isCoworkChatTarget(projectId) ? 'standalone_chat' : 'worktree_chat';
}

export function markSuggestedPromptInserted(composerKey: string): void {
  composersWithSuggestedPrompt.add(composerKey);
}

export function trackChatMessageSend(input: {
  surface: ChatMessageSendSurface;
  composerKey: string | undefined;
  provider?: string;
  model?: string;
  isAutoModel?: boolean;
  isAiCreditsBilled: boolean;
  isPlanMode: boolean;
}): void {
  const provider = input.isAutoModel ? undefined : input.provider;
  const model = input.isAutoModel ? 'auto' : input.model;
  const isSuggestedPrompt =
    input.composerKey !== undefined &&
    composersWithSuggestedPrompt.delete(input.composerKey);
  const context = {
    chat_surface: input.surface,
    composer_mode: input.isPlanMode ? 'plan' : 'default',
    is_suggested_prompt: isSuggestedPrompt,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    is_ai_credits_billed: input.isAiCreditsBilled,
  };
  try {
    startClientOperation(OPERATION_NAME, { context });
    succeedClientOperation(OPERATION_NAME, { context });
  } catch {}
}

export function trackChatComposerSend(input: {
  target: { projectId: string; chatId: string } | undefined;
  provider?: string;
  model?: string;
  isAutoModel?: boolean;
  isAiCreditsBilled: boolean;
  isPlanMode: boolean;
}): void {
  const { target, ...send } = input;
  if (!target) return;
  const surface = chatMessageSendSurfaceForProject(target.projectId);
  if (!surface) return;
  trackChatMessageSend({ surface, composerKey: target.chatId, ...send });
}
