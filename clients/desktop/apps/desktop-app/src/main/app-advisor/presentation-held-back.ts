import { BRAND } from '@canopy/brand/current';
import {
  capturePresentationTurn,
  presentationTurnMayMove,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import type {
  AppAdvisorActionResponse,
  AppAdvisorWatcherDestination,
  WorktreeNeedsRepairEvent,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

const BACKGROUND_TURN_HELD_BACK_MESSAGE = `${BRAND.displayName} held this back because the person didn't start this turn (a watcher, a schedule or another chat did), so nothing on their screen changed. Tell them what you would have shown; they can open it themselves.`;

export interface PresentationDeferredResult {
  readonly deferred: true;
  readonly reason: 'background_turn';
  readonly message: string;
}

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

export function settingHeldBackNote(): {
  readonly applied: false;
  readonly heldBack: string;
} {
  return {
    applied: false,
    heldBack: BACKGROUND_TURN_SETTING_HELD_BACK_MESSAGE,
  };
}

export function presentationHeldBackNote(): {
  readonly opened: false;
  readonly heldBack: string;
} {
  return { opened: false, heldBack: BACKGROUND_TURN_HELD_BACK_MESSAGE };
}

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

export function questionPresentationFields(
  destination: AppAdvisorWatcherDestination,
): { presentation?: 'background' } {
  return botTurnMayMovePerson(destination)
    ? {}
    : { presentation: 'background' };
}

export function rendererWritePresentationFields(
  destination: AppAdvisorWatcherDestination,
): { presentation?: 'background' } {
  return botTurnMayMovePerson(destination)
    ? {}
    : { presentation: 'background' };
}

export function needsRepairEventFor(
  event: WorktreeNeedsRepairEvent,
  background: boolean,
): WorktreeNeedsRepairEvent {
  const stamped: WorktreeNeedsRepairEvent = { ...event };
  delete stamped.presentation;
  if (background) stamped.presentation = 'background';
  return stamped;
}

const BACKGROUND_TURN_NEEDS_PERSON_MESSAGE = `${BRAND.displayName} didn't do this because the person didn't start this turn (a watcher, a schedule or another chat did) and it would open something on their screen. Nothing changed. Tell them what you wanted to do; they can do it themselves or ask you from their own message.`;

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
