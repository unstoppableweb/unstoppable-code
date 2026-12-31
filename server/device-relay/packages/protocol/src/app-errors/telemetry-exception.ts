import { getAppErrorDefinition } from './catalog';
import type { AppErrorRecord } from './handler';

export function appErrorException(
  record: AppErrorRecord,
  frames: readonly string[],
): Error {
  const { code } = record.error;
  const error = new Error(getAppErrorDefinition(code).summary);
  error.name = code;
  error.stack = [error.toString(), ...frames].join('\n');
  return error;
}
