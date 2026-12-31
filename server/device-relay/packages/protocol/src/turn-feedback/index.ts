export const TURN_FEEDBACK_RATINGS = ['up', 'down'] as const;

export type TurnFeedbackRating = (typeof TURN_FEEDBACK_RATINGS)[number];

export const TURN_FEEDBACK_REASONS = [
  'incorrect-or-didnt-work',
  'ignored-instructions',
  'changed-more-than-asked',
  'broke-something',
  'got-stuck',
  'missed-context',
  'unsafe-action',
  'other',
] as const;

export type TurnFeedbackReason = (typeof TURN_FEEDBACK_REASONS)[number];

export const MAX_TURN_FEEDBACK_COMMENT_LENGTH = 4000;

export const MAX_TURN_FEEDBACK_CLIENT_ID_LENGTH = 128;

export function isTurnFeedbackRating(
  value: unknown,
): value is TurnFeedbackRating {
  return (
    typeof value === 'string' &&
    TURN_FEEDBACK_RATINGS.some((rating) => rating === value)
  );
}

export function isTurnFeedbackReason(
  value: unknown,
): value is TurnFeedbackReason {
  return (
    typeof value === 'string' &&
    TURN_FEEDBACK_REASONS.some((reason) => reason === value)
  );
}

export interface TurnFeedbackContext {
  provider?: string;
  model?: string;
  eventType?: string;
  chatMode?: string;
  appVersion?: string;
  clientChatId?: string;
}

export interface TurnFeedbackRateRequest extends TurnFeedbackContext {
  clientUserMessageId: string;
  rating: TurnFeedbackRating;
}

export interface TurnFeedbackDetailRequest {
  reason?: TurnFeedbackReason;
  comment?: string;
}

export interface TurnFeedbackSummary {
  feedbackId: string;
  clientUserMessageId: string;
  rating: TurnFeedbackRating;
  reason?: TurnFeedbackReason;
  hasComment: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TurnFeedbackListResponse {
  feedback: TurnFeedbackSummary[];
}

export interface TurnFeedbackDetailRecord extends TurnFeedbackSummary {
  comment?: string;
  provider?: string;
  model?: string;
  eventType?: string;
  chatMode?: string;
  appVersion?: string;
  clientChatId?: string;
}
