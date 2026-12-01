// ---------------------------------------------------------------------------
// Reading fields from Slack Web API responses, which arrive as `unknown` JSON.
// ---------------------------------------------------------------------------

/** `value[field]` when `value` is an object, else `undefined` (`null` included). */
export function readField(value: unknown, field: string): unknown {
  return value !== null && typeof value === 'object'
    ? Reflect.get(value, field)
    : undefined;
}

/**
 * An error's name and string `code`, for a log line. Never the message: a
 * Prisma message can quote the failed call's arguments.
 */
export function errorLogFields(error: unknown): {
  errorName?: string;
  errorCode?: string;
} {
  const code = readField(error, 'code');
  return {
    ...(error instanceof Error ? { errorName: error.name } : {}),
    ...(typeof code === 'string' ? { errorCode: code } : {}),
  };
}
