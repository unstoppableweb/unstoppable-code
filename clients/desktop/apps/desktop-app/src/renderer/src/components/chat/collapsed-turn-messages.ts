import {
  displayMessageHasVisual,
  visualOnlyDisplayMessage,
} from '@canopy/desktop-shared/lib/display-message-visual';
import { displayMessageHasSafetyDenial } from './safety-denial-placement';
import type { KeepsOwnRow } from './tool-step-groups';
import type { DisplayMessage } from './types';

export function collapsedTurnMessages(
  assistantMessages: readonly DisplayMessage[],
  retainedFinalMessages: DisplayMessage[],
  retainedQuestionIds: ReadonlySet<string>,
  keepsOwnRow?: KeepsOwnRow,
  keepsMessageId?: string | null,
): DisplayMessage[] {
  const keeps = (message: DisplayMessage): boolean =>
    isVoiceTurn(message) ||
    message.id === keepsMessageId ||
    keepsToolRow(message, keepsOwnRow);
  if (
    retainedQuestionIds.size === 0 &&
    !assistantMessages.some(displayMessageHasVisual) &&
    !assistantMessages.some(displayMessageHasSafetyDenial) &&
    !assistantMessages.some(keeps)
  ) {
    return retainedFinalMessages;
  }
  const finalIds = new Set(retainedFinalMessages.map((message) => message.id));
  return assistantMessages.flatMap((message) => {
    if (
      finalIds.has(message.id) ||
      isVoiceTurn(message) ||
      message.id === keepsMessageId
    )
      return [message];
    if (displayMessageHasVisual(message)) {
      const visual = visualOnlyDisplayMessage(message);
      if (
        !displayMessageHasSafetyDenial(message) &&
        !keepsToolRow(message, keepsOwnRow)
      )
        return [visual];
      return [
        {
          ...message,
          blocks: message.blocks.filter(
            (block) =>
              block.type === 'approval_safety_denied_info' ||
              (block.type === 'tool_use' && keepsOwnRow?.(block) === true) ||
              visual.blocks.includes(block),
          ),
        },
      ];
    }
    const blocks = message.blocks.filter(
      (block) =>
        block.type === 'approval_safety_denied_info' ||
        (block.type === 'text' &&
          block.asyncQuestion &&
          retainedQuestionIds.has(block.asyncQuestion.requestId)) ||
        (block.type === 'tool_use' && keepsOwnRow?.(block) === true),
    );
    if (blocks.length === 0) return [];
    return [
      blocks.length === message.blocks.length
        ? message
        : { ...message, blocks },
    ];
  });
}

export function keepsToolRow(
  message: DisplayMessage,
  keepsOwnRow: KeepsOwnRow | undefined,
): boolean {
  return (
    keepsOwnRow !== undefined &&
    message.blocks.some(
      (block) => block.type === 'tool_use' && keepsOwnRow(block),
    )
  );
}

function isVoiceTurn(message: DisplayMessage): boolean {
  return message.blocks.some((block) => block.type === 'voice_turn');
}
