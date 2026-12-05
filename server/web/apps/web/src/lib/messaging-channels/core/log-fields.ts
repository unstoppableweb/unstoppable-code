/**
 * An error's name and string `code` (a Prisma P-code or a SQLSTATE), for a
 * log line. Never the message: a Prisma message can quote the failed call's
 * arguments, and a channel's could carry what the person wrote. Shared by the
 * channel core and the Slack bot (`lib/slack/response.ts` re-exports it), so
 * log queries match across channels (CAN-9039).
 */
export function errorLogFields(error: unknown): {
  errorName?: string;
  errorCode?: string;
} {
  const code: unknown =
    error !== null && typeof error === 'object'
      ? Reflect.get(error, 'code')
      : undefined;
  return {
    ...(error instanceof Error ? { errorName: error.name } : {}),
    ...(typeof code === 'string' ? { errorCode: code } : {}),
  };
}
