import type { PipelineReadPort } from './port';
import * as yaml from 'js-yaml';
import type { PipelineRepairShareTarget } from '@canopy/protocol/capability-package-repair';
import { CANOPY_CLOUD_SERVER_ID } from '../../constants/canopy-cloud';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type {
  Pipeline,
  PipelineData,
  PipelineInfo,
  SharedPipelineDetail,
} from '@canopy/execution-engine/types/pipeline';
import {
  COWORK_HOME_WORKTREE_ID,
  WORKSPACE_ROOT_REPO_ID,
  type AutomationAction,
} from '../../types';
import {
  pipelineAutomationTaskId,
  pipelineAutomationWorkspaceId,
} from '../automation-pipeline-target';

export function serializePipelineDocument(pipeline: Pipeline): string {
  return yaml.dump({ pipeline }, { lineWidth: 120, noRefs: true });
}

export async function hashPipelineDocumentYaml(
  rawPipeline: string,
): Promise<string | null> {
  const subtle =
    typeof globalThis !== 'undefined' &&
    typeof globalThis.crypto !== 'undefined'
      ? globalThis.crypto.subtle
      : undefined;
  if (!subtle) return null;
  const buffer = await subtle.digest(
    'SHA-256',
    new TextEncoder().encode(rawPipeline),
  );
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export type StoredPipelineSource = 'bundled' | 'user' | 'curated';

export interface PipelineDocumentLocator {
  pipelineId: string | null;
  cwd?: string;
  pipelineFilePath?: string;
  pipelineSource?: StoredPipelineSource;
  sharedRemoteId?: string;
  includeDraftReconciliation?: true;
}

export type PipelineDocumentResult =
  | { data: PipelineData; error?: undefined }
  | { data?: undefined; error: string };

export interface AutomationPipelineWorktree {
  projectId: string;
  worktreeId: string;
  repoId?: string;
}

export type AutomationPipelineDocumentResult = PipelineDocumentResult & {
  locator?: PipelineDocumentLocator;
  worktree?: AutomationPipelineWorktree;
};

const DEFAULT_LOAD_ERROR = 'Failed to load workflow';

export function sharedDetailToPipelineData(
  detail: SharedPipelineDetail,
): PipelineData {
  return {
    info: sharedDetailToPipelineInfo(detail),
    content: parsePipelineText(detail.rawPipeline),
  };
}

export function sharedDetailToPipelineInfo(
  detail: Omit<SharedPipelineDetail, 'rawPipeline'>,
): PipelineInfo {
  return {
    id: `shared:${CANOPY_CLOUD_SERVER_ID}:${detail.id}`,
    name: detail.name,
    filename: '',
    description: detail.description,
    icon: detail.icon,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    triggerTypes: detail.triggerTypes,
    source: 'shared',
    readonly: !detail.canUpdate,
    serverId: CANOPY_CLOUD_SERVER_ID,
    remoteId: detail.id,
    canUpdate: detail.canUpdate,
    canDelete: detail.canDelete,
    shareScope: detail.shareScope ?? 'private',
    ...(detail.owner ? { owner: detail.owner } : {}),
    publicShare: detail.publicShare ?? null,
  };
}

export function pipelineInfoToDocumentLocator(
  info: PipelineInfo,
  cwd?: string,
): PipelineDocumentLocator {
  const pipelineSource: StoredPipelineSource | undefined =
    info.source === 'bundled' ||
    info.source === 'user' ||
    info.source === 'curated'
      ? info.source
      : undefined;
  return {
    pipelineId: info.id,
    cwd: info.source === 'project' ? cwd : undefined,
    pipelineFilePath: info.source === 'project' ? info.filePath : undefined,
    pipelineSource,
    sharedRemoteId: info.source === 'shared' ? info.remoteId : undefined,
  };
}

export async function loadAutomationPipelineDocument(
  port: PipelineReadPort,
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
): Promise<AutomationPipelineDocumentResult> {
  if (action.pipelineSource === 'user') {
    const listed = await port.pipelines.list();
    const info = listed.data?.find(
      (candidate) =>
        candidate.source === 'user' && candidate.id === action.pipelineId,
    );
    return info
      ? loadPipelineDocument(port, pipelineInfoToDocumentLocator(info))
      : { error: 'Workflow not found' };
  }
  const workspaceId = pipelineAutomationWorkspaceId(action);
  const taskId = pipelineAutomationTaskId(action);
  let checkoutWorktreeId = action.baseWorktreeId;
  if (action.pipelineSource === 'project' && workspaceId) {
    let cwd: string | undefined;
    if (checkoutWorktreeId) {
      cwd = await port.api.getWorktreePath({
        projectId: workspaceId,
        worktreeId: checkoutWorktreeId,
        ...(action.repoId ? { repoId: action.repoId } : {}),
      });
    } else {
      const project = (await port.api.loadProjects()).items.find(
        (candidate) => candidate.id === workspaceId,
      );
      if (project?.type === 'cowork') {
        cwd = await port.api.getWorktreePath({
          projectId: project.id,
          worktreeId: COWORK_HOME_WORKTREE_ID,
        });
      } else if (project && taskId) {
        checkoutWorktreeId = taskId;
        cwd = await port.api.getWorktreePath({
          projectId: project.id,
          worktreeId: taskId,
          ...(action.repoId ? { repoId: action.repoId } : {}),
        });
      } else if (project?.type === 'single-repo') {
        cwd = project.repoPath;
      } else if (project?.type === 'multi-repo') {
        if (action.repoId && action.repoId !== WORKSPACE_ROOT_REPO_ID)
          cwd = project.repos.find(
            (repo) => repo.id === action.repoId,
          )?.repoPath;
        else if (action.target?.kind === 'project')
          cwd = project.sourceRepoPath;
        else
          cwd = (
            await port.api.getWorkspaceSettingsData({
              workspaceId: project.id,
            })
          ).referenceRepoPath;
      }
    }
    if (!cwd)
      return { error: 'Workflow cannot be read from this schedule target' };
    const discovered = await port.pipelines.discoverProject(cwd);
    if (!discovered.success) return { error: DEFAULT_LOAD_ERROR };
    const matches = discovered.data?.filter(
      (candidate) =>
        candidate.id === action.pipelineId ||
        (action.projectPipelineFilename !== undefined &&
          candidate.filename === action.projectPipelineFilename),
    );
    const info = matches?.length === 1 ? matches[0] : undefined;
    if (!info) return { error: 'Workflow not found' };
    const locator = pipelineInfoToDocumentLocator(info, cwd);
    const result = await loadPipelineDocument(port, locator);
    return result.data
      ? {
          ...result,
          locator,
          ...(checkoutWorktreeId !== undefined
            ? {
                worktree: {
                  projectId: workspaceId,
                  worktreeId: checkoutWorktreeId,
                  ...(action.repoId ? { repoId: action.repoId } : {}),
                },
              }
            : {}),
        }
      : result;
  }
  return { error: 'Workflow cannot be read from this schedule target' };
}

export function projectPipelineRelativePath(
  cwd: string,
  filePath: string,
): string | null {
  const normalize = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '');
  const root = normalize(cwd);
  const file = normalize(filePath);
  if (!root || !file.startsWith(`${root}/`)) return null;
  const relative = file.slice(root.length + 1);
  if (
    relative
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..')
  ) {
    return null;
  }
  return relative;
}

export async function loadPipelineShareTargetDocument(
  port: PipelineReadPort,
  target: PipelineRepairShareTarget,
): Promise<AutomationPipelineDocumentResult> {
  try {
    if (target.source === 'stored') {
      const listed = await port.pipelines.list();
      if (!listed.success) return { error: DEFAULT_LOAD_ERROR };
      const matches = listed.data?.filter(
        (candidate) =>
          candidate.source === 'user' && candidate.id === target.pipelineId,
      );
      const info = matches?.length === 1 ? matches[0] : undefined;
      return info
        ? await loadPipelineDocument(port, pipelineInfoToDocumentLocator(info))
        : { error: 'Workflow not found' };
    }
    const worktree: AutomationPipelineWorktree = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      ...(target.repoId ? { repoId: target.repoId } : {}),
    };
    const cwd = await port.api.getWorktreePath(worktree);
    if (!cwd) return { error: "This workflow's worktree is unavailable" };
    const discovered = await port.pipelines.discoverProject(cwd);
    const info = discovered.data?.find(
      (candidate) =>
        candidate.source === 'project' &&
        candidate.id === target.pipelineId &&
        candidate.filePath !== undefined &&
        projectPipelineRelativePath(cwd, candidate.filePath) ===
          target.relativePath,
    );
    if (!info) return { error: 'Workflow not found' };
    const result = await loadPipelineDocument(
      port,
      pipelineInfoToDocumentLocator(info, cwd),
    );
    return result.data ? { ...result, worktree } : result;
  } catch (error: unknown) {
    return {
      error: error instanceof Error ? error.message : DEFAULT_LOAD_ERROR,
    };
  }
}

export async function loadPipelineDocument(
  port: PipelineReadPort,
  locator: PipelineDocumentLocator,
): Promise<PipelineDocumentResult> {
  try {
    return await invokePipelineDocumentLoad(port, locator);
  } catch (error: unknown) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function invokePipelineDocumentLoad(
  port: PipelineReadPort,
  locator: PipelineDocumentLocator,
): Promise<PipelineDocumentResult> {
  const {
    pipelineId,
    cwd,
    pipelineFilePath,
    pipelineSource,
    sharedRemoteId,
    includeDraftReconciliation,
  } = locator;

  if (sharedRemoteId) {
    const result = await port.pipelines.getShared({
      remoteId: sharedRemoteId,
    });
    if (!result.success || !result.data) {
      return { error: result.error ?? DEFAULT_LOAD_ERROR };
    }
    return { data: sharedDetailToPipelineData(result.data) };
  }

  if (pipelineId === null) {
    return { error: 'Workflow id is required to load this workflow' };
  }

  const result =
    cwd && pipelineFilePath
      ? await port.pipelines.get({
          id: pipelineId,
          cwd,
          filePath: pipelineFilePath,
        })
      : includeDraftReconciliation
        ? await port.pipelines.get({
            id: pipelineId,
            ...(pipelineSource === undefined ? {} : { source: pipelineSource }),
            includeDraftReconciliation,
          })
        : pipelineSource
          ? await port.pipelines.get({
              id: pipelineId,
              source: pipelineSource,
            })
          : await port.pipelines.get(pipelineId);

  if (!result.success || !result.data) {
    return { error: result.error ?? DEFAULT_LOAD_ERROR };
  }
  return { data: result.data };
}

export async function fetchPipelineDocument(
  port: PipelineReadPort,
  info: PipelineInfo,
  cwd?: string,
): Promise<PipelineDocumentResult> {
  if (info.source === 'shared' && !info.remoteId) {
    return { error: 'This shared workflow is missing its remote id' };
  }
  return loadPipelineDocument(port, pipelineInfoToDocumentLocator(info, cwd));
}
