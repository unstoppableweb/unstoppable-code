import { BRAND } from '@canopy/brand/current';
import {
  capturePresentationTurn,
  presentationTurnMayMove,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import type {
  AppAdvisorActionResponse,
  AppAdvisorWatcherDestination,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

/**
 * CAN-10533: the result of a presentation action that a Bot turn the person
 * didn't start asked for, held back by `presentAppAdvisorAction`, and how
 * its callers recognise it. Kept free of window and IPC imports so every
 * caller can read it.
 */

const BACKGROUND_TURN_HELD_BACK_MESSAGE = `${BRAND.displayName} held this back because the person didn't start this turn (a watcher, a schedule or another chat did), so nothing on their screen changed. Tell them what you would have shown; they can open it themselves.`;

/** What a held-back presentation's response carries in `result`. */
export interface PresentationDeferredResult {
  readonly deferred: true;
  readonly reason: 'background_turn';
  readonly message: string;
}

/**
 * CAN-10533: a presentation action a background turn asked for, held back.
 * `ok`, since nothing failed; callers check {@link isPresentationDeferred}
 * before reading anything the window would have returned.
 */
export function presentationDeferredResponse(
  requestId: string,
): AppAdvisorActionResponse {
  const result: PresentationDeferredResult = {
    deferred: true,
    reason: 'background_turn',
    message: BACKGROUND_TURN_HELD_BACK_MESSAGE,
  };
  return { requestId, ok: true, result: { ...result } };
}

/** Whether a presentation response is a held-back action, not the window's answer. */
export function isPresentationDeferred(
  response: Pick<AppAdvisorActionResponse, 'ok' | 'result'>,
): boolean {
  const { result } = response;
  return (
    response.ok &&
    typeof result === 'object' &&
    result !== null &&
    !Array.isArray(result) &&
    result.deferred === true &&
    result.reason === 'background_turn'
  );
}

const BACKGROUND_TURN_SETTING_HELD_BACK_MESSAGE = `${BRAND.displayName} didn't change this setting because the person didn't start this turn (a watcher, a schedule or another chat did) and it can only be changed in their window. Tell them what you would have changed; they can change it themselves.`;

/**
 * What a window-applied setting write returns when it was held back: the
 * setting stays as it was.
 */
export function settingHeldBackNote(): {
  readonly applied: false;
  readonly heldBack: string;
} {
  return {
    applied: false,
    heldBack: BACKGROUND_TURN_SETTING_HELD_BACK_MESSAGE,
  };
}

/**
 * What a caller adds to its own result when the open that followed its
 * effect was held back: the effect stands, nothing was shown.
 */
export function presentationHeldBackNote(): {
  readonly opened: false;
  readonly heldBack: string;
} {
  return { opened: false, heldBack: BACKGROUND_TURN_HELD_BACK_MESSAGE };
}

/**
 * CAN-10533: whether the Bot or Orchestrator chat's current turn may move
 * the person, from the turn main recorded at its send (CAN-10531's one
 * rule). Other chats are not decided here: true.
 */
export function botTurnMayMovePerson(
  destination: AppAdvisorWatcherDestination,
): boolean {
  if (!isBotProjectId(destination.projectId)) return true;
  return presentationTurnMayMove(
    capturePresentationTurn({
      projectId: destination.projectId,
      worktreeId: destination.worktreeId,
      chatTabId: destination.chatId,
    })?.source,
  );
}

/**
 * CAN-10533: what main adds to a Bot chat's `ask_user_question` request: a
 * question from a turn the person didn't start waits in its chat.
 */
export function questionPresentationFields(
  destination: AppAdvisorWatcherDestination,
): { presentation?: 'background' } {
  return botTurnMayMovePerson(destination)
    ? {}
    : { presentation: 'background' };
}

/**
 * CAN-10546: what main adds to a Bot chat's renderer `dispatch_action`
 * request: a legacy write from a turn the person didn't start runs without
 * its select, navigate or activate step. Read when the request is built.
 */
export function rendererWritePresentationFields(
  destination: AppAdvisorWatcherDestination,
): { presentation?: 'background' } {
  return botTurnMayMovePerson(destination)
    ? {}
    : { presentation: 'background' };
}

const BACKGROUND_TURN_NEEDS_PERSON_MESSAGE = `${BRAND.displayName} didn't do this because the person didn't start this turn (a watcher, a schedule or another chat did) and it would open something on their screen. Nothing changed. Tell them what you wanted to do; they can do it themselves or ask you from their own message.`;

/**
 * CAN-10546: the refusal for an action that can't run without moving the
 * person (a system browser open), from a turn they didn't start. Its text
 * never echoes the action's input.
 */
export function backgroundTurnNeedsPersonResponse(
  requestId: string,
): AppAdvisorActionResponse {
  return {
    requestId,
    ok: false,
    error: {
      code: 'surface_unavailable',
      message: BACKGROUND_TURN_NEEDS_PERSON_MESSAGE,
      retryable: false,
    },
  };
}
