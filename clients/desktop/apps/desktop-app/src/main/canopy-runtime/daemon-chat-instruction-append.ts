import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_INSTRUCTIONS_CLOSED,
  isUnknownKeyedWriteOutcome,
} from '@canopy/protocol/canopy-core';
import {
  assertPlanChangeAuthorized,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import { sendHeldPairedSettings } from './paired-settings-guard';

export interface AppendedChatInstruction {
  readonly id: string;
  readonly text: string;
}

interface AppendReply {
  readonly outcome: string;
  readonly reason?: string;
}

const outcomeUnknown = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  isUnknownKeyedWriteOutcome(error.payload);

export async function appendInstructionOnDaemon(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  instruction: AppendedChatInstruction,
  canCommit: ChatPairingCheck | undefined,
  send: (params: unknown) => Promise<AppendReply>,
): Promise<void> {
  const { projectId, worktreeId, chatId } = target;
  const commandId = `instruction-${randomUUID()}`;
  const command = {
    type: 'chat.patch_tab_settings' as const,
    tabId: chatId,
    patch: {},
    appendedSystemInstruction: instruction,
  };
  const append = async (
    pairedSettingsGuardId?: string,
  ): Promise<AppendReply> => {
    const params = {
      projectId,
      worktreeId,
      commandId,
      action: {
        ...command,
        ...(pairedSettingsGuardId !== undefined && { pairedSettingsGuardId }),
      },
      _meta: { idempotencyKey: commandId },
    };
    try {
      return await send(params);
    } catch (error) {
      if (!outcomeUnknown(error)) throw error;
      assertPlanChangeAuthorized(canCommit);
      return await send(params);
    }
  };
  assertPlanChangeAuthorized(canCommit);
  const { outcome, reason } = canCommit
    ? await sendHeldPairedSettings(
        { projectId, worktreeId, commandId, command },
        canCommit,
        append,
      )
    : await append();
  if (
    outcome === 'applied' ||
    outcome === 'already_applied' ||
    outcome === 'not_found' ||
    reason === CORE_CHAT_INSTRUCTIONS_CLOSED
  )
    return;
  assertPlanChangeAuthorized(canCommit);
  throw new Error(reason ?? 'The chat was not told about the imported plan.');
}
