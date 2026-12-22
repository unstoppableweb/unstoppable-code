import {
  CoreWorkspaceSourceRepoInitializeResultSchema,
  type CanopyJsonValue,
  type CoreWorkspaceSourceRepoInitializeResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import { IdentifierValidationError, validateId } from '../../identifiers';
import { CoreLifecycleRefusedError } from '../../workspace/source-composition-wire-errors';
import type {
  HookOverrides,
  WorkspaceConfigFile,
} from '../../workspace/workspace-config-types';
import { w5ExpectedRevision } from '../boundary-operation';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from '../commit-log-file-store';
import { createW5CompositionLocks } from '../composition-operation';
import { isJsonObject, W5RecordOverloadedError } from '../file-store';
import type { WorkspaceIndexRepository } from '../workspace-index-repository';
import type {
  WorkspaceManifestRead,
  WorkspaceManifestRepository,
} from '../workspace-manifest-repository';
import { WORKSPACE_MANIFEST_KEYS } from './manifest-keys';
import type {
  W5WorkspaceCommandHost,
  W5WorkspaceCommandStorage,
} from './ports';

/*
 * `core.workspace.sourceRepo.initialize` on the daemon's W5 host (CAN-9912,
 * CAN-3819): two-phase keyed lifecycle (2D, reserve before Git).
 * Admission checks expectedRevision, workspace index uniqueness, and manifest
 * eligibility before reserving the key. Once reserved, the host builds the
 * portable manifest, creates and commits the managed source repository,
 * commits the W5 workspace manifest binding in one named decision, repairs
 * existing root worktrees, and finally records the keyed receipt outcome
 * (omitting the host path `sourceRepoPath` on the wire per A5).
 */

export type WorkspaceSourceRepoInitSource = 'desktop';

export interface WorkspaceSourceRepoInitRequest {
  readonly workspaceId: string;
  readonly expectedRevision?: number;
  readonly repoName?: string;
  readonly idempotencyKey: string;
  readonly source: WorkspaceSourceRepoInitSource;
  /** Present only for composition.promote. The new name and source binding
   * are published together, never as an initialized temporary project. */
  readonly promotionName?: string;
}

export interface SourceRepoLocalizedRepository {
  readonly id: string;
  readonly source: 'manifest' | 'local';
  readonly manifestUrl?: string;
  readonly hooks?: HookOverrides;
}

export interface PreparedWorkspaceSourceRepo {
  readonly sourceRepoPath: string;
  readonly manifest: Record<string, CanopyJsonValue>;
  readonly localizedRepos: readonly SourceRepoLocalizedRepository[];
  readonly workspaceHookOverlays?: HookOverrides;
  readonly warnings: CoreWorkspaceSourceRepoInitializeResult['warnings'];
}

export interface WorkspaceSourceRepoInitHost extends W5WorkspaceCommandHost<WorkspaceSourceRepoInitSource> {
  readonly index: Pick<WorkspaceIndexRepository, 'read' | 'update'>;
  readonly manifest: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
  readonly storage: W5WorkspaceCommandStorage;
  normalizeWorkspaceConfig(document: Record<string, unknown>): {
    readonly config: WorkspaceConfigFile;
  };
  prepareSourceRepo(request: {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly localConfig: WorkspaceConfigFile;
    readonly repoName?: string;
  }): Promise<PreparedWorkspaceSourceRepo>;
  repairExistingRootWorktrees(
    workspaceId: string,
    sourceRepoPath: string,
  ): Promise<void>;
}

const ALREADY_INITIALIZED_MESSAGE = 'Project already has a source repository';
const TEMPORARY_PROJECT_MESSAGE =
  'Promote this temporary project before initializing source control.';
const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't read the project list, so source control wasn't initialized. Try again.";
const CONFIGURATION_UNAVAILABLE_MESSAGE =
  "Couldn't read this project's settings, so source control wasn't initialized. Try again.";

const LEGACY_SCRIPT_KEYS = [
  'setupScript',
  'teardownScript',
  'runScript',
  'launchScript',
] as const;

function refuse(
  reason: ConstructorParameters<typeof CoreLifecycleRefusedError>[0],
  message: string,
): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError(reason, message);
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

function setOrderedKey(
  record: Record<string, unknown>,
  key: string,
  value: unknown,
  order: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...record };
  if (value === undefined) {
    delete next[key];
    return next;
  }
  if (key in next) {
    next[key] = value;
    return next;
  }
  const ordered: Record<string, unknown> = {};
  const targetIndex = order.indexOf(key);
  let inserted = false;
  for (const [existingKey, existingValue] of Object.entries(next)) {
    const existingIndex = order.indexOf(existingKey);
    if (
      !inserted &&
      targetIndex >= 0 &&
      existingIndex >= 0 &&
      existingIndex > targetIndex
    ) {
      ordered[key] = value;
      inserted = true;
    }
    ordered[existingKey] = existingValue;
  }
  if (!inserted) ordered[key] = value;
  return ordered;
}

/**
 * Applies `workspace.source.initialize` to a raw stored `workspace.json`
 * document while preserving every unrelated key and any repo added while
 * the source repository was being committed.
 */
export function applyW5SourceInitializationDocument(
  document: Readonly<Record<string, unknown>>,
  prepared: Pick<
    PreparedWorkspaceSourceRepo,
    'sourceRepoPath' | 'localizedRepos' | 'workspaceHookOverlays'
  >,
): Record<string, unknown> {
  const order = WORKSPACE_MANIFEST_KEYS;
  const localizedById = new Map(
    prepared.localizedRepos.map((repo) => [repo.id, repo]),
  );

  let next: Record<string, unknown> = { ...document };
  const rawRepos: readonly unknown[] = Array.isArray(document.repos)
    ? document.repos
    : [];
  const nextRepos: unknown[] = rawRepos.map((entry): unknown => {
    if (!isJsonObject(entry) || typeof entry.id !== 'string') return entry;
    const decided = localizedById.get(entry.id);
    if (!decided) return entry;
    const repoDoc: Record<string, unknown> = { ...entry };
    if (decided.source === 'manifest') {
      repoDoc.source = 'manifest';
      if (decided.manifestUrl !== undefined)
        repoDoc.manifestUrl = decided.manifestUrl;
      else delete repoDoc.manifestUrl;
      delete repoDoc.scripts;
      for (const legacyKey of LEGACY_SCRIPT_KEYS) delete repoDoc[legacyKey];
      if (decided.hooks !== undefined) repoDoc.hooks = decided.hooks;
      else delete repoDoc.hooks;
    } else {
      repoDoc.source = 'local';
      delete repoDoc.manifestUrl;
    }
    return repoDoc;
  });

  next = setOrderedKey(next, 'repos', nextRepos, order);
  next = setOrderedKey(next, 'scripts', undefined, order);
  for (const legacyKey of LEGACY_SCRIPT_KEYS)
    next = setOrderedKey(next, legacyKey, undefined, order);
  next = setOrderedKey(next, 'hooks', prepared.workspaceHookOverlays, order);
  next = setOrderedKey(next, 'sourceRepoPath', prepared.sourceRepoPath, order);
  return next;
}

interface AdmittedSourceInit {
  readonly workspaceName: string;
  readonly localConfig: WorkspaceConfigFile;
}

export function createWorkspaceSourceRepoInitCommand(
  host: WorkspaceSourceRepoInitHost,
): (
  request: WorkspaceSourceRepoInitRequest,
) => Promise<CoreWorkspaceSourceRepoInitializeResult> {
  const locks = createW5CompositionLocks(host.paths);

  async function admit(
    workspaceId: string,
    expectedRevision: number | undefined,
    promotionName: string | undefined,
  ): Promise<AdmittedSourceInit> {
    await host.checkExpectedRevision(
      { kind: 'workspace', workspaceId },
      expectedRevision,
    );
    const index = await host.index.read();
    if (index.authority === 'unreadable')
      throw refuse('index-unavailable', INDEX_UNAVAILABLE_MESSAGE);
    const matches = index.entries.filter((entry) => entry.id === workspaceId);
    if (matches.length === 0)
      throw refuse('not-found', `Project ${workspaceId} not found`);
    if (matches.length > 1 || index.unreadableRowIds?.includes(workspaceId))
      throw refuse(
        'duplicate-workspace',
        `Project ${workspaceId} appears more than once in the project list`,
      );
    const manifest: WorkspaceManifestRead =
      await host.manifest.read(workspaceId);
    if (manifest.authority === 'absent')
      throw refuse('not-found', `Project ${workspaceId} not found`);
    if (manifest.authority === 'unreadable')
      throw refuse(
        'configuration-unavailable',
        CONFIGURATION_UNAVAILABLE_MESSAGE,
      );
    const { config: localConfig } = host.normalizeWorkspaceConfig(
      manifest.document,
    );
    if (matches[0].type !== 'multi-repo' || localConfig.type !== 'multi-repo')
      throw refuse(
        'not-multi-repo',
        'Source control initialization requires a multi-repo project.',
      );
    if (promotionName !== undefined && !localConfig.temporary)
      throw refuse('not-temporary', 'The project is no longer temporary.');
    if (promotionName === undefined && localConfig.temporary)
      throw refuse('temporary', TEMPORARY_PROJECT_MESSAGE);
    if (localConfig.sourceRepoPath)
      throw refuse('already-initialized', ALREADY_INITIALIZED_MESSAGE);
    return {
      workspaceName: promotionName ?? (matches[0].name || workspaceId),
      localConfig,
    };
  }

  return function initializeSourceRepo(request) {
    const {
      workspaceId,
      expectedRevision,
      repoName,
      idempotencyKey,
      promotionName,
    } = request;
    if (promotionName !== undefined && !promotionName)
      throw refuse('invalid-request', 'Project name is required');
    validateId(workspaceId, 'workspaceId');
    const resource = { kind: 'workspace', workspaceId } as const;
    const admitted: { value?: AdmittedSourceInit } = {};

    return host.decision.admitStorage(
      [host.storage.index, host.storage.manifest],
      () =>
        host.decision.runKeyed(
          {
            caller: host.decision.caller(request.source),
            operation:
              promotionName === undefined
                ? 'core.workspace.sourceRepo.initialize'
                : 'core.workspace.composition.promote',
            idempotencyKey,
            parameters: {
              workspaceId,
              ...(promotionName !== undefined && { name: promotionName }),
              ...(repoName !== undefined ? { repoName } : {}),
            },
            admit: async () => {
              admitted.value = await admit(
                workspaceId,
                expectedRevision,
                promotionName,
              );
            },
            isPreEffectRefusal: (error) =>
              isPreEffectRefusal(error) || host.decision.isHostRefusal(error),
          },
          (outcome) =>
            CoreWorkspaceSourceRepoInitializeResultSchema.parse(outcome),
          async (commit, attempt) => {
            if (!admitted.value)
              throw new Error(
                'A keyed source repository initialization was not admitted.',
              );
            await host.checkExpectedRevision(resource, expectedRevision);
            attempt.beforeEffects();
            const prepared = await host.prepareSourceRepo({
              workspaceId,
              workspaceName: admitted.value.workspaceName,
              localConfig: admitted.value.localConfig,
              ...(repoName !== undefined ? { repoName } : {}),
            });

            // Phase 1: commit the workspace manifest binding in one named W5 decision.
            await host.withCommit(
              {
                operation: commit.operation,
                locks: locks({
                  index: promotionName !== undefined,
                  manifests: [workspaceId],
                }),
                expectedRevisions: w5ExpectedRevision(
                  resource,
                  expectedRevision,
                ),
              },
              async () => {
                if (promotionName !== undefined) {
                  await host.index.update(
                    ({ entries, authority, unreadableRowIds }) => {
                      const matches = entries.filter(
                        (entry) => entry.id === workspaceId,
                      );
                      if (
                        authority === 'unreadable' ||
                        unreadableRowIds?.includes(workspaceId) ||
                        matches.length !== 1 ||
                        matches[0].type !== 'multi-repo'
                      )
                        throw refuse(
                          'index-unavailable',
                          INDEX_UNAVAILABLE_MESSAGE,
                        );
                      return {
                        result: undefined,
                        entries: entries.map((entry) =>
                          entry.id === workspaceId
                            ? { ...entry, name: promotionName }
                            : entry,
                        ),
                      };
                    },
                  );
                }
                await host.manifest.serialize(workspaceId, async () => {
                  const read: WorkspaceManifestRead =
                    await host.manifest.read(workspaceId);
                  if (read.authority === 'absent')
                    throw refuse(
                      'not-found',
                      `Project ${workspaceId} not found`,
                    );
                  if (read.authority === 'unreadable')
                    throw refuse(
                      'configuration-unavailable',
                      CONFIGURATION_UNAVAILABLE_MESSAGE,
                    );
                  const current = host.normalizeWorkspaceConfig(read.document);
                  if (current.config.sourceRepoPath)
                    throw refuse(
                      'already-initialized',
                      ALREADY_INITIALIZED_MESSAGE,
                    );
                  if (
                    current.config.type !== 'multi-repo' ||
                    Boolean(current.config.temporary) !==
                      (promotionName !== undefined)
                  )
                    throw refuse(
                      'source-unavailable',
                      'The project changed during initialization.',
                    );
                  const document = applyW5SourceInitializationDocument(
                    read.document,
                    prepared,
                  );
                  if (promotionName !== undefined) {
                    delete document.temporary;
                    delete document.temporarySourceWorkspaceIds;
                    delete document.temporaryRepoIdentityKeys;
                  }
                  await host.manifest.replaceDocument(
                    workspaceId,
                    document,
                    read,
                  );
                });
              },
            );

            // Repair any existing root worktrees now that sourceRepoPath is committed.
            await host.repairExistingRootWorktrees(
              workspaceId,
              prepared.sourceRepoPath,
            );

            // Phase 2: save the portable outcome (no host path) in a receipt-only commit.
            const outcome = CoreWorkspaceSourceRepoInitializeResultSchema.parse(
              {
                workspaceId,
                manifest: prepared.manifest,
                warnings: prepared.warnings,
              },
            );
            await host.withCommit(
              {
                ...commit,
                locks: [],
                outcome,
              },
              () => Promise.resolve(undefined),
            );
            return outcome;
          },
        ),
    );
  };
}
