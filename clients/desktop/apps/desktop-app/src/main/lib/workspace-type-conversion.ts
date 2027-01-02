import {
  checkW5ExpectedRevision,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import {
  withW5Commit,
  W5RevisionConflictError,
  W5FileWriteRefusedError,
} from './w5-commit-log-file-store';
import {
  w5CompositionLocks,
  admitW5Composition,
} from './w5-composition-operation';
import { runKeyedW5Operation, type W5KeyedAttempt } from './w5-keyed-operation';
import type { W5CommitOptions } from './w5-commit-scope';
import {
  WorkspaceTypeConversionRefusedError,
  type WorkspaceTypeConversionRefusal,
} from './worktree-record-decision-apply';
import {
  applyWorkspaceIndexDecision,
  applyWorkspaceManifestDecision,
} from './workspace-record-decision-port';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import type {
  CanopyJsonFile,
  ClaudeMdConversionMode,
  MultiRepoSidebarItem,
  SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import { readCanopyJson, writeCanopyJson } from './canopy-json';
import {
  isWorkspaceMutationBusyError,
  serializeWorkspaceMutation,
} from './chat-project-operation-queue';
import { pathExists } from './fs-utils';
import {
  resolveOptionalProjectInstructionFile,
  writeProjectInstructionFile,
} from './instruction-files';
import { MULTI_REPO_GUIDANCE_HEADINGS } from './multi-repo-guidance';
import { regenerateProjectInstructions } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import {
  readAllSidebarItems,
  toSidebarItemWorkspaceConfig,
} from './sidebar-items';
import { validateId } from './validation';
import {
  WORKSPACE_INDEX_STORAGE,
  WORKSPACE_MANIFEST_STORAGE,
  withStorageAdmission,
} from './w5-storage';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { w5LifecycleReceiptCaller, type W5WireCall } from './w5-wire-call';

export type WorkspaceTypeConversionSource = 'workspace_settings';

export interface WorkspaceTypeConversionRequest extends W5BoundaryOptions {
  workspaceId: string;
  targetType: 'multi-repo' | 'single-repo';
  claudeMdMode?: ClaudeMdConversionMode;
  source: WorkspaceTypeConversionSource;
  wireCall?: W5WireCall;
  assertCanRemove?: () => void;
}

export {
  WorkspaceTypeConversionRefusedError,
  type WorkspaceTypeConversionRefusal,
} from './worktree-record-decision-apply';

const ORG_PROJECT_CONVERT_REFUSAL =
  "Organization projects can't be converted. Create a Multi-Repo project and add this repository instead.";
const HAS_WORKTREES_REFUSAL =
  'Remove all worktrees before converting this project';
const WORKTREES_UNAVAILABLE_REFUSAL =
  "Couldn't read this project's worktrees, so it wasn't converted. Try again.";
const CONFIGURATION_UNAVAILABLE_REFUSAL =
  "Couldn't read this project's settings, so it wasn't converted. Try again.";

async function assertConfigurationReadable(workspaceId: string): Promise<void> {
  const { authority } = await readWorkspaceConfigDetailed(workspaceId);
  if (authority === 'absent') throw notFound(workspaceId);
  if (authority === 'unreadable') {
    throw refuse(
      'configuration-unavailable',
      CONFIGURATION_UNAVAILABLE_REFUSAL,
    );
  }
}

async function assertNoWorktrees(
  workspaceId: string,
  projected: readonly unknown[],
): Promise<void> {
  if (projected.length > 0) {
    throw refuse('has-worktrees', HAS_WORKTREES_REFUSAL);
  }
  const { worktrees, authority } = await readWorkspaceWorktreesDetailed(
    workspaceId,
    { includeRecentlyRemoved: true },
  );
  if (authority === 'unreadable' || authority === 'partial') {
    throw refuse('worktrees-unavailable', WORKTREES_UNAVAILABLE_REFUSAL);
  }
  if (worktrees.length > 0) {
    throw refuse('has-worktrees', HAS_WORKTREES_REFUSAL);
  }
}
const WORKSPACE_GITIGNORE_HEADER = `# ${BRAND.displayName} multi-repo child repositories`;
const WORKSPACE_GITIGNORE_ENTRY = 'repos/';

function refuse(
  reason: WorkspaceTypeConversionRefusal,
  message: string,
): WorkspaceTypeConversionRefusedError {
  return new WorkspaceTypeConversionRefusedError(reason, message);
}

function notFound(workspaceId: string): WorkspaceTypeConversionRefusedError {
  return refuse('not-found', `Project ${workspaceId} not found`);
}

async function ensureWorkspaceReposGitignore(repoPath: string): Promise<void> {
  const gitignorePath = join(repoPath, '.gitignore');
  const existing = (await pathExists(gitignorePath))
    ? await readFile(gitignorePath, 'utf8')
    : '';
  const lines = existing.split(/\r?\n/);
  const trimmedSet = new Set(lines.map((l) => l.trim()));

  if (!trimmedSet.has(WORKSPACE_GITIGNORE_HEADER)) {
    lines.push('', WORKSPACE_GITIGNORE_HEADER);
  }
  if (!trimmedSet.has(WORKSPACE_GITIGNORE_ENTRY)) {
    lines.push(WORKSPACE_GITIGNORE_ENTRY);
  }

  await writeFile(gitignorePath, `${lines.join('\n')}\n`, 'utf8');
}

async function toMultiRepo(
  project: SingleRepoSidebarItem,
  claudeMdMode: ClaudeMdConversionMode | undefined,
  attempt?: W5KeyedAttempt,
  assertCanRemove?: () => void,
): Promise<MultiRepoSidebarItem> {
  if (project.owner?.type === 'organization') {
    throw refuse('organization-owned', ORG_PROJECT_CONVERT_REFUSAL);
  }
  await assertNoWorktrees(project.id, project.worktrees);
  await assertConfigurationReadable(project.id);

  const repoPath = project.repoPath;
  const instructions =
    claudeMdMode === 'unchanged'
      ? undefined
      : await resolveOptionalProjectInstructionFile(repoPath);
  assertCanRemove?.();
  attempt?.beforeEffects();
  await ensureWorkspaceReposGitignore(repoPath);
  const manifest =
    (await readCanopyJson(repoPath)) ??
    ({
      version: 1,
    } satisfies CanopyJsonFile);
  await writeCanopyJson(repoPath, {
    ...manifest,
    version: 1,
    repos: [],
  });

  await regenerateProjectInstructions(
    {
      target: instructions,
      mode:
        claudeMdMode === 'replace' || claudeMdMode === 'update'
          ? claudeMdMode
          : 'keep',
      defaultContent: getDefaultWorkspaceClaudeMd(project.name),
      headings: MULTI_REPO_GUIDANCE_HEADINGS,
    },
    {
      readText: (path) => readFile(path, 'utf8'),
      write: writeProjectInstructionFile,
    },
  );

  return {
    type: 'multi-repo',
    id: project.id,
    name: project.name,
    color: project.color,
    repos: [],
    worktrees: project.worktrees,
    collapsed: project.collapsed,
    order: project.order,
    pinned: project.pinned,
    itemSortMode: project.itemSortMode,
    defaultPluginSelections: project.defaultPluginSelections,
    sourceRepoPath: project.repoPath,
    scripts: project.scripts,
    activitySectionOrder: project.activitySectionOrder,
  };
}

async function toSingleRepo(
  workspace: MultiRepoSidebarItem,
  attempt?: W5KeyedAttempt,
  assertCanRemove?: () => void,
): Promise<SingleRepoSidebarItem> {
  await assertNoWorktrees(workspace.id, workspace.worktrees);
  await assertConfigurationReadable(workspace.id);
  if (!workspace.sourceRepoPath) {
    throw refuse(
      'no-source-repository',
      'Project does not have a source repository',
    );
  }
  const referenceRepoPath = await resolveWorkspaceReferenceRepoPath(
    workspace.sourceRepoPath,
  );

  const manifest =
    (await readCanopyJson(referenceRepoPath)) ??
    ({
      version: 1,
      repos: [],
    } satisfies CanopyJsonFile);
  const nextManifest: CanopyJsonFile = {
    ...manifest,
    version: 1,
  };
  delete nextManifest.repos;
  assertCanRemove?.();
  attempt?.beforeEffects();
  await writeCanopyJson(referenceRepoPath, nextManifest);

  return {
    type: 'single-repo',
    id: workspace.id,
    name: workspace.name,
    repoPath: referenceRepoPath,
    color: workspace.color,
    worktrees: workspace.worktrees,
    collapsed: workspace.collapsed,
    order: workspace.order,
    pinned: workspace.pinned,
    itemSortMode: workspace.itemSortMode,
    defaultPluginSelections: workspace.defaultPluginSelections,
    scripts: workspace.scripts,
    activitySectionOrder: workspace.activitySectionOrder,
  };
}

async function recordConversion(
  converted: SingleRepoSidebarItem | MultiRepoSidebarItem,
  options: W5CommitOptions,
): Promise<void> {
  async function stageConversionRecords(): Promise<void> {
    await applyWorkspaceIndexDecision({
      kind: 'workspace.conversion.index',
      workspaceId: converted.id,
      type: converted.type,
    });
    const config = toSidebarItemWorkspaceConfig(converted);
    await applyWorkspaceManifestDecision(converted.id, {
      kind: 'workspace.conversion.manifest',
      config,
      clear: Object.entries(config)
        .filter(([, value]) => value === undefined)
        .map(([key]) => key),
    });
  }
  await withW5Commit(
    {
      ...options,
      locks: w5CompositionLocks({ index: true, manifests: [converted.id] }),
      outcome: null,
    },
    stageConversionRecords,
  );
}

export function convertWorkspaceType(
  request: WorkspaceTypeConversionRequest,
): Promise<void> {
  return withStorageAdmission(
    [WORKSPACE_INDEX_STORAGE, WORKSPACE_MANIFEST_STORAGE],
    async () => {
      validateId(request.workspaceId, 'workspaceId');
      const operation = 'core.workspace.type.convert';
      const { idempotencyKey } = request;
      const parameters = { ...request };
      delete parameters.expectedRevision;
      delete parameters.idempotencyKey;
      delete parameters.wireCall;
      delete parameters.assertCanRemove;
      if (idempotencyKey === undefined)
        return convertAdmittedWorkspaceType(request, { operation });
      return runKeyedW5Operation(
        {
          operation,
          caller: w5LifecycleReceiptCaller(
            'workspace-type-conversion',
            request.wireCall,
          ),
          idempotencyKey,
          parameters,
          admit: request.wireCall?.admit,
          isPreEffectRefusal: (error) =>
            error instanceof WorkspaceTypeConversionRefusedError ||
            error instanceof W5RevisionConflictError ||
            error instanceof W5FileWriteRefusedError ||
            isWorkspaceMutationBusyError(error),
        },
        (outcome): void => {
          if (outcome !== null)
            throw new Error('Invalid saved conversion outcome');
        },
        (binding, attempt) =>
          convertAdmittedWorkspaceType(request, binding, attempt),
      );
    },
  );
}

async function convertAdmittedWorkspaceType(
  request: WorkspaceTypeConversionRequest,
  options: W5CommitOptions,
  attempt?: W5KeyedAttempt,
): Promise<void> {
  const { workspaceId, targetType } = request;
  const resource = { kind: 'workspace', workspaceId } as const;
  await serializeWorkspaceMutation(async (): Promise<void> => {
    await checkW5ExpectedRevision(resource, request.expectedRevision);
    const { items } = await readAllSidebarItems({
      persistRemovalCleanup: false,
    });
    let converted: SingleRepoSidebarItem | MultiRepoSidebarItem;
    if (targetType === 'multi-repo') {
      const project = items.find(
        (item): item is SingleRepoSidebarItem =>
          item.type === 'single-repo' && item.id === workspaceId,
      );
      if (!project) throw notFound(workspaceId);
      converted = await admitW5Composition(attempt, () =>
        toMultiRepo(
          project,
          request.claudeMdMode,
          attempt,
          request.assertCanRemove,
        ),
      );
    } else {
      const workspace = items.find(
        (item): item is MultiRepoSidebarItem =>
          item.type === 'multi-repo' && item.id === workspaceId,
      );
      if (!workspace) throw notFound(workspaceId);
      converted = await admitW5Composition(attempt, () =>
        toSingleRepo(workspace, attempt, request.assertCanRemove),
      );
    }
    await recordConversion(converted, {
      ...options,
      expectedRevisions: w5ExpectedRevision(resource, request.expectedRevision),
    });
    await readAllSidebarItems({ persistRemovalCleanup: false });
  });
}
