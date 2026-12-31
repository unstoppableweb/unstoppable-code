import { randomUUID } from 'node:crypto';
import type {
  AppAdvisorRendererToolRequest,
  AppAdvisorRendererToolResponse,
} from '@canopy/desktop-shared/types';
import { isRecord } from '../lib/type-guards';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  BOT_HELD_BRIEF_MESSAGE,
  holdBotTaskMessage,
} from '../bots/bot-work-limit';
import { hasHeldMessage, listHeldStarts } from '../bots/bot-held-starts';

/** S2b R21: a held link create whose prompt couldn't be held. */
export const HELD_LINK_PROMPT_UNHELD_MESSAGE =
  "Created the worktree and its chat, but the prompt couldn't be held for a free slot. Send it into that chat with projects.send_message.";

/**
 * CAN-10290 S2b R20/R21: holds the prompt of a Bot's `create_from_link` that
 * waits at its work limit, as its task's first message, from `request`,
 * main's own record of the relay (undefined when the answering window isn't
 * the one it was delivered to). The window's text is used only when it is
 * the recorded prompt plus appended context. The answer never carries
 * `heldPrompt`: it says `held`, or asks the Bot to send the prompt itself.
 * Never rejects.
 */
export async function holdRelayedLinkPrompt(
  request: AppAdvisorRendererToolRequest | undefined,
  response: AppAdvisorRendererToolResponse,
): Promise<AppAdvisorRendererToolResponse> {
  if (!isRecord(response.result) || !('heldPrompt' in response.result))
    return response;
  const { heldPrompt, ...result } = response.result;
  const unheld: AppAdvisorRendererToolResponse = {
    ...response,
    ok: false,
    result,
    error: {
      code: 'execution_failed',
      message: HELD_LINK_PROMPT_UNHELD_MESSAGE,
      retryable: false,
    },
  };
  const action =
    request?.kind === 'dispatch_action' ? request.action : undefined;
  const prompt =
    action?.type === 'worktree.create_from_link' ? action.prompt : undefined;
  const { workspaceId, worktreeId, chatId } = result;
  if (
    request?.kind !== 'dispatch_action' ||
    !response.ok ||
    !prompt ||
    request.originProjectId === undefined ||
    request.originChatTabId === undefined ||
    typeof workspaceId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string' ||
    !isRecord(heldPrompt) ||
    typeof heldPrompt.revision !== 'number'
  )
    return unheld;
  const offered = heldPrompt.text;
  const text =
    typeof offered === 'string' &&
    (offered === prompt || offered.startsWith(`${prompt}\n`))
      ? offered
      : prompt;
  if (!text.trim()) return unheld;
  const source = {
    projectId: request.originProjectId,
    worktreeId: request.originWorktreeId,
    chatId: request.originChatTabId,
  };
  const outcome = await holdBotTaskMessage(
    workspaceId,
    worktreeId,
    async () => ({
      source,
      chatId,
      text,
      commandId: randomUUID(),
      userMessageId: randomUUID(),
      botModeOrigins: await (
        await import('../agent-messaging/sender-context')
      ).sendingTurnBotModeOrigins(source),
      queueForSetup: true as const,
    }),
    heldPrompt.revision,
  ).catch((error: unknown) => {
    logMainProcessWarn("[bot-held-starts] A link's prompt wasn't held:", error);
    return undefined;
  });
  // A write whose outcome was unknown may still have landed: read it back.
  const held =
    outcome === 'held' ||
    (await listHeldStarts().then(
      (rows) =>
        rows.some(
          (row) =>
            row.projectId === workspaceId &&
            row.taskId === worktreeId &&
            hasHeldMessage(row) &&
            row.chatId === chatId &&
            row.text === text,
        ),
      () => false,
    ));
  if (!held) return unheld;
  return {
    ...response,
    result: {
      ...result,
      held: { reason: 'bot_work_limit', message: BOT_HELD_BRIEF_MESSAGE },
    },
  };
}
