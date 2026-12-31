import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { ExecutionState } from '../../types/pipeline';
import { isPathInside } from '../lib/path-safety';
import { isPathInsideExecutionsDir } from './executor/execution-state';

export type ExecutionArtifact =
  | { kind: 'report'; format?: 'text' | 'json' }
  | { kind: 'plan' };

export interface ExecutionArtifactContent {
  filePath: string;
  content: string;
}

export function getExecutionPlanPath(state: ExecutionState): string | null {
  return (
    state.event_data?.plan_ready?.plan_path ??
    state.event_data?.task_ready?.plan_path ??
    null
  );
}

export function resolveAllowedPath(
  filePath: string | undefined,
  baseDir: string,
  allowedRoots: string[],
): string | null {
  if (!filePath?.trim()) return null;
  const resolvedPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(baseDir, filePath);
  return allowedRoots.some((root) => isPathInside(root, resolvedPath))
    ? resolvedPath
    : null;
}

export function executionArtifactPath(
  state: ExecutionState,
  artifact: ExecutionArtifact,
  executionsDir: string,
): string | null {
  if (artifact.kind === 'report') {
    const filePath =
      artifact.format === 'json'
        ? state.report_outputs?.report_json_file
        : artifact.format === 'text'
          ? state.report_outputs?.report_file
          : (state.report_outputs?.report_file ??
            state.report_outputs?.report_json_file);
    const resolvedPath = filePath ? path.resolve(filePath) : null;
    return resolvedPath &&
      isPathInsideExecutionsDir(executionsDir, resolvedPath)
      ? resolvedPath
      : null;
  }
  const planPath = getExecutionPlanPath(state);
  if (!planPath?.trim()) return null;
  const candidate = path.isAbsolute(planPath)
    ? path.resolve(planPath)
    : path.resolve(state.cwd, planPath);
  return isPathInsideExecutionsDir(executionsDir, candidate) ||
    isPathInside(state.cwd, candidate)
    ? candidate
    : null;
}

async function readFileOrNull(resolvedPath: string): Promise<string | null> {
  try {
    return await readFile(resolvedPath, 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw error;
  }
}

export async function readExecutionArtifact(
  state: ExecutionState,
  artifact: ExecutionArtifact,
  executionsDir: string,
): Promise<ExecutionArtifactContent | null> {
  const filePath = executionArtifactPath(state, artifact, executionsDir);
  if (!filePath) return null;
  const content = await readFileOrNull(filePath);
  return content === null ? null : { filePath, content };
}
