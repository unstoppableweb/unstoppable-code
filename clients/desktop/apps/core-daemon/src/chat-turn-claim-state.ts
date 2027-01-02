import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';

const STEER_CLAIM = 'steer-claim:';

export const steerClaimStop = (attemptId: string): string =>
  `${STEER_CLAIM}${attemptId}`;

export const isSteerClaimStop = (stopRequestId: string | undefined): boolean =>
  stopRequestId?.startsWith(STEER_CLAIM) === true;

type Attempt = Pick<ChatTurnLaunchAttemptRecord, 'state' | 'reason' | 'claim'>;

export const workerMayHaveIt = ({ state, reason, claim }: Attempt): boolean =>
  state === 'rejected' &&
  reason === 'delivery_unconfirmed' &&
  claim !== undefined &&
  claim.consuming !== false;

export const claimStateNamed = (attempt: Attempt): Attempt['state'] =>
  workerMayHaveIt(attempt) ? 'accept_failed' : attempt.state;
