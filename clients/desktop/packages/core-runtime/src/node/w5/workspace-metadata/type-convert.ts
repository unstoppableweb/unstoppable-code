import { isAbsolute } from 'node:path';
import { CanopyOperationError } from '../../../runtime/errors';
import { IdentifierValidationError } from '../../identifiers';
import { CoreLifecycleRefusedError } from '../../workspace/source-composition-wire-errors';
import { w5ExpectedRevision } from '../boundary-operation';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from '../commit-log-file-store';
import type { W5CommitOptions } from '../commit-scope';
import {
  admitW5Composition,
  createW5CompositionLocks,
} from '../composition-operation';
import { W5RecordOverloadedError } from '../file-store';
import type { WorkspaceIndexRepository } from '../workspace-index-repository';
import type {
  WorkspaceManifestRead,
  WorkspaceManifestRepository,
} from '../workspace-manifest-repository';
import type { WorktreeListRead } from '../worktree-list-repository';
import { applyW5SingleRepoConversion } from './manifest-edit';
import type {
  W5WorkspaceCommandHost,
  W5WorkspaceCommandStorage,
} from './ports';

export type WorkspaceTypeConvertSource = 'desktop';

export interface WorkspaceSingleRepoConversionRequest {
  workspaceId: string;
  expectedRevision?: number;
  idempotencyKey: string;
  source: WorkspaceTypeConvertSource;
}

export interface WorkspaceSingleRepoConversionResult {
  workspaceId: string;
  kind: 'single_repo';
}

export interface W5CanopyJsonWritePort {
  read(repoPath: string): Promise<Record<string, unknown> | null>;
  write(repoPath: string, file: Record<string, unknown>): Promise<void>;
}

export interface WorkspaceSingleRepoConversionHost extends W5WorkspaceCommandHost<WorkspaceTypeConvertSource> {
  index: Pick<WorkspaceIndexRepository, 'read' | 'update'>;
  manifest: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
  readWorktrees(workspaceId: string): Promise<WorktreeListRead>;
  storage: W5WorkspaceCommandStorage;
  resolveReferenceRepoPath(sourceRepoPath: string): Promise<string>;
  canopyJson: W5CanopyJsonWritePort;
}

const HAS_WORKTREES_REFUSAL =
  'Remove all worktrees before converting this project';
const WORKTREES_UNAVAILABLE_REFUSAL =
  "Couldn't read this project's worktrees, so it wasn't converted. Try again.";
const CONFIGURATION_UNAVAILABLE_REFUSAL =
  "Couldn't read this project's settings, so it wasn't converted. Try again.";
const RELATIVE_SOURCE_REFUSAL =
  "This project's source repository isn't recorded as a full path, so it wasn't converted.";
const SOURCE_UNREADABLE_REFUSAL =
  "Couldn't read this project's repository settings, so it wasn't converted. Try again.";
const INDEX_UNAVAILABLE_REFUSAL =
  "Couldn't read the project list, so this project wasn't converted. Try again.";

function refuse(
  reason: ConstructorParameters<typeof CoreLifecycleRefusedError>[0],
  message: string,
): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError(reason, message);
}

function notFound(workspaceId: string): CoreLifecycleRefusedError {
  return refuse('not-found', `Project ${workspaceId} not found`);
}

function isPreEffectRefusal(error: unknown): boolean {
  return (
    error instanceof CoreLifecycleRefusedError ||
    error instanceof W5RevisionConflictError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof W5RecordOverloadedError ||
    error instanceof IdentifierValidationError ||
    error instanceof CanopyOperationError
  );
}

interface Admitted {
  sourceRepoPath: string;
}

export function createWorkspaceSingleRepoConversionCommand(
  host: WorkspaceSingleRepoConversionHost,
): (
  request: WorkspaceSingleRepoConversionRequest,
) => Promise<WorkspaceSingleRepoConversionResult> {
  const locks = createW5CompositionLocks(host.paths);

  async function assertNoWorktrees(workspaceId: string): Promise<void> {
    const worktrees = await host.readWorktrees(workspaceId);
    if (
      worktrees.authority === 'unreadable' ||
      (worktrees.authority === 'ok' && !worktrees.complete)
    )
      throw refuse('worktrees-unavailable', WORKTREES_UNAVAILABLE_REFUSAL);
    if (worktrees.authority === 'ok' && worktrees.worktrees.length > 0)
      throw refuse('has-worktrees', HAS_WORKTREES_REFUSAL);
  }

  async function admit(
    workspaceId: string,
    expectedRevision: number | undefined,
  ): Promise<Admitted> {
    await host.checkExpectedRevision(
      { kind: 'workspace', workspaceId },
      expectedRevision,
    );
    const index = await host.index.read();
    if (index.authority === 'unreadable')
      throw refuse('index-unavailable', INDEX_UNAVAILABLE_REFUSAL);
    const entry = index.entries.find((item) => item.id === workspaceId);
    if (!entry || entry.type !== 'multi-repo') throw notFound(workspaceId);
    await assertNoWorktrees(workspaceId);
    const manifest = await host.manifest.read(workspaceId);
    if (manifest.authority === 'absent') throw notFound(workspaceId);
    if (manifest.authority === 'unreadable')
      throw refuse(
        'configuration-unavailable',
        CONFIGURATION_UNAVAILABLE_REFUSAL,
      );
    const { sourceRepoPath } = manifest.document;
    if (typeof sourceRepoPath !== 'string' || sourceRepoPath.length === 0)
      throw refuse(
        'no-source-repository',
        'Project does not have a source repository',
      );
    if (!isAbsolute(sourceRepoPath))
      throw refuse('source-unavailable', RELATIVE_SOURCE_REFUSAL);
    return { sourceRepoPath };
  }

  async function stripManifestRepos(
    referenceRepoPath: string,
    beforeEffects: () => void,
  ): Promise<void> {
    let stored: Record<string, unknown> | null;
    try {
      stored = await host.canopyJson.read(referenceRepoPath);
    } catch (error) {
      throw new CoreLifecycleRefusedError(
        'source-unavailable',
        error instanceof Error && error.message.length > 0
          ? error.message
          : SOURCE_UNREADABLE_REFUSAL,
        error,
      );
    }
    const current = stored ?? { version: 1, repos: [] };
    const next: Record<string, unknown> = { ...current, version: 1 };
    delete next.repos;
    beforeEffects();
    await host.canopyJson.write(referenceRepoPath, next);
  }

  async function recordConversion(
    workspaceId: string,
    referenceRepoPath: string,
    commit: W5CommitOptions,
  ): Promise<void> {
    await host.withCommit(
      {
        ...commit,
        fenceLockedFiles: true,
        locks: locks({
          index: true,
          manifests: [workspaceId],
          lists: [workspaceId],
        }),
        outcome: null,
      },
      async () => {
        await assertNoWorktrees(workspaceId);
        await host.index.update(({ entries }) => {
          const target = entries.find((entry) => entry.id === workspaceId);
          if (!target) throw notFound(workspaceId);
          return {
            result: undefined,
            entries: entries.map((entry) =>
              entry === target ? { ...entry, type: 'single-repo' } : entry,
            ),
          };
        });
        await host.manifest.serialize(workspaceId, async () => {
          const read: WorkspaceManifestRead =
            await host.manifest.read(workspaceId);
          if (read.authority === 'absent') throw notFound(workspaceId);
          if (read.authority === 'unreadable')
            throw refuse(
              'configuration-unavailable',
              CONFIGURATION_UNAVAILABLE_REFUSAL,
            );
          await host.manifest.replaceDocument(
            workspaceId,
            applyW5SingleRepoConversion(read.document, referenceRepoPath),
            read,
          );
        });
      },
    );
  }

  return function convertToSingleRepo(request) {
    const { workspaceId, expectedRevision, idempotencyKey } = request;
    host.validateId(workspaceId, 'workspaceId');
    const resource = { kind: 'workspace', workspaceId } as const;
    const result: WorkspaceSingleRepoConversionResult = {
      workspaceId,
      kind: 'single_repo',
    };
    const admitted: { value?: Admitted } = {};
    return host.decision.admitStorage(
      [host.storage.index, host.storage.manifest],
      () =>
        host.decision.runKeyed(
          {
            caller: host.decision.caller(request.source),
            operation: 'core.workspace.type.convert',
            idempotencyKey,
            parameters: { workspaceId, targetType: 'single-repo' },
            admit: async () => {
              admitted.value = await admit(workspaceId, expectedRevision);
            },
            isPreEffectRefusal: (error) =>
              isPreEffectRefusal(error) || host.decision.isHostRefusal(error),
          },
          (outcome) => {
            if (outcome !== null)
              throw new Error('Invalid saved conversion outcome');
            return result;
          },
          async (commit, attempt) => {
            if (!admitted.value)
              throw new Error('A keyed conversion was not admitted');
            const { sourceRepoPath } = admitted.value;
            const referenceRepoPath = await admitW5Composition(
              attempt,
              async () => {
                await assertNoWorktrees(workspaceId);
                const reference =
                  await host.resolveReferenceRepoPath(sourceRepoPath);
                await stripManifestRepos(reference, attempt.beforeEffects);
                return reference;
              },
            );
            await recordConversion(workspaceId, referenceRepoPath, {
              ...commit,
              expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
            });
            return result;
          },
        ),
    );
  };
}
