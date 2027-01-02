import { randomUUID } from 'node:crypto';
import { notifyScriptActionsRepositoryAdd } from '@canopy/core-runtime/node/workspace/script-actions-lifecycle';
import {
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import { CloneCancelledError } from '../services/clone-jobs';
import { z } from 'zod';
import type { W5CommitOptions } from './w5-commit-scope';
import { runKeyedW5Operation, type W5KeyedAttempt } from './w5-keyed-operation';
import {
  admitImportFolder,
  admitWorkspaceCreation,
  afterWorkspaceCreationCommit,
  routeWorkspaceCreation,
  workspaceCreationKeyedRequest,
  WorkspaceCreationRefusedError,
  type CoreWorkspaceCreationVariant,
  type WorkspaceCreateAfterCommitPort,
  type WorkspaceCreateFilesPort,
  type WorkspaceCreationRoutes,
} from '@canopy/core-runtime/node/workspace/create-orchestration';
import type { DesktopWorkspaceCreateTypes } from '@canopy/desktop-shared/node/worktree-record-decisions';
import { CoworkWorkspaceRecordRefusedError } from './cowork-workspace-records';
import { IdentifierValidationError } from './identifier-validation-error';
import { withWorkspaceCreationCommit } from './w5-workspace-creation-commit';
import { withW5Commit } from './w5-commit-log-file-store';
import { afterW5Commit } from './w5-commit-scope';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import {
  assertImportFolderExists,
  ImportFolderNotFoundError,
} from '@canopy/desktop-shared/node/lib/import-folder';
import { recordWorkspaceCrudTelemetry } from './desktop-telemetry';
import { PROJECT_W5_STORAGE, withStorageAdmission } from './w5-storage';
import {
  addWorkspaceFromRemote,
  createAndPersistNewMultiRepoWorkspace,
  registerCloudProjectMultiRepoWorkspace,
  createNewSingleRepoWorkspace,
  importMultiRepoWorkspaceManifestFromRepo,
  importWorkspaceFromRepoPath,
  registerSingleRepoWorkspaceWithoutManifest,
  WorkspaceIdentityInUseError,
  type AddWorkspaceFromRemoteProgress,
} from './workspace-service';

export type WorkspaceCreationSource =
  | 'new_single_repo'
  | 'new_multi_repo'
  | 'folder'
  | 'remote'
  | 'import_from_repo'
  | 'portal'
  | 'org-shared-multi-repo-setup'
  | 'org-member-multi-repo-create'
  | 'cloud-project-setup'
  | 'external_projects_import'
  | 'desktop_canopy_client';

type HostDirectWorkspaceCreationVariant = {
  kind: 'cloud-project-multi-repo';
} & Parameters<typeof registerCloudProjectMultiRepoWorkspace>[0];

export type WorkspaceCreationVariant =
  | CoreWorkspaceCreationVariant<AddWorkspaceFromRemoteProgress>
  | HostDirectWorkspaceCreationVariant;

export interface WorkspaceCreationRequest {
  source: WorkspaceCreationSource;
  variant: WorkspaceCreationVariant;
  privateMemory?: boolean;
  expectedRevision?: number;
  idempotencyKey?: string;
  receiptCaller?: string;
}

export interface WorkspaceCreationOutcome {
  workspace: SidebarItem;
  clonedRepoIds: string[];
  scriptActionsOperationId?: string;
}

const receiptOutcomeSchema = z.object({
  workspace: z.object({
    id: z.string(),
    name: z.string(),
    type: z.enum(['single-repo', 'multi-repo', 'cowork']),
    color: z.string(),
    order: z.number(),
    collapsed: z.boolean().optional(),
  }),
  clonedRepoIds: z.array(z.string()),
  scriptActionsOperationId: z.string().optional(),
});
export type WorkspaceCreationReceiptOutcome = z.infer<
  typeof receiptOutcomeSchema
>;
function projectReceiptOutcome(
  workspace: SidebarItem,
  clonedRepoIds: string[],
  scriptActionsOperationId?: string,
): WorkspaceCreationReceiptOutcome {
  return receiptOutcomeSchema.parse({
    workspace,
    clonedRepoIds,
    scriptActionsOperationId,
  });
}

const files: WorkspaceCreateFilesPort = {
  async missingImportFolder(path) {
    try {
      await assertImportFolderExists(path);
      return undefined;
    } catch (error) {
      if (error instanceof ImportFolderNotFoundError) return error.message;
      throw error;
    }
  },
};

const afterCommit: WorkspaceCreateAfterCommitPort<
  DesktopWorkspaceCreateTypes,
  WorkspaceCreationSource
> = {
  afterCommit: (effect) => afterW5Commit(effect),
  recordCreated: (workspaceId, source) =>
    recordWorkspaceCrudTelemetry({ action: 'create', workspaceId, source }),
  scriptActionsRepoIds: (workspace) =>
    workspace.type === 'cowork'
      ? undefined
      : workspace.type === 'single-repo'
        ? [SINGLE_REPO_USAGE_REPO_ID]
        : [...workspace.repos.map((repo) => repo.id), WORKSPACE_ROOT_REPO_ID],
  newOperationId: () => randomUUID(),
  notifyRepositoryAdd: (workspaceId, repoIds, operationId) => {
    notifyScriptActionsRepositoryAdd(workspaceId, repoIds, operationId);
  },
};

function creationRoutes(
  privateMemory: boolean,
): WorkspaceCreationRoutes<
  AddWorkspaceFromRemoteProgress,
  WorkspaceCreationOutcome
> {
  return {
    newSingleRepo: async (name) => ({
      workspace: await createNewSingleRepoWorkspace(name),
      clonedRepoIds: [],
    }),
    newMultiRepo: async (name) => ({
      workspace: await createAndPersistNewMultiRepoWorkspace(
        name,
        privateMemory,
      ),
      clonedRepoIds: [],
    }),
    localFolder: async (folderPath) => ({
      workspace: await importWorkspaceFromRepoPath(folderPath),
      clonedRepoIds: [],
    }),
    repositoryManifest: (repoPath) =>
      importMultiRepoWorkspaceManifestFromRepo(repoPath),
    repositoryWithoutManifest: async (repoPath, name) => ({
      workspace: await registerSingleRepoWorkspaceWithoutManifest(
        repoPath,
        name,
      ),
      clonedRepoIds: [],
    }),
    remoteClone: async (remoteUrl, destinationDir, progress) => ({
      workspace: await addWorkspaceFromRemote(
        remoteUrl,
        destinationDir,
        progress,
        privateMemory,
      ),
      clonedRepoIds: [],
    }),
  };
}

function isHostDirect(
  variant: WorkspaceCreationVariant,
): variant is HostDirectWorkspaceCreationVariant {
  return variant.kind === 'cloud-project-multi-repo';
}

async function admitCreation(
  variant: WorkspaceCreationVariant,
  inspectFolder = true,
): Promise<void> {
  if (isHostDirect(variant))
    return admitImportFolder(variant.path, inspectFolder, files);
  return admitWorkspaceCreation(variant, inspectFolder, files);
}

async function runCreation(
  variant: WorkspaceCreationVariant,
  privateMemory: boolean,
): Promise<WorkspaceCreationOutcome> {
  switch (variant.kind) {
    case 'cloud-project-multi-repo':
      return {
        workspace: await registerCloudProjectMultiRepoWorkspace(variant),
        clonedRepoIds: variant.repositories.map((repo) => repo.id),
      };
    default:
      return routeWorkspaceCreation(variant, creationRoutes(privateMemory));
  }
}

export function createWorkspace(
  request: WorkspaceCreationRequest & { idempotencyKey: string },
  parentCommit?: W5CommitOptions,
): Promise<WorkspaceCreationReceiptOutcome>;
export function createWorkspace(
  request: WorkspaceCreationRequest & { idempotencyKey?: undefined },
  parentCommit?: W5CommitOptions,
): Promise<WorkspaceCreationOutcome>;
export function createWorkspace(
  request: WorkspaceCreationRequest,
  parentCommit?: W5CommitOptions,
): Promise<WorkspaceCreationOutcome | WorkspaceCreationReceiptOutcome>;
export function createWorkspace(
  request: WorkspaceCreationRequest,
  parentCommit?: W5CommitOptions,
): Promise<WorkspaceCreationOutcome | WorkspaceCreationReceiptOutcome> {
  return withStorageAdmission(PROJECT_W5_STORAGE, async () => {
    await admitCreation(request.variant, request.idempotencyKey === undefined);
    const expectedRevisions: W5CommitOptions['expectedRevisions'] =
      request.expectedRevision === undefined
        ? undefined
        : [
            {
              resource: { kind: 'workspaces' },
              revision: request.expectedRevision,
            },
          ];
    const execute = async (
      binding: W5CommitOptions,
      attempt?: W5KeyedAttempt,
    ): Promise<WorkspaceCreationOutcome> => {
      const outcome = await withWorkspaceCreationCommit(
        parentCommit ?? { ...binding, expectedRevisions },
        () => runCreation(request.variant, request.privateMemory === true),
        attempt ? (): void => attempt.beforeEffects() : undefined,
        attempt
          ? (error): void =>
              attempt.validate(() => {
                throw error;
              })
          : undefined,
      );
      const scriptActionsOperationId = await afterWorkspaceCreationCommit(
        afterCommit,
        {
          workspace: outcome.workspace,
          source: request.source,
          addsScriptActions: !isHostDirect(request.variant),
        },
      );
      if (scriptActionsOperationId !== undefined)
        outcome.scriptActionsOperationId = scriptActionsOperationId;
      return outcome;
    };
    if (request.idempotencyKey === undefined)
      return execute({ operation: 'core.workspace.create' });
    const { operation, parameters } = isHostDirect(request.variant)
      ? { operation: 'core.workspace.import', parameters: request.variant }
      : workspaceCreationKeyedRequest(request.variant);
    return runKeyedW5Operation(
      {
        caller: request.receiptCaller ?? `desktop-host:${request.source}`,
        operation,
        idempotencyKey: request.idempotencyKey,
        parameters: request.privateMemory
          ? { parameters, privateMemory: true }
          : parameters,
        admit: () => admitCreation(request.variant),
        isPreEffectRefusal: (error) =>
          error instanceof CloneCancelledError ||
          error instanceof WorkspaceCreationRefusedError ||
          error instanceof ImportFolderNotFoundError ||
          error instanceof CoworkWorkspaceRecordRefusedError ||
          error instanceof IdentifierValidationError ||
          error instanceof WorkspaceIdentityInUseError,
      },
      (outcome) => receiptOutcomeSchema.parse(outcome),
      async (binding, attempt) => {
        const result = await execute(binding, attempt);
        const outcome = projectReceiptOutcome(
          result.workspace,
          result.clonedRepoIds,
          result.scriptActionsOperationId,
        );
        await withW5Commit({ ...binding, outcome }, async () => {});
        return outcome;
      },
    );
  });
}
