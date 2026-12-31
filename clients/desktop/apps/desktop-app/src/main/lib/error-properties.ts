import {
  allowlistedErrorCode,
  allowlistedErrorName,
} from '../observability/telemetry-error-details';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readPropertyString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const property = value[key];
  return typeof property === 'string' ? property : undefined;
}

export function getErrorCode(value: unknown): string | undefined {
  return readPropertyString(value, 'code');
}

export function errorKindForLog(value: unknown): string {
  return (
    allowlistedErrorCode(getErrorCode(value)) ??
    allowlistedErrorName(readPropertyString(value, 'name'))
  );
}

export function getErrorSyscall(value: unknown): string | undefined {
  return readPropertyString(value, 'syscall');
}
