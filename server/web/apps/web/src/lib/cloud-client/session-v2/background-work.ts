import {
  optionalBackgroundWorkSchema,
  type CloudBackgroundWork,
} from '@/lib/cloud/background-work-wire';
import type { CloudChatAgentWork } from '@canopy/app-state/core-cowork';
import type {
  ConversationChangedEvent,
  ConversationSnapshot,
} from '@/lib/cloud/conversation-v2-wire';
import type {
  ConversationBackgroundWorkState,
  ConversationV2State,
} from './types';

function sameWork(
  left: CloudBackgroundWork | null,
  right: CloudBackgroundWork | null,
): boolean {
  if (left === right) return true;
  return (
    left !== null &&
    right !== null &&
    left.liveTaskCount === right.liveTaskCount &&
    left.capExpiresAt === right.capExpiresAt &&
    left.warnAt === right.warnAt &&
    left.extendable === right.extendable
  );
}

function withState(
  state: ConversationV2State,
  next: ConversationBackgroundWorkState,
): ConversationV2State {
  const current = state.backgroundWork;
  if (
    current !== undefined &&
    current.cap === next.cap &&
    current.hold === next.hold &&
    current.holdPreview === next.holdPreview &&
    sameWork(current.work, next.work)
  )
    return state;
  return { ...state, backgroundWork: next };
}

/**
 * Background work from a fresh snapshot. Core reports the capabilities only
 * on snapshots, and omits the report while no background task is live.
 */
export function withSnapshotBackgroundWork(
  state: ConversationV2State,
  snapshot: ConversationSnapshot,
): ConversationV2State {
  return withState(state, {
    cap: snapshot.capabilities?.backgroundWorkCap === true,
    hold: snapshot.capabilities?.backgroundWorkHold === true,
    holdPreview: snapshot.capabilities?.backgroundWorkHoldPreview === true,
    work: snapshot.backgroundWork ?? null,
  });
}

/**
 * Background work after a change: a report replaces the last one, null ends
 * it, and a change without one keeps it.
 */
export function withChangedBackgroundWork(
  state: ConversationV2State,
  event: ConversationChangedEvent,
): ConversationV2State {
  if (event.backgroundWork === undefined || state.backgroundWork === undefined)
    return state;
  return withState(state, {
    ...state.backgroundWork,
    work: event.backgroundWork,
  });
}

/**
 * Whether the state shows a chat's agent work as the web core thread reported
 * it (CAN-6746). Background work is read as a snapshot's is, so a report the
 * store cannot fully read matches what it shows instead of reading again on
 * every batch; an unreported value reads as none.
 */
export function showsAgentWork(
  state: Pick<ConversationV2State, 'wakeParked' | 'backgroundWork'>,
  work: CloudChatAgentWork,
): boolean {
  const parked = state.wakeParked ?? null;
  return (
    (parked === null || work.wakeParked === null
      ? parked === work.wakeParked
      : parked.reason === work.wakeParked.reason &&
        parked.since === work.wakeParked.since) &&
    sameWork(
      state.backgroundWork?.work ?? null,
      optionalBackgroundWorkSchema.parse(work.backgroundWork) ?? null,
    )
  );
}
