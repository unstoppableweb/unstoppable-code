/**
 * Override on a Bot's "Decided" row (CAN-10156): the person's click records
 * one Override for one RecordDecision call, in that chat's history.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; the channel is `blocked` for Remote Control and no agent
 *   action, tool or CLI command maps to it. Only the person overrides.
 * - The request names the chat and the call only. Main reads the call from
 *   the chat's history, and the call's own `undoable` decides the kind.
 * - One chat commit: the check and the append run in one chat-state
 *   transaction over the full transcript, serialized with every other
 *   writer, so a second click, window or retry finds the first Override and
 *   writes nothing (`already`). The message ID is fixed per call. Under the
 *   daemon route (CAN-9199 L2-2) the daemon chat host runs that transaction
 *   (`core.chat.botDecision.override`) and main writes nothing; otherwise
 *   main's chat state runs it.
 * - Nothing is undone here: the renderer then sends the person's follow-up,
 *   and the Bot acts through its normal, mode-gated actions.
 * - Bots or Bot modes off: nothing is read or written.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import {
  planBotDecisionOverride,
  type BotDecisionOverrideResult,
} from '@canopy/desktop-shared/lib/bot-decisions';
import { overrideBotDecisionOnDaemon } from '../canopy-runtime/daemon-chat-bot-decision-route';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

/** Whether `value` passes the shared IPC ID validator. */
function isValidId(value: string): boolean {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

const idSchema = z.string().min(1).max(256).refine(isValidId);

const requestSchema = z.strictObject({
  projectId: idSchema,
  worktreeId: idSchema,
  chatId: idSchema,
  // Provider call IDs (`toolu_…`, `codex-…`) are not app IDs; bounded only.
  toolUseId: z.string().min(1).max(256),
});

export type BotDecisionOverrideRequest = z.infer<typeof requestSchema>;

export interface BotDecisionOverrideDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  /** True while both the `bots` experiment and the Bot modes switch are on. */
  isEnabled: () => boolean;
  /** The chat-state transaction; `update` returns `null` to write nothing. */
  updateChat: (
    request: BotDecisionOverrideRequest,
    update: (
      messages: readonly PersistedChatMessage[],
    ) => PersistedChatMessage | null,
  ) => Promise<{ chatFound: boolean }>;
  now?: () => number;
  /** The daemon route's answer, or `null` to run main's transaction. */
  daemon?: (
    request: BotDecisionOverrideRequest,
  ) => Promise<BotDecisionOverrideResult | null>;
}

export function createBotDecisionOverrideHandler(
  dependencies: BotDecisionOverrideDependencies,
): (
  event: IpcMainInvokeEvent,
  request: unknown,
) => Promise<BotDecisionOverrideResult> {
  return async (event, request) => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('Overrides are made only in this computer’s app window.');
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid override request.');
    if (!dependencies.isEnabled()) return { status: 'unavailable' };
    if (!isBotProjectId(parsed.data.projectId)) return { status: 'not-found' };
    // CAN-9199 L2-2: under the daemon route the daemon chat host commits
    // the Override in its own transaction; main writes nothing.
    const routed = await dependencies.daemon?.(parsed.data);
    if (routed) return routed;
    const { toolUseId } = parsed.data;
    let result: BotDecisionOverrideResult = { status: 'not-found' };
    const { chatFound } = await dependencies.updateChat(
      parsed.data,
      (messages) => {
        const plan = planBotDecisionOverride(
          messages,
          toolUseId,
          (dependencies.now ?? Date.now)(),
        );
        result = plan.result;
        return plan.message;
      },
    );
    return chatFound ? result : { status: 'not-found' };
  };
}

export function registerBotDecisionOverrideHandler(
  dependencies: Omit<BotDecisionOverrideDependencies, 'updateChat' | 'daemon'>,
): void {
  const handler = createBotDecisionOverrideHandler({
    ...dependencies,
    daemon: (request) => overrideBotDecisionOnDaemon(request),
    // No mutation ID: the scan in the transaction is the idempotency check,
    // and a recorded ID would skip it and answer a repeat as not found.
    async updateChat(request, update) {
      const { getChatStateService } =
        await import('../services/chat-state-service');
      let chatFound = false;
      await getChatStateService().updateCompatibilityTab(
        { projectId: request.projectId, worktreeId: request.worktreeId },
        request.chatId,
        (tab) => {
          chatFound = true;
          const message = update(tab.messages);
          return message
            ? { ...tab, messages: [...tab.messages, message] }
            : null;
        },
      );
      return { chatFound };
    },
  });
  registerIpcHandler<[unknown], BotDecisionOverrideResult>(
    IPC_CHANNELS.botDecisionOverride,
    handler,
  );
}
