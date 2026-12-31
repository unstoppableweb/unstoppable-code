import * as fs from 'fs';
import * as path from 'path';
import { parseActionDefinition } from './action-definition';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import type { ExecutionRuntime } from './executor/types';
import type {
  ActionDefinition,
  PipelinePackageCapabilityOverlay,
} from '@canopy/execution-engine/types/pipeline';
import {
  builtinActionName,
  unmatchedBuiltinActionMessage,
} from '@canopy/pipeline-interop/builtin-action-name';
import {
  getBundledActionsDir,
  getProjectActionsDir,
  getProjectActionsDirCandidates,
} from '@canopy/execution-engine/node/pipelines/config-paths';

const ACTION_FILE_NAME = 'action.yml';

export interface ResolvedActionRuntime {
  definition: ActionDefinition;
  actionDir: string;
  manifestPath: string;
  mainPath?: string;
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
  packageOverlay?: PipelinePackageCapabilityOverlay,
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
    const packaged = packageOverlay?.resources.find(
      (resource) =>
        resource.kind === 'pipeline_action' &&
        resource.invocationKeys.includes(usesRef),
    );
    if (packaged) {
      const actionDir = path.resolve(packaged.rootPath);
      const manifestPath = path.resolve(actionDir, ACTION_FILE_NAME);
      if (!isPathInside(packaged.rootPath, manifestPath)) {
        throw new Error(`Unsafe packaged action reference "${usesRef}"`);
      }
      return { actionDir, manifestPath, bundled: false };
    }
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

function getActionFilePath(
  usesRef: string,
  repoPath?: string,
): { manifestPath: string; bundled: boolean } {
  return resolveActionManifestPath(
    usesRef,
    {
      bundledActionsDir: getBundledActionsDir(),
      getProjectActionsDir,
      getProjectActionsDirCandidates,
    },
    repoPath,
  );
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

export function resolveActionRuntime(
  usesRef: string,
  runtime: Pick<
    ExecutionRuntime,
    | 'bundledActionsDir'
    | 'getProjectActionsDir'
    | 'getProjectActionsDirCandidates'
  >,
  repoPath?: string,
  packageOverlay?: PipelinePackageCapabilityOverlay,
): ResolvedActionRuntime | null {
  const { actionDir, manifestPath, bundled } = resolveActionManifestPath(
    usesRef,
    runtime,
    repoPath,
    packageOverlay,
  );

  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  const raw = fs.readFileSync(manifestPath, 'utf-8');
  const definition = parseActionDefinition(raw, manifestPath, { bundled });
  let mainPath: string | undefined;

  switch (definition.runs.using) {
    case 'node':
    case 'python':
    case 'tsx':
      mainPath = path.resolve(actionDir, definition.runs.main);
      if (!isPathInside(actionDir, mainPath)) {
        throw new Error(
          `Action "${usesRef}" has an unsafe runs.main "${definition.runs.main}"`,
        );
      }
      break;
    case 'host':
      if (definition.runs.fallback) {
        mainPath = path.resolve(actionDir, definition.runs.fallback.main);
        if (!isPathInside(actionDir, mainPath)) {
          throw new Error(
            `Action "${usesRef}" has an unsafe runs.main "${definition.runs.fallback.main}"`,
          );
        }
      }
      break;
    case 'composite':
    case 'pipeline':
      break;
  }

  return {
    definition,
    actionDir,
    manifestPath,
    mainPath,
  };
}

export async function readBuiltinActionRawManifest(
  actionName: string,
): Promise<string | null> {
  const normalized = actionName
    .trim()
    .replace(/^builtin\//i, '')
    .trim();
  if (!normalized) return null;
  let manifestPath: string;
  try {
    ({ manifestPath } = resolveActionManifestPath(`builtin/${normalized}`, {
      bundledActionsDir: getBundledActionsDir(),
      getProjectActionsDir,
      getProjectActionsDirCandidates,
    }));
  } catch {
    return null;
  }
  return fs.promises.readFile(manifestPath, 'utf-8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return null;
    throw error;
  });
}

export function listBuiltinActions(): string[] {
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
