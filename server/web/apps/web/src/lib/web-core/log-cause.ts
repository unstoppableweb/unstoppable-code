import { safeErrorMeta } from '@canopy/backend-logging';

const PRISMA_ERROR_NAME = /^PrismaClient[A-Za-z]*Error$/;

/** Levels of a cause chain kept: the error and up to two causes below it. */
const MAX_CAUSE_LEVELS = 3;

/**
 * The log field for the caught error behind a web-core refusal or a failed
 * supervisor action (CAN-7125). A Prisma error goes to the logger whole: the
 * sanitizer reduces it to a message-free summary (class, code, model,
 * operation, stack frames). Any other error, such as a `CoreApiError` whose
 * message quotes Core's response, is cut down to its name, a validated error
 * code, its HTTP status and its stack frames, never its message or the
 * stack's `Name: message` header. Its own `cause` is projected the same way
 * under a `cause` key, so a wrapper (a `CloudRunSecretsError` around a
 * `WebCoreError` around a database error) keeps the error behind it, for at
 * most three levels.
 */
export function webCoreCauseLogField(cause: unknown): unknown {
  return projectCause(cause, 1);
}

function projectCause(cause: unknown, level: number): unknown {
  if (cause instanceof Error && PRISMA_ERROR_NAME.test(cause.name)) {
    return cause;
  }
  const meta: Record<string, unknown> = { ...safeErrorMeta(cause) };
  if (typeof cause !== 'object' || cause === null) return meta;
  const status: unknown = Reflect.get(cause, 'status');
  if (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
  ) {
    meta.status = status;
  }
  const inner: unknown = Reflect.get(cause, 'cause');
  if (inner !== undefined && inner !== null && level < MAX_CAUSE_LEVELS) {
    meta.cause = projectCause(inner, level + 1);
  }
  return meta;
}
