import {
  displayMessageHasVisual,
  visualOnlyDisplayMessage,
} from '@canopy/desktop-shared/lib/display-message-visual';
import { displayMessageHasSafetyDenial } from './safety-denial-placement';
import type { KeepsOwnRow } from './tool-step-groups';
import type { DisplayMessage } from './types';

/**
 * What a finished turn folded under its "Worked for" header still shows: its
 * final messages, and from the rest only what the person reads or acts on:
 * visuals, safety notices, questions waiting for an answer, voice mode turns
 * (CAN-8468), tool calls `keepsOwnRow` keeps (a Bot proposal that waits
 * for an answer, CAN-8163; a Bot's Decided row, CAN-10156), and the message
 * `keepsMessageId` names (an agent-sent steer being read aloud, which keeps
 * its Stop on screen).
 */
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
  // Keep the narrow final-message path when there are neither questions,
  // visuals, safety notices nor kept tool calls. The WeakMap predicate avoids
  // rescanning hidden blocks on updates.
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
      // A kept tool call beside the visual (a Decided row next to a
      // ShowVisual call) stays too.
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
    // A safety notice explains why the turn went the way it did, so it
    // stays visible when its denied tool row collapses away.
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

/**
 * Whether a message holds a tool call `keepsOwnRow` keeps. A folded turn
 * draws such a message in full, never as its visuals only, so the kept row
 * shows beside a visual.
 */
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

/**
 * A voice mode turn rides a `system` row after the agent's reply: what the
 * person said and the voice agent's answer are conversation, never work.
 */
function isVoiceTurn(message: DisplayMessage): boolean {
  return message.blocks.some((block) => block.type === 'voice_turn');
}
