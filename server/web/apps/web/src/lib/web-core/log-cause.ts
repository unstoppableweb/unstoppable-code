import { safeErrorMeta } from '@canopy/backend-logging';

const PRISMA_ERROR_NAME = /^PrismaClient[A-Za-z]*Error$/;

const MAX_CAUSE_LEVELS = 3;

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
