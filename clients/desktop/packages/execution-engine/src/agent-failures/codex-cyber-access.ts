function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCodexCyberAccessProgramFailure(eventData: unknown): boolean {
  if (
    !isRecord(eventData) ||
    eventData.type !== 'codex' ||
    !isRecord(eventData.event) ||
    eventData.event.type !== 'turn.failed'
  ) {
    return false;
  }
  const error = eventData.event.error;
  if (
    !isRecord(error) ||
    typeof error.message !== 'string' ||
    error.message.length > 4_096 ||
    (error.codexErrorInfo !== undefined && error.codexErrorInfo !== 'other')
  ) {
    return false;
  }
  try {
    const body: unknown = JSON.parse(error.message);
    return (
      isRecord(body) &&
      body.type === 'error' &&
      body.status === 400 &&
      isRecord(body.error) &&
      body.error.type === 'invalid_request_error' &&
      body.error.code === 'unsupported_parameter' &&
      body.error.param === 'access_programs.cyber' &&
      body.error.message ===
        'The access_programs parameter is not enabled for this organization.'
    );
  } catch {
    return false;
  }
}
