import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol';
import {
  CORE_HOOK_CONFIG_GRANTS,
  CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
  CoreHookConfigSourcesListResultSchema,
  isHookKeyPaused,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorKind,
  type CanopyErrorPayload,
  type CanopyRetryDirective,
  type CoreHookConfigSummary,
  type CoreHookSourceTarget,
} from '@canopy/protocol/canopy-core';
import {
  HOOK_TRIGGER_DISPLAY_LABELS,
  isHookTriggerName,
} from '@canopy/protocol/hook-triggers';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { StorageWriteRefusedError } from '../../storage';
import { githubPrStateSnapshotPaths } from '../github/pr-state-store';
import { IdentifierValidationError, validateId } from '../identifiers';
import {
  W5CommitLogError,
  W5CommitRefusedError,
} from '../w5/commit-log/errors';
import { W5CommitLogHostError } from '../w5/commit-log-host';
import {
  W5FileWriteRefusedError,
  W5RevisionConflictError,
} from '../w5/commit-log-file-store';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  createW5DaemonMetadataBinding,
  W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
  type W5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from '../w5/workspace-metadata/daemon-binding';
import { type StoredHookActionGuard } from '../w5/workspace-metadata/hook-change';
import { normalizePausedHookKeys } from '../w5/workspace-metadata/hook-pause';
import {
  ScriptHookSettingsRefusedError,
  type WorkspaceHooksChange,
} from '../w5/workspace-metadata/settings';
import { w5PathFreeMessage } from '../w5/workspace-metadata/wire-errors';
import { WorkspaceIndexUnreadableError } from '../w5/workspace-index-repository';
import { worktreeStorageKeyOfRow } from '../w5/worktree-storage-keys';
import { CoreWorkspaceAddressRefusedError } from '../workspace/metadata-wire-errors';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import { readWorktreeList } from '../workspace/read-formats';
import type { WorkspaceConfigNormalizer } from '../workspace/workspace-config-normalizer';
import type {
  HookAction,
  HookInputMap,
} from '../workspace/workspace-config-types';
import {
  createCoreInitiatedWorkSourceHandlers,
  resolveLayeredHookSources,
  type CoreHookSourceHost,
  type HookSourceMap,
} from './hook-sources';

/*
 * Daemon-hosted `core.hookConfig.*` module (CAN-9909 / CAN-3166).
 *
 * Serves all hooks-configuration reads, saves, deletes, and worktree pause
 * mutations directly on `core-daemon` over W5 workspace manifests, worktree
 * lists, layered `canopy.json` sources, and persisted PR tracking snapshots.
 */

const CORE_HOOK_CONFIG_READ_OPERATIONS: readonly string[] = [
  'core.hookConfig.sources.list',
  'core.hookConfig.list',
  'core.hookConfig.paused.get',
];

export const CORE_HOOK_CONFIG_WRITE_OPERATIONS: readonly string[] = [
  'core.hookConfig.save',
  'core.hookConfig.delete',
  'core.hookConfig.pause.change',
  'core.hookConfig.pause.set',
];

export const CORE_HOOK_CONFIG_OPERATIONS: readonly string[] = [
  ...CORE_HOOK_CONFIG_READ_OPERATIONS,
  ...CORE_HOOK_CONFIG_WRITE_OPERATIONS,
];

export const CORE_HOOK_CONFIG_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_HOOK_CONFIG_GRANTS.read, CORE_HOOK_CONFIG_GRANTS.write];

const PROJECT_REPO_STORAGE_KEY = 'project-root';
const MANUAL_RUN_REQUIRES_ACTIVE_PR = 'Manual run requires an active PR';
const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";
const MALFORMED_CONTEXT_MESSAGE =
  "Couldn't save these hooks because the account they run as wasn't readable. Try again.";
const READ_ONLY_SCOPE_MESSAGE =
  'Shared-container recipient workspaces are read-only';
const RESERVED_WORKSPACE_MESSAGE =
  'This workspace identifier is reserved and cannot be modified.';

export interface DaemonHookConfigModuleOptions {
  readonly dataRoot: string;
  readonly hookSourceHost: CoreHookSourceHost<HookAction>;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly isStoredHookAction: StoredHookActionGuard;
  readonly w5?: W5DaemonMetadataBindingOptions;
  /**
   * The daemon's instruction guard, run when a new key is admitted (a
   * same-key retry replays first) and released once settled.
   */
  readonly guard?: RuntimeInstructionGuard;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function titleCaseIdentifier(value: string): string {
  const formatted = value
    .split(/[^A-Za-z0-9]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment[0].toUpperCase() + segment.slice(1))
    .join(' ');
  return formatted.length > 0 ? formatted : value;
}

function triggerDisplayName(triggerName: string): string {
  return isHookTriggerName(triggerName)
    ? HOOK_TRIGGER_DISPLAY_LABELS[triggerName]
    : titleCaseIdentifier(triggerName);
}

function hookKeyFor(
  target: 'project' | 'workspace-root' | 'workspace-repo',
  triggerName: string,
  repoId?: string,
): string {
  if (target === 'workspace-root') return `workspace-root:${triggerName}`;
  if (target === 'workspace-repo')
    return `workspace-repo:${repoId}:${triggerName}`;
  return `project:${triggerName}`;
}

/** Matches `isSnapshot` in `packages/core-runtime/src/node/github/pr-state/hook-state.ts`. */
function isPersistedPrSnapshot(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.repository) || !isRecord(value.pr)) {
    return false;
  }
  return (
    value.version === 1 &&
    value.provider === 'github' &&
    typeof value.capturedAt === 'string' &&
    typeof value.includesComments === 'boolean' &&
    typeof value.includesReviews === 'boolean' &&
    typeof value.includesReviewComments === 'boolean' &&
    typeof value.repository.owner === 'string' &&
    typeof value.repository.name === 'string' &&
    typeof value.pr.id === 'number' &&
    typeof value.pr.number === 'number'
  );
}

async function hasActivePrSnapshot(
  dataRoot: string,
  workspaceId: string,
  worktreeStorageKey: string,
  target: 'project' | 'workspace-root' | 'workspace-repo',
  repoId?: string,
): Promise<boolean> {
  const repoStorageKey =
    target === 'project'
      ? PROJECT_REPO_STORAGE_KEY
      : target === 'workspace-root'
        ? WORKSPACE_ROOT_REPO_ID
        : (repoId ?? null);
  if (!repoStorageKey) return false;
  const worktreeDataDir = join(
    dataRoot,
    'workspaces',
    workspaceId,
    'worktree-data',
    worktreeStorageKey,
  );
  const { currentSnapshotPath: snapshotPath } = githubPrStateSnapshotPaths(
    worktreeDataDir,
    repoStorageKey,
  );
  try {
    const raw = await readFile(snapshotPath, 'utf8');
    return isPersistedPrSnapshot(JSON.parse(raw));
  } catch {
    return false;
  }
}

const WORKTREE_LIST_UNAVAILABLE_MESSAGE =
  "This worktree's hooks couldn't be read because its worktree list couldn't be read. Try again.";
const HOOK_SOURCES_UNAVAILABLE_MESSAGE =
  "This worktree's hooks couldn't be read. Try again.";

/** Whether a worktree list read cannot prove a row is absent. */
function worktreeListUnserved(
  list: Awaited<ReturnType<typeof readWorktreesForWorkspace>>,
): boolean {
  if (list.authority === 'absent') return false;
  return list.authority !== 'ok' || !list.complete;
}

async function readWorktreesForWorkspace(
  dataRoot: string,
  workspaceId: string,
): Promise<ReturnType<typeof readWorktreeList>> {
  const path = join(dataRoot, 'workspaces', workspaceId, 'worktrees.json');
  const file = await readNodeW5File(path);
  return readWorktreeList(file, workspaceId);
}

function admitHostContext(
  value: string | null | undefined,
): string | null | undefined {
  if (typeof value === 'string' && parseWorkspaceContext(value) === null) {
    throw new ScriptHookSettingsRefusedError(
      'invalid-request',
      MALFORMED_CONTEXT_MESSAGE,
    );
  }
  return value;
}

async function admitWorkspace(
  binding: W5DaemonMetadataBinding,
  workspaceId: string,
): Promise<void> {
  const { entries, authority, unreadableRowIds } = await binding.index.read();
  if (authority === 'unreadable') {
    throw new CoreWorkspaceAddressRefusedError(
      'index-unavailable',
      INDEX_UNAVAILABLE_MESSAGE,
    );
  }
  const readable = entries.filter((entry) => entry.id === workspaceId).length;
  const unreadable = (unreadableRowIds ?? []).filter(
    (id) => id === workspaceId,
  ).length;
  if (readable + unreadable > 1) {
    throw new CoreWorkspaceAddressRefusedError(
      'duplicate-workspace',
      `More than one project is stored as ${workspaceId}. Repair the project list and try again.`,
    );
  }
  if (readable === 0) {
    throw new CoreWorkspaceAddressRefusedError(
      'not-found',
      `Project ${workspaceId} not found.`,
    );
  }
}

function checkWritableWorkspaceId(workspaceId: string): void {
  if (workspaceId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID) {
    throw new ScriptHookSettingsRefusedError(
      'read-only-scope',
      READ_ONLY_SCOPE_MESSAGE,
    );
  }
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId)) {
    throw new ScriptHookSettingsRefusedError(
      'invalid-request',
      RESERVED_WORKSPACE_MESSAGE,
    );
  }
}

function makeKeyedError(
  kind: CanopyErrorKind,
  message: string,
  retry: CanopyRetryDirective,
  code?: CanopyErrorPayload['code'],
  details?: CanopyErrorPayload['details'],
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      message: w5PathFreeMessage(message),
      retry,
      ...(code !== undefined ? { code } : {}),
      ...(details !== undefined ? { details } : {}),
    },
    cause,
  );
}

function mapKeyedMutationError(
  error: unknown,
  mode: 'write' | 'pause',
): unknown {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof IdentifierValidationError) {
    return makeKeyedError(
      'invalid_argument',
      error.message,
      { kind: 'never' },
      undefined,
      { reason: 'invalid-request' },
      error,
    );
  }
  if (error instanceof ScriptHookSettingsRefusedError) {
    switch (error.reason) {
      case 'read-only-scope':
        return makeKeyedError(
          'failed_precondition',
          error.message,
          { kind: 'never' },
          'core.hookConfig.readOnly',
          { reason: error.reason },
          error,
        );
      case 'invalid-request':
        return makeKeyedError(
          'invalid_argument',
          error.message,
          { kind: 'never' },
          undefined,
          { reason: error.reason },
          error,
        );
      case 'not-found':
        return makeKeyedError(
          'not_found',
          error.message,
          { kind: 'never' },
          mode === 'write'
            ? 'core.hookConfig.repositoryNotFound'
            : 'core.hookConfig.notFound',
          { reason: error.reason },
          error,
        );
      case 'configuration-unavailable':
        return makeKeyedError(
          'failed_precondition',
          error.message,
          { kind: 'after_refresh', resource: 'workspace' },
          mode === 'write'
            ? 'core.hookConfig.configurationUnavailable'
            : undefined,
          { reason: error.reason },
          error,
        );
      case 'worktrees-unavailable':
        return makeKeyedError(
          'unavailable',
          error.message,
          { kind: 'same_idempotency_key' },
          mode === 'pause' ? 'core.hookConfig.worktreesUnavailable' : undefined,
          { reason: error.reason },
          error,
        );
    }
  }
  if (error instanceof CoreWorkspaceAddressRefusedError) {
    if (error.reason === 'not-found') {
      return makeKeyedError(
        'not_found',
        error.message,
        { kind: 'never' },
        'core.hookConfig.notFound',
        { reason: error.reason },
        error,
      );
    }
    if (error.reason === 'duplicate-workspace') {
      return makeKeyedError(
        'invalid_argument',
        error.message,
        { kind: 'never' },
        undefined,
        { reason: error.reason },
        error,
      );
    }
    return makeKeyedError(
      'failed_precondition',
      error.message,
      { kind: 'after_refresh', resource: 'workspace' },
      undefined,
      { reason: error.reason },
      error,
    );
  }
  if (error instanceof W5RevisionConflictError) {
    return makeKeyedError(
      'conflict',
      error.message,
      {
        kind: 'after_refresh',
        resource: mode === 'write' ? 'workspace' : 'worktree',
      },
      'core.hookConfig.revisionConflict',
      undefined,
      error,
    );
  }
  if (error instanceof W5CommitRefusedError) {
    switch (error.reason) {
      case 'key-reused':
        return makeKeyedError(
          'conflict',
          error.message,
          { kind: 'never' },
          'core.hookConfig.idempotencyKeyReused',
          undefined,
          error,
        );
      case 'in-progress':
        return makeKeyedError(
          'conflict',
          error.message,
          { kind: 'same_idempotency_key' },
          'core.hookConfig.requestInProgress',
          undefined,
          error,
        );
      case 'recovery-required':
        return makeKeyedError(
          'failed_precondition',
          error.message,
          { kind: 'never' },
          'core.hookConfig.recoveryRequired',
          undefined,
          error,
        );
      case 'outcome-expired':
        return makeKeyedError(
          'conflict',
          error.message,
          {
            kind: 'after_refresh',
            resource: mode === 'write' ? 'workspace' : 'worktree',
          },
          'core.hookConfig.outcomeExpired',
          undefined,
          error,
        );
      case 'revision-conflict':
        return makeKeyedError(
          'conflict',
          error.message,
          {
            kind: 'after_refresh',
            resource: mode === 'write' ? 'workspace' : 'worktree',
          },
          'core.hookConfig.revisionConflict',
          undefined,
          error,
        );
      default:
        return makeKeyedError(
          'failed_precondition',
          error.message,
          { kind: 'never' },
          undefined,
          undefined,
          error,
        );
    }
  }
  if (
    error instanceof W5CommitLogError ||
    error instanceof W5CommitLogHostError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof WorkspaceIndexUnreadableError ||
    error instanceof StorageWriteRefusedError
  ) {
    return makeKeyedError(
      'unavailable',
      error.message,
      { kind: 'same_idempotency_key' },
      undefined,
      undefined,
      error,
    );
  }
  return error;
}

function mapHookActionsToStored(
  hooks: Record<string, readonly unknown[] | null> | undefined,
  isStoredHookAction: StoredHookActionGuard,
): HookInputMap | undefined {
  if (hooks === undefined) return undefined;
  const converted: HookInputMap = {};
  for (const [trigger, actions] of Object.entries(hooks)) {
    if (actions === null) {
      converted[trigger] = null;
      continue;
    }
    const stored: HookAction[] = [];
    for (const action of actions) {
      if (!isStoredHookAction(action)) {
        throw new ScriptHookSettingsRefusedError(
          'invalid-request',
          'A hook action is not valid.',
        );
      }
      stored.push(action);
    }
    converted[trigger] = stored;
  }
  return converted;
}

function unservedWrite(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Hook configuration writes are unavailable on this host.',
    retry: { kind: 'never' },
  });
}

/**
 * Namespaces a public `core.hookConfig.*` idempotency key inside the shared W5
 * `core.workspace.hooks.update` / `core.worktree.hooks.setPaused` receipt
 * tables so distinct public operations (`save` vs `delete`, `pause.change` vs
 * `pause.set`, and legacy W5 callers) never collide or cross-replay.
 */
function scopedW5IdempotencyKey(
  operation:
    | 'core.hookConfig.save'
    | 'core.hookConfig.delete'
    | 'core.hookConfig.pause.change'
    | 'core.hookConfig.pause.set',
  idempotencyKey: string,
): string {
  return `${operation}:${idempotencyKey}`;
}

export function createDaemonHookConfigModule(
  options: DaemonHookConfigModuleOptions,
): RuntimeModule {
  const { dataRoot, hookSourceHost, normalizer, isStoredHookAction } = options;
  const binding = options.w5
    ? createW5DaemonMetadataBinding(options.w5)
    : undefined;
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const sourceHandlers = createCoreInitiatedWorkSourceHandlers(hookSourceHost);

  async function resolveTargetHookMap(
    target: CoreHookSourceTarget,
    strict: boolean,
  ): Promise<HookSourceMap<HookAction>> {
    try {
      const read = await hookSourceHost.readLayers(target);
      return await resolveLayeredHookSources(read.layers, read.bindLocalHooks);
    } catch {
      if (strict) {
        throw new ScriptHookSettingsRefusedError(
          'configuration-unavailable',
          HOOK_SOURCES_UNAVAILABLE_MESSAGE,
        );
      }
      return {};
    }
  }

  async function assertWorktreeRowReadable(
    workspaceId: string,
    worktreeId: string,
  ): Promise<void> {
    validateId(workspaceId, 'workspaceId');
    validateId(worktreeId, 'worktreeId');
    const list = await readWorktreesForWorkspace(dataRoot, workspaceId);
    const found =
      list.authority === 'ok' &&
      list.worktrees.some((row) => row.uuid === worktreeId);
    if (!found && worktreeListUnserved(list)) {
      throw new ScriptHookSettingsRefusedError(
        'worktrees-unavailable',
        WORKTREE_LIST_UNAVAILABLE_MESSAGE,
      );
    }
  }

  /**
   * The worktree's hooks. `core.hookConfig.list` is best effort: a source it
   * cannot read lists no hooks. `strict` (pause.change) refuses instead, so a
   * failed or partial read never looks like a worktree without hooks.
   */
  async function listWorktreeHooks(
    workspaceId: string,
    worktreeId: string,
    strict = false,
  ): Promise<CoreHookConfigSummary[]> {
    validateId(workspaceId, 'workspaceId');
    validateId(worktreeId, 'worktreeId');

    // Read workspace index + manifest from W5 files on dataRoot.
    const indexEntries = binding
      ? (await binding.index.read()).entries
      : undefined;
    const indexEntry = indexEntries?.find((entry) => entry.id === workspaceId);
    if (binding && !indexEntry) return [];
    if (indexEntry?.type === 'cowork') return [];

    let rawManifest: WorkspaceManifestRead;
    try {
      rawManifest = await manifests.read(workspaceId);
    } catch {
      if (strict) {
        throw new ScriptHookSettingsRefusedError(
          'configuration-unavailable',
          HOOK_SOURCES_UNAVAILABLE_MESSAGE,
        );
      }
      return [];
    }
    const { config } = normalizer.normalizeWorkspaceConfig(rawManifest);
    if (config.type === 'cowork') return [];

    const worktreeList = await readWorktreesForWorkspace(dataRoot, workspaceId);
    const worktreeRow =
      worktreeList.authority === 'ok'
        ? worktreeList.worktrees.find((row) => row.uuid === worktreeId)
        : undefined;
    if (strict && !worktreeRow && worktreeListUnserved(worktreeList)) {
      throw new ScriptHookSettingsRefusedError(
        'worktrees-unavailable',
        WORKTREE_LIST_UNAVAILABLE_MESSAGE,
      );
    }
    const pausedHookKeys = new Set(
      normalizePausedHookKeys(
        Array.isArray(worktreeRow?.pausedHookKeys)
          ? worktreeRow.pausedHookKeys
          : [],
      ),
    );
    const storageKey = worktreeRow
      ? worktreeStorageKeyOfRow(worktreeRow)
      : worktreeId;

    const availabilityFor = async (
      target: 'project' | 'workspace-root' | 'workspace-repo',
      repoId?: string,
    ): Promise<
      Pick<CoreHookConfigSummary, 'runDisabled' | 'runDisabledReason'>
    > => {
      const hasPr = await hasActivePrSnapshot(
        dataRoot,
        workspaceId,
        storageKey,
        target,
        repoId,
      );
      return hasPr
        ? {}
        : {
            runDisabled: true,
            runDisabledReason: MANUAL_RUN_REQUIRES_ACTIVE_PR,
          };
    };

    if (config.type === 'single-repo') {
      const hooks = await resolveTargetHookMap(
        {
          kind: 'project',
          workspaceId,
          worktreeId,
        },
        strict,
      );
      const rows = Object.entries(hooks).flatMap(([triggerName, field]) => {
        const actions = field.actions;
        if (!actions || actions.length === 0) return [];
        const key = hookKeyFor('project', triggerName);
        return [
          {
            workspaceLocalId: workspaceId,
            worktreeLocalId: worktreeId,
            hookId: key,
            hookKey: key,
            name: triggerDisplayName(triggerName),
            triggerName,
            target: 'project' as const,
            source: 'project',
            paused: isHookKeyPaused(pausedHookKeys, key),
          },
        ];
      });
      return Promise.all(
        rows.map(async (row) => ({
          ...row,
          ...(await availabilityFor(row.target)),
        })),
      );
    }

    const rootHooks = await resolveTargetHookMap(
      {
        kind: 'workspace-root',
        workspaceId,
        worktreeId,
      },
      strict,
    );
    const rootRows: CoreHookConfigSummary[] = Object.entries(rootHooks).flatMap(
      ([triggerName, field]) => {
        const actions = field.actions;
        if (!actions || actions.length === 0) return [];
        const key = hookKeyFor('workspace-root', triggerName);
        return [
          {
            workspaceLocalId: workspaceId,
            worktreeLocalId: worktreeId,
            hookId: key,
            hookKey: key,
            name: `${WORKSPACE_ROOT_REPO_NAME} — ${triggerDisplayName(triggerName)}`,
            triggerName,
            target: 'workspace-root' as const,
            source: 'workspace-root',
            paused: isHookKeyPaused(pausedHookKeys, key),
          },
        ];
      },
    );

    const repoRows = await Promise.all(
      config.repos.map(async (repo): Promise<CoreHookConfigSummary[]> => {
        const hooks = await resolveTargetHookMap(
          {
            kind: 'workspace-repo',
            workspaceId,
            repoId: repo.id,
            worktreeId,
          },
          strict,
        );
        return Object.entries(hooks).flatMap(([triggerName, field]) => {
          const actions = field.actions;
          if (!actions || actions.length === 0) return [];
          const key = hookKeyFor('workspace-repo', triggerName, repo.id);
          return [
            {
              workspaceLocalId: workspaceId,
              worktreeLocalId: worktreeId,
              hookId: key,
              hookKey: key,
              name: `${repo.name} — ${triggerDisplayName(triggerName)}`,
              triggerName,
              target: 'workspace-repo' as const,
              repoId: repo.id,
              repoName: repo.name,
              source: repo.name,
              paused: isHookKeyPaused(pausedHookKeys, key),
            },
          ];
        });
      }),
    );

    const allRows = [...rootRows, ...repoRows.flat()];
    return Promise.all(
      allRows.map(async (row) => ({
        ...row,
        ...(await availabilityFor(row.target, row.repoId)),
      })),
    );
  }

  async function withWriteGuard<T>(
    operation: string,
    params: unknown,
    context: Parameters<RuntimeInstructionGuard>[2],
    run: (admitNewKey: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const releases: (() => void)[] = [];
    const admitNewKey = async (): Promise<void> => {
      const release = await options.guard?.(operation, params, context);
      if (release) releases.push(release);
    };
    try {
      return await run(admitNewKey);
    } finally {
      for (const release of releases) release();
    }
  }

  return defineRuntimeModule({
    name: 'core.hookConfig',
    plane: 'core',
    definitions: {
      queries: CORE_HOOK_CONFIG_QUERY_DEFINITIONS,
      instructions: CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.hookConfig.sources.list': async (params, context) => {
          try {
            const raw = await sourceHandlers.queries[
              'core.initiatedWork.source.list'
            ]({ sourceKind: 'hook', target: params.target }, context);
            return CoreHookConfigSourcesListResultSchema.parse(raw);
          } catch (error) {
            if (
              error instanceof CanopyOperationError &&
              error.payload.code === 'core.initiatedWork.source.invalidTarget'
            ) {
              throw new CanopyOperationError(
                {
                  ...error.payload,
                  code: 'core.hookConfig.invalidTarget',
                },
                error.runtimeCause,
              );
            }
            throw error;
          }
        },
        'core.hookConfig.list': async (params) => {
          try {
            const hooks = await listWorktreeHooks(
              params.workspaceId,
              params.worktreeId,
            );
            return { hooks };
          } catch (error) {
            if (error instanceof IdentifierValidationError) {
              throw new CanopyOperationError(
                {
                  kind: 'invalid_argument',
                  code: 'core.hookConfig.invalidTarget',
                  message: error.message,
                  retry: { kind: 'never' },
                },
                error,
              );
            }
            throw error;
          }
        },
        'core.hookConfig.paused.get': async (params) => {
          try {
            validateId(params.workspaceId, 'projectId');
            validateId(params.worktreeId, 'worktreeId');
            const list = await readWorktreesForWorkspace(
              dataRoot,
              params.workspaceId,
            );
            const worktree =
              list.authority === 'ok'
                ? list.worktrees.find(
                    (candidate) => candidate.uuid === params.worktreeId,
                  )
                : undefined;
            if (!worktree && worktreeListUnserved(list)) {
              // The paused set is authoritative (hook-pause.ts): a list that
              // could not be read, or a partial one missing this row, is not
              // evidence the worktree is gone.
              throw new CanopyOperationError({
                kind: 'unavailable',
                message: WORKTREE_LIST_UNAVAILABLE_MESSAGE,
                retry: { kind: 'same_request' },
              });
            }
            if (!worktree) {
              throw new CanopyOperationError({
                kind: 'not_found',
                code: 'core.hookConfig.notFound',
                message: `Worktree ${params.worktreeId} not found in project ${params.workspaceId}`,
                retry: { kind: 'never' },
              });
            }
            return {
              pausedHookKeys: normalizePausedHookKeys(
                Array.isArray(worktree.pausedHookKeys)
                  ? worktree.pausedHookKeys
                  : [],
              ),
            };
          } catch (error) {
            if (error instanceof IdentifierValidationError) {
              throw new CanopyOperationError(
                {
                  kind: 'invalid_argument',
                  code: 'core.hookConfig.invalidTarget',
                  message: error.message,
                  retry: { kind: 'never' },
                },
                error,
              );
            }
            throw error;
          }
        },
      },
      instructions: {
        'core.hookConfig.save': async (params, context) => {
          if (!binding) unservedWrite();
          try {
            checkWritableWorkspaceId(params.workspaceId);
            const hostExecutionContext = admitHostContext(
              params._meta.hookExecutionContext,
            );
            const change: WorkspaceHooksChange =
              params.target.kind === 'workspace-repo'
                ? {
                    kind: 'repositories',
                    repos: params.target.repos.map((repo) => ({
                      repoId: repo.repoId,
                      hooks: mapHookActionsToStored(
                        repo.hooks,
                        isStoredHookAction,
                      ),
                    })),
                  }
                : {
                    kind: 'replace',
                    hooks: mapHookActionsToStored(
                      params.target.hooks,
                      isStoredHookAction,
                    ),
                  };

            await withWriteGuard(
              'core.hookConfig.save',
              params,
              context,
              async (admitNewKey) => {
                await binding
                  .forCall(context.caller.principalId, {
                    admitAddress: async () => {
                      await admitWorkspace(binding, params.workspaceId);
                      await admitNewKey();
                    },
                  })
                  .settings.updateHooks({
                    workspaceId: params.workspaceId,
                    ...(params.expectedRevision !== undefined
                      ? { expectedRevision: params.expectedRevision }
                      : {}),
                    change,
                    source: 'desktop',
                    idempotencyKey: scopedW5IdempotencyKey(
                      'core.hookConfig.save',
                      params._meta.idempotencyKey,
                    ),
                    ...(hostExecutionContext !== undefined
                      ? { hostExecutionContext }
                      : {}),
                  });
              },
            );
            return { saved: true as const };
          } catch (error) {
            throw mapKeyedMutationError(error, 'write');
          }
        },
        'core.hookConfig.delete': async (params, context) => {
          if (!binding) unservedWrite();
          try {
            checkWritableWorkspaceId(params.workspaceId);
            const change: WorkspaceHooksChange =
              params.target.kind === 'workspace-repo'
                ? {
                    kind: 'repositories',
                    repos: params.target.repoIds.map((repoId) => ({
                      repoId,
                      hooks: undefined,
                    })),
                  }
                : {
                    kind: 'replace',
                    hooks: undefined,
                  };

            await withWriteGuard(
              'core.hookConfig.delete',
              params,
              context,
              async (admitNewKey) => {
                await binding
                  .forCall(context.caller.principalId, {
                    admitAddress: async () => {
                      await admitWorkspace(binding, params.workspaceId);
                      await admitNewKey();
                    },
                  })
                  .settings.updateHooks({
                    workspaceId: params.workspaceId,
                    ...(params.expectedRevision !== undefined
                      ? { expectedRevision: params.expectedRevision }
                      : {}),
                    change,
                    source: 'desktop',
                    idempotencyKey: scopedW5IdempotencyKey(
                      'core.hookConfig.delete',
                      params._meta.idempotencyKey,
                    ),
                  });
              },
            );
            return { deleted: true as const };
          } catch (error) {
            throw mapKeyedMutationError(error, 'write');
          }
        },
        'core.hookConfig.pause.change': async (params, context) => {
          if (!binding) unservedWrite();
          try {
            checkWritableWorkspaceId(params.workspaceId);
            const outcome = await withWriteGuard(
              'core.hookConfig.pause.change',
              params,
              context,
              async (admitNewKey) => {
                const { outcome: pauseOutcome } = await binding
                  .forCall(context.caller.principalId, {
                    // Runs only for a new key, after the receipt lookup, so a
                    // same-key retry replays its saved outcome even when the
                    // live worktree list has since become unreadable.
                    admitAddress: async () => {
                      await admitWorkspace(binding, params.workspaceId);
                      // The change resolves its hooks from this worktree's
                      // row: a list that can't be read, or a partial one
                      // missing the row, refuses here before the fence or any
                      // write instead of reading as no hooks.
                      await assertWorktreeRowReadable(
                        params.workspaceId,
                        params.worktreeId,
                      );
                      await admitNewKey();
                    },
                  })
                  .setWorktreeHooksPaused({
                    workspaceId: params.workspaceId,
                    worktreeId: params.worktreeId,
                    ...(params.expectedRevision !== undefined
                      ? { expectedRevision: params.expectedRevision }
                      : {}),
                    change: { kind: params.kind, hookKeys: [] },
                    fingerprintParameters: {
                      kind: 'core.hookConfig.pause.change',
                      workspaceId: params.workspaceId,
                      worktreeId: params.worktreeId,
                      pauseKind: params.kind,
                      selection: params.selection,
                    },
                    resolveChange: async () => {
                      // Strict: an unreadable or partial read refuses the
                      // change instead of resolving to "no hooks".
                      const hooks = await listWorktreeHooks(
                        params.workspaceId,
                        params.worktreeId,
                        true,
                      );
                      const configuredHookKeys = hooks.map(
                        (hook) => hook.hookKey,
                      );
                      if (params.selection.kind === 'hook') {
                        const targetKey = params.selection.hookKey;
                        if (!configuredHookKeys.includes(targetKey)) {
                          throw new ScriptHookSettingsRefusedError(
                            'not-found',
                            `Hook ${targetKey} was not found.`,
                          );
                        }
                        return {
                          kind: params.kind,
                          hookKeys: [targetKey],
                          configuredHookKeys,
                        };
                      }
                      return {
                        kind: params.kind,
                        hookKeys: configuredHookKeys,
                        configuredHookKeys,
                      };
                    },
                    source: 'desktop',
                    idempotencyKey: scopedW5IdempotencyKey(
                      'core.hookConfig.pause.change',
                      params._meta.idempotencyKey,
                    ),
                  });
                return pauseOutcome;
              },
            );
            return {
              pausedHookKeys: outcome.pausedHookKeys,
              changed: outcome.changed,
            };
          } catch (error) {
            throw mapKeyedMutationError(error, 'pause');
          }
        },
        'core.hookConfig.pause.set': async (params, context) => {
          if (!binding) unservedWrite();
          try {
            checkWritableWorkspaceId(params.workspaceId);
            const outcome = await withWriteGuard(
              'core.hookConfig.pause.set',
              params,
              context,
              async (admitNewKey) => {
                const { outcome: pauseOutcome } = await binding
                  .forCall(context.caller.principalId, {
                    admitAddress: async () => {
                      await admitWorkspace(binding, params.workspaceId);
                      // As pause.change: the keys resolve against this
                      // worktree's hooks, so an unreadable list refuses here.
                      await assertWorktreeRowReadable(
                        params.workspaceId,
                        params.worktreeId,
                      );
                      await admitNewKey();
                    },
                  })
                  .setWorktreeHooksPaused({
                    workspaceId: params.workspaceId,
                    worktreeId: params.worktreeId,
                    ...(params.expectedRevision !== undefined
                      ? { expectedRevision: params.expectedRevision }
                      : {}),
                    change: {
                      kind: 'replace',
                      pausedHookKeys: params.pausedHookKeys,
                    },
                    // A key is stored only when it can match a hook
                    // (CAN-10338). Clearing needs no hooks read.
                    resolveChange: async () =>
                      params.pausedHookKeys.length === 0
                        ? { kind: 'replace', pausedHookKeys: [] }
                        : {
                            kind: 'replace',
                            pausedHookKeys: params.pausedHookKeys,
                            configuredHookKeys: (
                              await listWorktreeHooks(
                                params.workspaceId,
                                params.worktreeId,
                                true,
                              )
                            ).map((hook) => hook.hookKey),
                          },
                    fingerprintParameters: {
                      kind: 'core.hookConfig.pause.set',
                      workspaceId: params.workspaceId,
                      worktreeId: params.worktreeId,
                      pausedHookKeys: normalizePausedHookKeys(
                        params.pausedHookKeys,
                      ),
                    },
                    source: 'desktop',
                    idempotencyKey: scopedW5IdempotencyKey(
                      'core.hookConfig.pause.set',
                      params._meta.idempotencyKey,
                    ),
                  });
                return pauseOutcome;
              },
            );
            return {
              pausedHookKeys: outcome.pausedHookKeys,
              changed: outcome.changed,
            };
          } catch (error) {
            throw mapKeyedMutationError(error, 'pause');
          }
        },
      },
      streams: {},
    },
  });
}
