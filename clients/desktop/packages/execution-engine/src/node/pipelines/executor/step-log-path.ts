import * as path from 'node:path';
import type { ExecutionRuntime } from './types';

export function sanitizePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '_');
}

export function getStepLogFilePath(
  runtime: Pick<ExecutionRuntime, 'executionsDir'>,
  executionId: string,
  jobId: string,
  stepId: string,
  attempt = 0,
  iteration = 1,
  recovery = 0,
  childId?: string,
): string {
  const attemptSuffix = attempt > 0 ? `--attempt${attempt}` : '';
  const iterationSuffix = iteration > 1 ? `--iter${iteration}` : '';
  const recoverySuffix = recovery > 0 ? `--recovery${recovery}` : '';
  const childSegment = childId ? `--${sanitizePathSegment(childId)}` : '';
  return path.join(
    runtime.executionsDir,
    executionId,
    'logs',
    `${sanitizePathSegment(jobId)}${childSegment}--${sanitizePathSegment(stepId)}${attemptSuffix}${iterationSuffix}${recoverySuffix}.log`,
  );
}
