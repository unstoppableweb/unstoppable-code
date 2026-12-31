import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { VoiceBridgeIdentity } from '@canopy/protocol/canopy-core';
import { readPersistedChatDispatchMetadata } from '../lib/chat-tabs-reader';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';
import {
  hasPersistentEffort,
  LegacyEffortRefusal,
} from '../remote-control/host/persistent-effort-compatibility';
import {
  assertDaemonHoldsInstructions,
  assertOpeningFiles,
} from '../services/main-hosted-send-checks';
import type { BotTurnSelection } from './bot-turn-selection';

export const DEVICE_ACCESS_LOST =
  "This device no longer has access to this computer, so the Bot didn't get its message.";

export class BotDeviceSendRefusedError extends Error {
  readonly code = 'background_service_unavailable';
  declare readonly cause?: unknown;

  constructor(
    message: string,
    readonly saved: boolean,
    cause: unknown,
  ) {
    super(message);
    this.name = 'BotDeviceSendRefusedError';
    this.cause = cause;
  }
}

export async function assertDeviceMayOpen(
  request: ChatSendMessageRequest,
  selection: BotTurnSelection,
  bridge: VoiceBridgeIdentity,
): Promise<void> {
  if (
    request.legacyCodexEffort &&
    (hasPersistentEffort({
      thinkingLevel: selection.thinkingLevel,
      modelConfig: selection.modelConfig,
    }) ||
      hasPersistentEffort(
        await readPersistedChatDispatchMetadata(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
      ))
  )
    throw new LegacyEffortRefusal();
  assertOpeningFiles(request);
  await assertDaemonHoldsInstructions(request, bridge);
}

export function asDeviceOpening(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const { sendWhileRunning: _way, steerTurnId: _turn, ...opening } = request;
  void _way;
  void _turn;
  return opening;
}

export function deviceSaveRefusal(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.payload.kind === 'capability_unavailable'
    ? new BotDeviceSendRefusedError(error.payload.message, false, error)
    : error;
}

export function deviceSendRefusal(
  error: unknown,
  { saved, allowed }: { readonly saved: boolean; readonly allowed: boolean },
): unknown {
  const refused =
    error instanceof WorkflowChatSendRefusedError ||
    (error instanceof CanopyOperationError &&
      error.payload.code === 'core.chat.turn.launch.refused');
  if (!refused) return error;
  return new BotDeviceSendRefusedError(
    allowed ? error.message : DEVICE_ACCESS_LOST,
    saved,
    error,
  );
}
