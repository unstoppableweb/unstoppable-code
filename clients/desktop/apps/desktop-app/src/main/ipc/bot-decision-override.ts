/**
 * Override on a Bot's "Decided" row (CAN-10156): the person's click records
 * one Override for one RecordDecision call, in that chat's history.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows; the channel is `blocked` for Remote Control and no agent
 *   action, tool or CLI command maps to it. Only the person overrides.
 * - The request names the chat and the call only. Main reads the call from
 *   the chat's history, and the call's own `undoable` decides the kind.
 * - Main-owned chat commit: the check and the append run in one chat-state
 *   transaction over the full transcript, serialized with every other
 *   writer, so a second click, window or retry finds the first Override and
 *   writes nothing (`already`). The message ID is fixed per call.
 * - Nothing is undone here: the renderer then sends the person's follow-up,
 *   and the Bot acts through its normal, mode-gated actions.
 * - Bots or Bot modes off: nothing is read or written.
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { getCanonicalAppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  botDecisionOverrideKind,
  botDecisionOverrideLabel,
  botDecisionOverrideMessageId,
  parseBotDecisionToolInput,
  readBotDecisionOverrideMarker,
  type BotDecisionOverrideKind,
  type BotDecisionOverrideResult,
} from '@canopy/desktop-shared/lib/bot-decisions';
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

/** What a chat's history says about one RecordDecision call. */
export function readBotDecisionOverrideState(
  messages: readonly PersistedChatMessage[],
  toolUseId: string,
): {
  readonly decisionKind: BotDecisionOverrideKind | null;
  readonly existing: BotDecisionOverrideKind | null;
} {
  let decisionKind: BotDecisionOverrideKind | null = null;
  let recorded = false;
  let succeeded = false;
  let existing: BotDecisionOverrideKind | null = null;
  for (const message of messages) {
    for (const block of message.blocks) {
      if (
        block.type === 'tool_use' &&
        block.toolUseId === toolUseId &&
        block.inputRef === undefined &&
        getCanonicalAppAdvisorToolKey(block.toolName) === 'record_decision'
      ) {
        const decision = parseBotDecisionToolInput(block.input);
        if (decision) {
          recorded = true;
          decisionKind = botDecisionOverrideKind(decision);
        }
      } else if (
        block.type === 'tool_result' &&
        block.toolUseId === toolUseId &&
        !block.isError
      ) {
        succeeded = true;
      } else if (
        message.role === 'system' &&
        block.type === 'text' &&
        existing === null
      ) {
        const marker = readBotDecisionOverrideMarker(block.botDecisionOverride);
        if (marker?.toolUseId === toolUseId) existing = marker.kind;
      }
    }
  }
  return {
    decisionKind: recorded && succeeded ? decisionKind : null,
    existing,
  };
}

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
    const { toolUseId } = parsed.data;
    const messageId = botDecisionOverrideMessageId(toolUseId);
    let result: BotDecisionOverrideResult = { status: 'not-found' };
    const { chatFound } = await dependencies.updateChat(
      parsed.data,
      (messages) => {
        const state = readBotDecisionOverrideState(messages, toolUseId);
        if (state.existing !== null) {
          result = { status: 'already', kind: state.existing };
          return null;
        }
        if (state.decisionKind === null) {
          result = { status: 'not-found' };
          return null;
        }
        const kind = state.decisionKind;
        result = { status: 'recorded', kind };
        const timestamp = (dependencies.now ?? Date.now)();
        return {
          id: messageId,
          role: 'system',
          timestamp,
          blocks: [
            {
              type: 'text',
              text: botDecisionOverrideLabel(kind),
              verbatim: true,
              botDecisionOverride: { toolUseId, kind },
            },
          ],
        };
      },
    );
    return chatFound ? result : { status: 'not-found' };
  };
}

export function registerBotDecisionOverrideHandler(
  dependencies: Omit<BotDecisionOverrideDependencies, 'updateChat'>,
): void {
  const handler = createBotDecisionOverrideHandler({
    ...dependencies,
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
