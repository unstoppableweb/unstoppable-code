import type {
  CanopyJsonRepoEntry,
  CanopyJsonFile,
  WorkspaceConfigFile,
  WorkspaceRepoData,
} from '@canopy/desktop-shared/types';
import { parseCanopyJson } from '@canopy/desktop-shared/node/lib/canopy-json';
import { settleManifestReads } from '@canopy/core-runtime/node/initiated-work/hook-sources';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  RepairFileRefusedError,
  readRegularFileIfPresent,
} from '@canopy/core-runtime/node/workspace/regular-file-io';
import { CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG } from '@canopy/protocol/canopy-core';
import {
  getManifestRepoById,
  getProjectConfigFileCandidates,
  readCanopyJson,
} from './canopy-json';
import { getBaselineReadPath } from './workspace-reference-repo';
import { readWorkspaceConfig } from './workspace-persistence';

export class WorkspaceRepoNotFoundError extends Error {
  constructor(workspaceId: string, repoId: string) {
    super(`Repo ${repoId} not found in project ${workspaceId}`);
    this.name = 'WorkspaceRepoNotFoundError';
  }
}

export type CanopyManifestReader = (
  dirPath: string,
) => Promise<CanopyJsonFile | null>;

export interface WorkspaceRepoLayerPaths {
  workspaceRootPath?: string;
  repoPath?: string;
  localConfig?: WorkspaceConfigFile;
  readManifest?: CanopyManifestReader;
}

function isUnsafeManifestRead(error: unknown): boolean {
  if (error instanceof RepairFileRefusedError) return true;
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ELOOP' || code === 'EMLINK';
}

export async function readBoundedCanopyJson(
  dirPath: string,
): Promise<CanopyJsonFile | null> {
  if (dirPath === '') return null;
  for (const candidate of getProjectConfigFileCandidates(dirPath)) {
    let raw: string | null;
    try {
      raw = await readRegularFileIfPresent(candidate, { noFollow: true });
    } catch (error) {
      if (!isUnsafeManifestRead(error)) throw error;
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG,
          message: 'The repository canopy.json cannot be read safely.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (raw !== null) return parseCanopyJson(raw, candidate);
  }
  return null;
}

export interface WorkspaceRepoLayerContext {
  localConfig: WorkspaceConfigFile;
  repo: WorkspaceRepoData;
  repoPath: string;
  repoManifest: CanopyJsonFile | null;
  workspaceManifestRepo?: CanopyJsonRepoEntry;
}

export async function readWorkspaceRepoLayerContext(
  workspaceId: string,
  repoId: string,
  paths?: WorkspaceRepoLayerPaths,
): Promise<WorkspaceRepoLayerContext> {
  const localConfig =
    paths?.localConfig ?? (await readWorkspaceConfig(workspaceId));
  const repo = localConfig.repos.find((candidate) => candidate.id === repoId);
  if (!repo) {
    throw new WorkspaceRepoNotFoundError(workspaceId, repoId);
  }

  const repoPath = paths?.repoPath ?? repo.repoPath;
  const readManifest = paths?.readManifest;
  const [repoManifest, workspaceManifest] = readManifest
    ? await settleManifestReads(
        readManifest(repoPath),
        readWorkspaceCanopyManifest(
          localConfig,
          paths.workspaceRootPath,
          readManifest,
        ),
      )
    : await Promise.all([
        readCanopyJson(repoPath),
        readWorkspaceCanopyManifest(localConfig, paths?.workspaceRootPath),
      ]);
  const workspaceManifestRepo = workspaceManifest
    ? getManifestRepoById(workspaceManifest, repoId)
    : undefined;

  return {
    localConfig,
    repo,
    repoPath,
    repoManifest,
    workspaceManifestRepo,
  };
}

export async function readWorkspaceCanopyManifest(
  localConfig: {
    sourceRepoPath?: string;
  },
  workspaceRootPathOverride?: string,
  readManifest: CanopyManifestReader = readCanopyJson,
): Promise<CanopyJsonFile | null> {
  const workspaceRootPath = workspaceRootPathOverride
    ? workspaceRootPathOverride
    : localConfig.sourceRepoPath
      ? await getBaselineReadPath(localConfig.sourceRepoPath)
      : undefined;
  if (!workspaceRootPath) {
    return null;
  }

  return readManifest(workspaceRootPath);
}
