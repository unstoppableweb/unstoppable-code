import type {
  ExecutionErrnoCode,
  ExecutionFailureCode,
  ExecutionFailureOrigin,
} from '@canopy/execution-engine/types/pipeline';
import type { ExecutionRuntime, PipelineEngineErrorSite } from './types';

export const EXECUTION_ERRNO_CODES: readonly ExecutionErrnoCode[] = [
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'EIO',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'EAGAIN',
  'ETIMEDOUT',
];

const ERRNO_CODE_SET: ReadonlySet<string> = new Set(EXECUTION_ERRNO_CODES);

const ERROR_CLASS_NAMES: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AbortError',
]);

const FAILURE_CODE_SET: ReadonlySet<string> = new Set([
  ...EXECUTION_ERRNO_CODES,
  ...ERROR_CLASS_NAMES,
  'unknown',
]);

const FAILURE_ORIGIN_SET: ReadonlySet<string> = new Set<ExecutionFailureOrigin>(
  ['step', 'engine', 'host_port', 'spawn'],
);

export function isExecutionErrnoCode(
  value: unknown,
): value is ExecutionErrnoCode {
  return typeof value === 'string' && ERRNO_CODE_SET.has(value);
}

export function isExecutionFailureCode(
  value: unknown,
): value is ExecutionFailureCode {
  return typeof value === 'string' && FAILURE_CODE_SET.has(value);
}

export function isExecutionFailureOrigin(
  value: unknown,
): value is ExecutionFailureOrigin {
  return typeof value === 'string' && FAILURE_ORIGIN_SET.has(value);
}

export function executionFailureCode(error: unknown): ExecutionFailureCode {
  if (typeof error !== 'object' || error === null) return 'unknown';
  try {
    const code: unknown = Reflect.get(error, 'code');
    if (isExecutionErrnoCode(code)) return code;
    const name: unknown = Reflect.get(error, 'name');
    return typeof name === 'string' &&
      ERROR_CLASS_NAMES.has(name) &&
      isExecutionFailureCode(name)
      ? name
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function reportExecutionEngineError(
  runtime: Pick<ExecutionRuntime, 'reportEngineError'> | undefined,
  error: unknown,
  site: PipelineEngineErrorSite,
): ExecutionFailureCode {
  const code = executionFailureCode(error);
  try {
    runtime?.reportEngineError?.(error, { site, code });
  } catch {}
  return code;
}

const runStateSaveErrors = new WeakSet<object>();

export function markRunStateSaveError(error: unknown): void {
  if (typeof error === 'object' && error !== null)
    runStateSaveErrors.add(error);
}

export function isRunStateSaveError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && runStateSaveErrors.has(error)
  );
}
