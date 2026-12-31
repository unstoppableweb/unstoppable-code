import {
  MAX_TURN_FEEDBACK_CLIENT_ID_LENGTH,
  MAX_TURN_FEEDBACK_COMMENT_LENGTH,
  isTurnFeedbackRating,
  isTurnFeedbackReason,
  type TurnFeedbackRating,
  type TurnFeedbackReason,
} from '@canopy/protocol/turn-feedback';
import {
  TELEMETRY_CHAT_MODES,
  TELEMETRY_EVENT_TYPES,
  TELEMETRY_PROVIDERS,
  type TelemetryChatMode,
  type TelemetryEventType,
  type TelemetryProvider,
} from '@canopy/protocol/telemetry';

const MAX_MODEL_LENGTH = 256;
const MAX_APP_VERSION_LENGTH = 64;

export type ContractResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export interface ParsedTurnFeedbackRate {
  clientUserMessageId: string;
  clientChatId?: string;
  rating: TurnFeedbackRating;
  provider?: TelemetryProvider;
  model?: string;
  eventType?: TelemetryEventType;
  chatMode?: TelemetryChatMode;
  appVersion?: string;
}

export interface ParsedTurnFeedbackDetail {
  reason?: TurnFeedbackReason;
  comment?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBoundedString(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return undefined;
  }
  return trimmed;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  return allowed.find((candidate) => candidate === value);
}

export function normalizeTurnFeedbackComment(
  value: unknown,
): ContractResult<string | undefined> {
  if (value === undefined || value === null) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: 'comment must be a string' };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_TURN_FEEDBACK_COMMENT_LENGTH) {
    return {
      ok: false,
      error: `comment must be ${MAX_TURN_FEEDBACK_COMMENT_LENGTH} characters or fewer`,
    };
  }
  return { ok: true, value: trimmed };
}

export function parseTurnFeedbackRateRequest(
  body: unknown,
): ContractResult<ParsedTurnFeedbackRate> {
  if (!isRecord(body)) {
    return { ok: false, error: 'request body must be an object' };
  }

  const clientUserMessageId = readBoundedString(
    body.clientUserMessageId,
    MAX_TURN_FEEDBACK_CLIENT_ID_LENGTH,
  );
  if (clientUserMessageId === undefined) {
    return {
      ok: false,
      error: `clientUserMessageId is required and must be 1-${MAX_TURN_FEEDBACK_CLIENT_ID_LENGTH} characters`,
    };
  }

  if (!isTurnFeedbackRating(body.rating)) {
    return { ok: false, error: "rating must be 'up' or 'down'" };
  }

  const clientChatId = readBoundedString(
    body.clientChatId,
    MAX_TURN_FEEDBACK_CLIENT_ID_LENGTH,
  );
  const provider = readEnum(body.provider, TELEMETRY_PROVIDERS);
  const eventType = readEnum(body.eventType, TELEMETRY_EVENT_TYPES);
  const chatMode = readEnum(body.chatMode, TELEMETRY_CHAT_MODES);
  const model = readBoundedString(body.model, MAX_MODEL_LENGTH);
  const appVersion = readBoundedString(body.appVersion, MAX_APP_VERSION_LENGTH);

  return {
    ok: true,
    value: {
      clientUserMessageId,
      rating: body.rating,
      ...(clientChatId === undefined ? {} : { clientChatId }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(eventType === undefined ? {} : { eventType }),
      ...(chatMode === undefined ? {} : { chatMode }),
      ...(appVersion === undefined ? {} : { appVersion }),
    },
  };
}

export function parseTurnFeedbackDetailRequest(
  body: unknown,
): ContractResult<ParsedTurnFeedbackDetail> {
  if (!isRecord(body)) {
    return { ok: false, error: 'request body must be an object' };
  }

  let reason: TurnFeedbackReason | undefined;
  if (body.reason !== undefined && body.reason !== null) {
    if (!isTurnFeedbackReason(body.reason)) {
      return { ok: false, error: 'reason is not a recognized value' };
    }
    reason = body.reason;
  }

  const comment = normalizeTurnFeedbackComment(body.comment);
  if (!comment.ok) {
    return { ok: false, error: comment.error };
  }

  if (reason === undefined && comment.value === undefined) {
    return { ok: false, error: 'reason or comment is required' };
  }

  return {
    ok: true,
    value: {
      ...(reason === undefined ? {} : { reason }),
      ...(comment.value === undefined ? {} : { comment: comment.value }),
    },
  };
}
