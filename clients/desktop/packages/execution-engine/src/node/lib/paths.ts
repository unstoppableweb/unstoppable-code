import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { getCanopyDataDir } from '../../canopy-paths';
import { validateId } from './validation';

export function getPipelineExecutionAntigravitySessionsDir(
  executionsDir: string,
  executionId: string,
): string {
  validateId(executionId, 'executionId');
  return path.resolve(
    executionsDir || path.join(getCanopyDataDir(), 'pipeline-executions'),
    executionId,
    'antigravity-sessions',
  );
}

export function getPipelineExecutionCopilotSessionsDir(
  executionsDir: string,
  executionId: string,
): string {
  validateId(executionId, 'executionId');
  return path.resolve(
    executionsDir || path.join(getCanopyDataDir(), 'pipeline-executions'),
    executionId,
    'copilot-sessions',
  );
}

export function getPipelineExecutionOpenCodeSessionsDir(
  executionsDir: string,
  executionId: string,
): string {
  validateId(executionId, 'executionId');
  return path.resolve(
    executionsDir || path.join(getCanopyDataDir(), 'pipeline-executions'),
    executionId,
    'opencode-sessions',
  );
}

export function getPipelineExecutionPluginRuntimeDir(
  executionsDir: string,
  executionId: string,
  jobId: string,
  stepId: string,
  childId?: string,
): string {
  return path.join(
    executionsDir || path.join(getCanopyDataDir(), 'pipeline-executions'),
    executionId,
    'plugin-runtime',
    jobId,
    ...(childId ? [childId] : []),
    stepId,
  );
}

export function getPipelineExecutionCursorProfileDir(
  executionsDir: string,
  executionId: string,
  jobId: string,
  stepId: string,
  childId?: string,
): string {
  return path.join(
    executionsDir || path.join(getCanopyDataDir(), 'pipeline-executions'),
    executionId,
    'cursor-sessions',
    jobId,
    ...(childId ? [childId] : []),
    stepId,
  );
}

export function getPipelineExecutionCursorSessionIndexDir(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(
    executionsDir || path.join(getCanopyDataDir(), 'pipeline-executions'),
    executionId,
    'cursor-sessions',
    'index',
  );
}

export function getPipelineExecutionCursorSessionEntryPath(
  executionsDir: string,
  executionId: string,
  sessionId: string,
): string {
  const fileName = `${createHash('sha256').update(sessionId).digest('hex')}.json`;
  return path.join(
    getPipelineExecutionCursorSessionIndexDir(executionsDir, executionId),
    fileName,
  );
}
