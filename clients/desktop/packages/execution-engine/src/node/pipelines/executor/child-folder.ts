import * as path from 'node:path';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import { resolveStepDefaults } from '@canopy/execution-engine/pipelines/normalize-pipeline';

type StepPlace = Parameters<typeof resolveStepDefaults>;

export function workingDirectoryOf(
  pipeline: StepPlace[0],
  job: StepPlace[1],
  step: StepPlace[2],
): string | undefined {
  return resolveStepDefaults(pipeline, job, step).working_directory;
}

export function resolveStepCwd(
  cwd: string,
  workingDirectory: string | undefined,
): string {
  const stepCwd = workingDirectory ? path.resolve(cwd, workingDirectory) : cwd;
  if (path.isAbsolute(workingDirectory ?? '') || !isPathInside(cwd, stepCwd))
    throw new Error(`Invalid working_directory "${workingDirectory}"`);
  return stepCwd;
}

export function resolveChildCwd(
  parentCwd: string,
  rawChildCwd: string | undefined,
): string {
  if (!rawChildCwd?.trim()) {
    return parentCwd;
  }

  const resolvedCwd = path.resolve(parentCwd, rawChildCwd);
  if (path.isAbsolute(rawChildCwd) || !isPathInside(parentCwd, resolvedCwd)) {
    throw new Error(`Invalid child cwd "${rawChildCwd}"`);
  }
  return resolvedCwd;
}

export function getExecutionOutputDir(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(executionsDir, executionId);
}

export function getGlobalExecutionWorkspaceDir(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(
    getExecutionOutputDir(executionsDir, executionId),
    'workspace',
  );
}
