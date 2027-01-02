import {
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG,
  AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
  AI_CREDITS_PROXY_ERROR_MARKER,
  AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE,
  type CanopyProxyError,
} from '@canopy/protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildRestoredProxyFailureBody(failure: CanopyProxyError): string {
  const message =
    failure.message ??
    (failure.code === 'no_billing_source'
      ? AI_CREDITS_NO_BILLING_SOURCE_MESSAGE
      : failure.code === 'work_owner_not_member'
        ? AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE
        : null);
  return JSON.stringify({
    error: {
      canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER,
      code: failure.code,
      ...(failure.reason ? { reason: failure.reason } : {}),
      ...(failure.correlationId
        ? { correlation_id: failure.correlationId }
        : {}),
      ...(message === null ? {} : { message }),
    },
  });
}

function withRestoredProxyFailureText(
  event: Record<string, unknown>,
  failure: CanopyProxyError,
): Record<string, unknown> {
  const restored = buildRestoredProxyFailureBody(failure);
  return {
    ...event,
    ...(typeof event.message === 'string' ? { message: restored } : {}),
    ...(isRecord(event.error)
      ? { error: { ...event.error, message: restored } }
      : {}),
  };
}

export function withProxyFailureRestored(
  data: unknown,
  failure: CanopyProxyError,
  projection?: 'claude',
): unknown {
  if (!isRecord(data)) return data;
  const flag =
    failure.code === 'no_billing_source'
      ? { [AI_CREDITS_NO_BILLING_SOURCE_EVENT_FLAG]: true }
      : {};
  if (data.type === 'codex' && isRecord(data.event)) {
    return {
      ...data,
      event: {
        ...withRestoredProxyFailureText(data.event, failure),
        ...flag,
      },
    };
  }
  return {
    ...withRestoredProxyFailureText(data, failure),
    ...(projection === 'claude' ? claudeFailureText(data, failure) : {}),
    ...flag,
  };
}

function claudeFailureText(
  event: Record<string, unknown>,
  failure: CanopyProxyError,
): Record<string, unknown> {
  const restored = buildRestoredProxyFailureBody(failure);
  const message = isRecord(event.message) ? event.message : undefined;
  const content: unknown[] | undefined = Array.isArray(message?.content)
    ? message.content
    : undefined;
  const errors: unknown[] | undefined = Array.isArray(event.errors)
    ? event.errors
    : undefined;
  const projectedContent = content?.map((block): unknown =>
    isRecord(block) &&
    block.type === 'text' &&
    typeof block.text === 'string' &&
    block.text.trim()
      ? { ...block, text: restored }
      : block,
  );
  const needsMessageContent =
    event.type === 'assistant' ||
    (event.type === 'error' && typeof event.error !== 'string');
  const hasErrorText = projectedContent?.some(
    (block) =>
      isRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim(),
  );
  return {
    ...(event.type === 'result' ? { result: restored } : {}),
    ...(typeof event.error === 'string' && event.type === 'error'
      ? { error: restored }
      : {}),
    ...(errors
      ? {
          errors: errors.map((error) =>
            typeof error === 'string' ? restored : error,
          ),
        }
      : {}),
    ...(content || needsMessageContent
      ? {
          message: {
            ...message,
            content: [
              ...(projectedContent ?? []),
              ...(!hasErrorText && needsMessageContent
                ? [{ type: 'text', text: restored }]
                : []),
            ],
          },
        }
      : {}),
  };
}
