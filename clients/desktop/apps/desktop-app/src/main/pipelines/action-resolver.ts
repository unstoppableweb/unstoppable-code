import * as fs from 'fs';
import * as path from 'path';
import { parseActionDefinition } from '@canopy/execution-engine/node/pipelines/action-definition';
import { isPathInside } from '../lib/path-safety';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import type { ActionDefinition } from '@canopy/execution-engine/types/pipeline';
import {
  builtinActionName,
  unmatchedBuiltinActionMessage,
} from '@canopy/pipeline-interop/builtin-action-name';
import * as configPathsModule from './config-paths';

const ACTION_FILE_NAME = 'action.yml';

function loadConfigPaths(): typeof configPathsModule {
  return configPathsModule;
}

function resolveActionManifestPath(
  usesRef: string,
  runtime: Pick<
    ExecutionRuntime,
    | 'bundledActionsDir'
    | 'getProjectActionsDir'
    | 'getProjectActionsDirCandidates'
  >,
  repoPath?: string,
): { actionDir: string; manifestPath: string; bundled: boolean } {
  const [scope, ...pathParts] = usesRef.split('/');
  const actionPath = pathParts.join('/').trim();
  if (!scope || !actionPath) {
    throw new Error(`Invalid action reference "${usesRef}"`);
  }

  if (scope === 'builtin') {
    if (!builtinActionName(usesRef))
      throw new Error(unmatchedBuiltinActionMessage(usesRef));
    const actionDir = path.resolve(runtime.bundledActionsDir, actionPath);
    const manifestPath = path.resolve(actionDir, ACTION_FILE_NAME);
    if (
      !isPathInside(runtime.bundledActionsDir, actionDir) ||
      !isPathInside(runtime.bundledActionsDir, manifestPath)
    ) {
      throw new Error(`Unsafe builtin action reference "${usesRef}"`);
    }
    return { actionDir, manifestPath, bundled: true };
  }

  if (scope === 'project') {
    if (!repoPath) {
      throw new Error(
        `A repoPath is required to resolve project action "${usesRef}"`,
      );
    }
    const projectActionsDirs = runtime.getProjectActionsDirCandidates?.(
      repoPath,
    ) ?? [runtime.getProjectActionsDir(repoPath)];
    let firstCandidate:
      | { actionDir: string; manifestPath: string; bundled: boolean }
      | undefined;

    for (const projectActionsDir of projectActionsDirs) {
      const actionDir = path.resolve(projectActionsDir, actionPath);
      const manifestPath = path.resolve(actionDir, ACTION_FILE_NAME);
      if (
        !isPathInside(projectActionsDir, actionDir) ||
        !isPathInside(projectActionsDir, manifestPath)
      ) {
        throw new Error(`Unsafe project action reference "${usesRef}"`);
      }
      firstCandidate ??= { actionDir, manifestPath, bundled: false };
      if (fs.existsSync(manifestPath)) {
        return { actionDir, manifestPath, bundled: false };
      }
    }

    if (firstCandidate) {
      return firstCandidate;
    }

    throw new Error(`No project action roots are configured`);
  }

  throw new Error(`Unsupported action scope "${scope}" in "${usesRef}"`);
}

export function appActionRuntime(): Parameters<
  typeof resolveActionManifestPath
>[1] {
  const {
    getBundledActionsDir,
    getProjectActionsDir,
    getProjectActionsDirCandidates,
  } = loadConfigPaths();
  return {
    bundledActionsDir: getBundledActionsDir(),
    getProjectActionsDir,
    getProjectActionsDirCandidates,
  };
}

function getActionFilePath(
  usesRef: string,
  repoPath?: string,
): { manifestPath: string; bundled: boolean } {
  return resolveActionManifestPath(usesRef, appActionRuntime(), repoPath);
}

export function resolveAction(
  usesRef: string,
  repoPath?: string,
): ActionDefinition | null {
  const { manifestPath: filePath, bundled } = getActionFilePath(
    usesRef,
    repoPath,
  );
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const raw = fs.readFileSync(filePath, 'utf-8');
  return parseActionDefinition(raw, filePath, { bundled });
}

export function listBuiltinActions(): string[] {
  const { getBundledActionsDir } = loadConfigPaths();
  const actionsDir = getBundledActionsDir();
  if (!fs.existsSync(actionsDir)) {
    return [];
  }

  return fs
    .readdirSync(actionsDir)
    .filter((entry) => {
      const fullPath = path.join(actionsDir, entry);
      return (
        fs.statSync(fullPath).isDirectory() &&
        fs.existsSync(path.join(fullPath, ACTION_FILE_NAME))
      );
    })
    .sort((left, right) => left.localeCompare(right));
}
