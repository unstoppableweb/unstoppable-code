import path from 'node:path';
import {
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
  CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
  MANAGED_DELEGATION_LIST_PAGE_MAX,
  type DelegationActivityEventsItem,
  type DelegationActivityListResult,
  type DelegationChangesGetResult,
  type DelegationChatParams,
  type DelegationLifetimeEventsItem,
  type DelegationLifetimeStatusResult,
  type DelegationModelPolicyCatalogResult,
  type DelegationRevisionParams,
  type DelegationRootsListResult,
  type DelegationScopeParams,
  type DelegationTranscriptGetParams,
  type DelegationTranscriptGetResult,
  type DelegationTranscriptPageParams,
  type DelegationTranscriptPageResult,
  type DelegationTreeGetResult,
  type DelegationWorktreeSummaryResult,
} from '@canopy/protocol/canopy-core';
import type {
  AgentDelegationSnapshot,
  AgentDelegationTranscript,
  AgentDelegationTranscriptItem,
  ManagedDelegationLifetimeStatus,
  ManagedDelegationTreeEntry,
} from '@canopy/protocol/delegation';
import type { ManagedDelegationPolicyCatalog } from '@canopy/protocol/delegation/model-policy';
import {
  MAX_MANAGED_DELEGATION_LIFETIME_LIMIT,
  managedDelegationEffectiveLifetimeLimit,
  normalizeManagedDelegationLifetimeLimit,
} from '@canopy/protocol/delegation/discovery';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '../../../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '../../../../runtime/types';
import { validateId } from '../../../identifiers';
import {
  isSavedWorktreeReference,
  worktreeStorageKey,
} from '../../../w5/worktree-storage-keys';
import { ChatDelegationLogs } from '../../storage/chat-delegation-log';
import { ChatStorageV2 } from '../../storage/chat-storage-v2';
import {
  DELEGATION_COMPATIBILITY_PAGE_LIMITS,
  type ChildStreamCompatibilityPageReply,
  type ChildStreamCompatibilityPageRequest,
  type DelegationRecordReadInput,
  type ResolvedDelegationGeneration,
} from '../../state/agents/delegation/record-reader-contract';
import {
  projectStoredDelegationSnapshot,
  type StoredDelegation,
} from '../broker';
import {
  DelegationReadMetadataError,
  type DelegationRecordReadMetadata,
} from '../record-read-metadata';
import { readDelegationLifetimeBaselineReadOnly } from '../lifetime-baseline';
import {
  delegationRecordLastActivityAt,
  legacyCurrentTranscript,
  legacyPrefixView,
  readMetadataOfRecord,
} from '../record-v3';
import { delegationHostOperatingSystem } from '../delegation-host-ports';
import { FileDelegationStorage } from '../storage';
import {
  type DelegationActivityStore,
  toDelegationChatActivity,
} from './activity-store';
import type { DelegationWorktreeReadWorker } from '../../../git/worker-delegation-worktree-reads';
import { delegationApplyState } from './worktree-apply-state';
import {
  DelegationLifetimeTracker,
  type DelegationLifetimeScope,
  type DelegationLifetimeSnapshot,
} from './lifetime-store';

/** How long a change/summary git read may take before aborting. */
const ISOLATED_READ_TIMEOUT_MS = 30_000;

/**
 * Scope-bound transcript reader opened once per delegation read request after
 * host confinement checks succeed.
 */
export interface CoreDelegationScopedTranscriptReader {
  /** Resolves last-activity timestamp for a stream-backed delegation record. */
  readonly resolveActivity: (
    input: DelegationRecordReadInput,
  ) => Promise<number>;
  /** Resolves all generations (legacy prefix + registry) for a stream-backed record. */
  readonly resolveGenerationList: (
    input: DelegationRecordReadInput,
  ) => Promise<readonly ResolvedDelegationGeneration[]>;
  /** Resolves one generation header for a stream-backed record. */
  readonly resolveGenerationHeader: (
    input: DelegationRecordReadInput,
    runGeneration: number,
  ) => Promise<ResolvedDelegationGeneration>;
  /** Reads one bounded compatibility transcript page for a stream-backed generation. */
  readonly readCompatibilityPage: (
    request: ChildStreamCompatibilityPageRequest,
  ) => Promise<ChildStreamCompatibilityPageReply>;
  /**
   * Verifies `params.chatId` exists in the format-v4 scope and refuses
   * stream-backed runs before falling back to reading the legacy delegate log.
   */
  readonly assertDelegationLogReadable: (
    params: DelegationTranscriptGetParams,
  ) => Promise<void>;
}

/**
 * Optional read-only chat-host seam feeding format-v4 and stream-backed
 * `core.managedDelegation.*` reads (`roots.list`, `tree.get`, `transcript.get`,
 * `transcript.page`). When absent or unavailable, those four reads keep their
 * `capability_unavailable` refusal so the host falls back in process.
 */
export interface CoreDelegationTranscriptReader {
  /** Whether the backing chat repository is currently composed and ready. */
  readonly isAvailable: () => boolean;
  /**
   * Enforces host path confinement once for `scope` and returns a scope-bound
   * reader reused across all record lookups in the request.
   */
  readonly openScope: (
    scope: DelegationScopeParams,
  ) => Promise<CoreDelegationScopedTranscriptReader>;
}

export interface CoreDelegationReadHost {
  /** Resolves the delegation storage directory (`.../worktree-data/<key>/delegation`). */
  readonly delegationDirectory: (scope: DelegationScopeParams) => string;
  /** Resolves the workspace root directory (`.../workspaces/<projectId>`). */
  readonly workspaceRoot: (projectId: string) => string;
  /** Checks whether the worktree directory is currently available on disk. */
  readonly worktreeExists: (scope: DelegationScopeParams) => Promise<boolean>;
  /**
   * Reads the user's configured `managedDelegationLifetimeLimit` preference.
   * Returning `{ readable: false }` reports `read_failed` (fail-closed).
   */
  readonly readLifetimeLimitPreference: () => Promise<
    | { readonly readable: true; readonly value: unknown }
    | { readonly readable: false }
  >;
  /** Builds the side-effect-free Allowed models catalog. */
  readonly getModelPolicyCatalog: () =>
    | ManagedDelegationPolicyCatalog
    | Promise<ManagedDelegationPolicyCatalog>;
  /** Live activity tracker backing `activity.list` and `activity.events`. */
  readonly activityStore: DelegationActivityStore;
  /** Lifetime status tracker backing `lifetime.status` and `lifetime.events`. */
  readonly lifetimeTracker?: DelegationLifetimeTracker;
  /** Lifetime cap override for tests; defaults to `MAX_MANAGED_DELEGATION_LIFETIME_LIMIT`. */
  readonly lifetimeCap?: number;
  /** Private local-worker boundary for isolated worktree inspection. */
  readonly worktreeReads: DelegationWorktreeReadWorker;
  /** Optional chat-host transcript reader for format-v4 / stream-backed delegation reads. */
  readonly transcriptReader?: CoreDelegationTranscriptReader;
}

const ALL_DELEGATION_READ_QUERY_DEFINITIONS = {
  ...CORE_MANAGED_DELEGATION_READ_QUERY_DEFINITIONS,
  ...CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
} as const;

export type CoreDelegationReadQueryHandlers = CanopyDispatcherHandlerMap<
  typeof ALL_DELEGATION_READ_QUERY_DEFINITIONS
>;

export type CoreDelegationReadStreamHandlers = CanopyDispatcherStreamHandlerMap<
  typeof CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS
>;

export interface CoreDelegationReadHandlers {
  readonly queries: CoreDelegationReadQueryHandlers;
  readonly streams: CoreDelegationReadStreamHandlers;
  readonly lifetimeTracker: DelegationLifetimeTracker;
}

function invalidRequest(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.managedDelegation.invalidRequest',
    message,
    retry: { kind: 'never' },
  });
}

function notFound(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.managedDelegation.notFound',
    message,
    retry: { kind: 'never' },
  });
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.managedDelegation.runtimeError',
    message,
    retry: { kind: 'never' },
  });
}

/**
 * Isolated worktree reads must open files only through confined primitives.
 * macOS (`O_NOFOLLOW_ANY`) and Linux (descriptor-relative `O_NOFOLLOW` walk)
 * refuse a link in any component. Windows has no no-follow open, so the
 * worker takes file bytes only from the owned-child addon's handle-anchored
 * walk, which refuses every reparse point and reads only a one-link file whose
 * identity is unchanged across the read; its pathname checks only classify
 * entries, and anything it cannot prove fails closed. Any other host has no
 * confined reader, so the caller reads in process.
 */
function assertConfinedReadsSupported(): void {
  let os: ReturnType<typeof delegationHostOperatingSystem>;
  try {
    os = delegationHostOperatingSystem();
  } catch {
    // Ports not installed yet: the read itself fails closed.
    return;
  }
  if (os === 'darwin' || os === 'linux' || os === 'win32' || os === null) {
    return;
  }
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.managedDelegation.capabilityUnavailable',
    message:
      'Isolated worktree reads need macOS, Linux or Windows on this core.',
    retry: { kind: 'never' },
  });
}

function assertValidId(value: string, label: string): void {
  try {
    validateId(value, label);
  } catch {
    throw invalidRequest('Invalid managed delegation request.');
  }
}

function isValidId(value: string, label: string): boolean {
  try {
    validateId(value, label);
    return true;
  } catch {
    return false;
  }
}

function currentTranscript(
  record: StoredDelegation,
): AgentDelegationTranscript {
  return {
    delegationId: record.state.delegationId,
    runGeneration: record.state.runGeneration,
    sequence: record.transcriptRevision ?? record.state.sequence,
    parentHarnessId: record.parent.harnessId,
    parentTurnId: record.parent.userMessageId ?? record.parent.turnId,
    parentToolCallId: record.parent.toolCallId,
    createdAt: record.createdAt,
    task: {
      description: record.task.description,
      prompt: record.task.prompt,
      executionMode: record.task.executionMode,
      ...(record.task.fastMode === undefined
        ? {}
        : { fastMode: record.task.fastMode }),
    },
    snapshot: projectStoredDelegationSnapshot(record),
    transcript: legacyCurrentTranscript(record).map((item) => ({ ...item })),
  };
}

function latestTranscript(
  transcripts: readonly AgentDelegationTranscript[],
  delegationId: string,
): AgentDelegationTranscript | undefined {
  return transcripts
    .filter((transcript) => transcript.delegationId === delegationId)
    .reduce<
      AgentDelegationTranscript | undefined
    >((latest, transcript) => (!latest || transcript.runGeneration > latest.runGeneration ? transcript : latest), undefined);
}

function readMetadataOrFailClosed(
  record: StoredDelegation,
): DelegationRecordReadMetadata | undefined {
  try {
    return readMetadataOfRecord(record);
  } catch (error) {
    if (error instanceof DelegationReadMetadataError) {
      throw unavailable('The delegation record metadata is invalid.');
    }
    throw error;
  }
}

function activeTranscriptReader(
  host: CoreDelegationReadHost,
): CoreDelegationTranscriptReader | undefined {
  return host.transcriptReader?.isAvailable()
    ? host.transcriptReader
    : undefined;
}

/**
 * Ensures repository-backed delegation reads only touch checkpointed format-v4
 * scopes where `loadChildReadScope` takes the strictly read-only checkpoint path
 * instead of falling through to `repository.load()` (which can open/checkpoint
 * journals, run recovery mutations, or sweep staging).
 */
async function assertCheckpointedFormat4ForRepositoryRead(
  host: CoreDelegationReadHost,
  scope: DelegationScopeParams,
): Promise<void> {
  const store = new ChatStorageV2(
    host.workspaceRoot(scope.projectId),
    worktreeStorageKey(scope.projectId, scope.worktreeId),
  );
  const format = await store.format();
  if (format !== 'v4') {
    throw canopyCapabilityUnavailableError(
      'Format v4 chat storage is required for stream-backed delegation reads.',
    );
  }
  if ((await store.journalFile()) !== undefined) {
    throw canopyCapabilityUnavailableError(
      'Uncheckpointed journal-backed chat storage requires the owning writer.',
    );
  }
}

function combineAbortSignal(
  callerSignal: AbortSignal,
  timeoutMs: number,
): AbortSignal {
  return AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);
}

async function readLifetimeSnapshot(
  host: CoreDelegationReadHost,
  scope: DelegationLifetimeScope,
): Promise<DelegationLifetimeSnapshot> {
  if (
    !isValidId(scope.projectId, 'projectId') ||
    !isValidId(scope.worktreeId, 'worktreeId')
  ) {
    return { kind: 'error', reason: 'invalid_request' };
  }
  if (!(await host.worktreeExists(scope))) {
    return { kind: 'error', reason: 'scope_unavailable' };
  }
  const directory = host.delegationDirectory(scope);
  try {
    const [baseline, loaded, preference] = await Promise.all([
      readDelegationLifetimeBaselineReadOnly(
        new FileDelegationStorage(directory),
      ),
      new FileDelegationStorage(path.join(directory, 'runs')).loadReadOnly(),
      host.readLifetimeLimitPreference(),
    ]);
    if (baseline.kind === 'unavailable') return baseline;
    if (!preference.readable) return { kind: 'error', reason: 'read_failed' };
    if (
      loaded.records.some(
        (record) =>
          record.parent.projectId !== scope.projectId ||
          !isSavedWorktreeReference(
            scope.projectId,
            scope.worktreeId,
            record.parent.worktreeId,
          ),
      )
    ) {
      return { kind: 'error', reason: 'read_failed' };
    }
    const retained = loaded.records.length;
    const cap = host.lifetimeCap ?? MAX_MANAGED_DELEGATION_LIFETIME_LIMIT;
    const setting = normalizeManagedDelegationLifetimeLimit(
      preference.value,
      cap,
    );
    const limit = managedDelegationEffectiveLifetimeLimit(
      baseline.baseline,
      setting,
      cap,
    );
    const next = managedDelegationEffectiveLifetimeLimit(
      retained,
      setting,
      cap,
    );
    return {
      kind: 'available',
      occupied: retained,
      retained,
      limit,
      cap,
      atLimit: retained >= limit,
      extension: limit >= cap ? 'at_cap' : next > limit ? 'possible' : 'none',
    };
  } catch {
    return { kind: 'error', reason: 'read_failed' };
  }
}

async function readRoots(
  host: CoreDelegationReadHost,
  params: DelegationScopeParams,
): Promise<DelegationRootsListResult> {
  assertValidId(params.projectId, 'projectId');
  assertValidId(params.worktreeId, 'worktreeId');
  const reader = activeTranscriptReader(host);
  const scopedReader = reader ? await reader.openScope(params) : undefined;
  const directory = host.delegationDirectory(params);
  const storage = new FileDelegationStorage(path.join(directory, 'runs'));
  const { records, missing } = await storage.loadReadOnly({
    skipInvalid: true,
  });
  if (missing) {
    return { entries: [] };
  }
  const grouped = new Map<
    string,
    { readonly records: StoredDelegation[]; lastActivityAt: number }
  >();
  let checkedFormat4Scope = false;
  for (const record of records) {
    if (
      record.parent.projectId !== params.projectId ||
      !isSavedWorktreeReference(
        params.projectId,
        params.worktreeId,
        record.parent.worktreeId,
      )
    ) {
      continue;
    }
    let activity: number;
    const readMetadata = readMetadataOrFailClosed(record);
    if (readMetadata?.current.store === 'stream') {
      if (!scopedReader) {
        throw canopyCapabilityUnavailableError(
          'Stream-backed delegation records require a transcript reader.',
        );
      }
      if (!checkedFormat4Scope) {
        await assertCheckpointedFormat4ForRepositoryRead(host, params);
        checkedFormat4Scope = true;
      }
      activity = await scopedReader.resolveActivity({ record, readMetadata });
    } else {
      activity = delegationRecordLastActivityAt(record);
    }
    const group = grouped.get(record.parent.chatId);
    if (group) {
      group.records.push(record);
      group.lastActivityAt = Math.max(group.lastActivityAt, activity);
    } else {
      grouped.set(record.parent.chatId, {
        records: [record],
        lastActivityAt: activity,
      });
    }
  }
  const entries = Array.from(grouped, ([chatId, group]) => {
    const live = host.activityStore.activeCount(
      `${params.projectId}/${params.worktreeId}/${chatId}`,
    );
    return {
      chatId,
      total: group.records.length,
      live,
      lastActivityAt: group.lastActivityAt,
    };
  })
    .sort(
      (left, right) =>
        right.live - left.live || right.lastActivityAt - left.lastActivityAt,
    )
    .slice(0, 1000);
  return { entries };
}

async function readTree(
  host: CoreDelegationReadHost,
  params: DelegationChatParams,
): Promise<DelegationTreeGetResult> {
  assertValidId(params.projectId, 'projectId');
  assertValidId(params.worktreeId, 'worktreeId');
  assertValidId(params.chatId, 'chatId');
  const reader = activeTranscriptReader(host);
  const scopedReader = reader ? await reader.openScope(params) : undefined;
  const storage = new FileDelegationStorage(
    path.join(host.delegationDirectory(params), 'runs'),
  );
  const { records, missing } = await storage.loadReadOnly({
    skipInvalid: true,
  });
  if (missing) {
    return { entries: [] };
  }
  const retained = records.filter(
    (record) =>
      record.parent.projectId === params.projectId &&
      isSavedWorktreeReference(
        params.projectId,
        params.worktreeId,
        record.parent.worktreeId,
      ) &&
      record.parent.chatId === params.chatId,
  );
  const metadataByRecord = new Map<
    StoredDelegation,
    DelegationRecordReadMetadata | undefined
  >();
  for (const record of retained) {
    const metadata = readMetadataOrFailClosed(record);
    metadataByRecord.set(record, metadata);
    if (metadata?.current.store === 'stream' && !scopedReader) {
      throw canopyCapabilityUnavailableError(
        'Stream-backed delegation records require a transcript reader.',
      );
    }
  }
  const createdAtOf = (record: StoredDelegation): number => {
    const metadata = metadataByRecord.get(record);
    return metadata?.current.store === 'stream'
      ? metadata.originAt
      : (legacyPrefixView(record).history?.[0]?.createdAt ?? record.createdAt);
  };
  const selected = [...retained]
    .sort(
      (left, right) =>
        createdAtOf(left) - createdAtOf(right) ||
        (left.state.delegationId < right.state.delegationId
          ? -1
          : left.state.delegationId > right.state.delegationId
            ? 1
            : 0),
    )
    .slice(-1000);
  const streamRuns = new Map<
    StoredDelegation,
    readonly ResolvedDelegationGeneration[]
  >();
  let checkedFormat4Scope = false;
  for (const record of selected) {
    const readMetadata = metadataByRecord.get(record);
    if (readMetadata?.current.store === 'stream') {
      if (!scopedReader) {
        throw canopyCapabilityUnavailableError(
          'Stream-backed delegation records require a transcript reader.',
        );
      }
      if (!checkedFormat4Scope) {
        await assertCheckpointedFormat4ForRepositoryRead(host, params);
        checkedFormat4Scope = true;
      }
      streamRuns.set(
        record,
        await scopedReader.resolveGenerationList({ record, readMetadata }),
      );
    }
  }
  const entries: ManagedDelegationTreeEntry[] = selected.flatMap((record) => {
    const createdAt = createdAtOf(record);
    const generations = streamRuns.get(record);
    if (generations) {
      const legacyRuns = new Map(
        (legacyPrefixView(record).history ?? []).map((run) => [
          run.runGeneration,
          run,
        ]),
      );
      return generations.flatMap((run): ManagedDelegationTreeEntry[] => {
        if (run.kind === 'content_unavailable') {
          if (
            run.failure.code === 'not_found' ||
            run.failure.code === 'unauthorized'
          ) {
            return [];
          }
          if (run.failure.code === 'unsupported_format') {
            throw canopyCapabilityUnavailableError(
              'Format v4 chat storage is required for stream-backed delegation reads.',
            );
          }
          throw unavailable('Delegation generation metadata is unavailable.');
        }
        if (run.kind === 'legacy') {
          const legacy = legacyRuns.get(run.runGeneration);
          return legacy
            ? [
                {
                  snapshot: legacy.snapshot,
                  description: legacy.task.description,
                  prompt: legacy.task.prompt,
                  executionMode: legacy.task.executionMode,
                  runGeneration: legacy.runGeneration,
                  sequence: legacy.sequence,
                  createdAt,
                  parentHarnessId: record.parent.harnessId,
                },
              ]
            : [];
        }
        return [
          {
            snapshot: run.snapshot,
            description: run.task.description,
            prompt: run.task.prompt,
            executionMode: run.task.executionMode,
            runGeneration: run.runGeneration,
            sequence: run.stream?.streamRevision ?? 0,
            createdAt,
            ...(run.startedAt === undefined
              ? {}
              : { runStartedAt: run.startedAt }),
            ...(run.finishedAt === undefined
              ? {}
              : { runSettledAt: run.finishedAt }),
            parentHarnessId: record.parent.harnessId,
          },
        ];
      });
    }
    const earlierRuns: ManagedDelegationTreeEntry[] = (
      legacyPrefixView(record).history ?? []
    )
      .filter((run) => run.runGeneration < record.state.runGeneration)
      .map((run) => ({
        snapshot: run.snapshot,
        description: run.task.description,
        prompt: run.task.prompt,
        executionMode: run.task.executionMode,
        runGeneration: run.runGeneration,
        sequence: run.sequence,
        createdAt,
        parentHarnessId: record.parent.harnessId,
      }));
    return [
      ...earlierRuns,
      {
        snapshot: projectStoredDelegationSnapshot(record),
        description: record.task.description,
        prompt: record.task.prompt,
        executionMode: record.task.executionMode,
        runGeneration: record.state.runGeneration,
        sequence: record.transcriptRevision ?? record.state.sequence,
        createdAt,
        ...(record.state.startedAt !== undefined
          ? { runStartedAt: record.state.startedAt }
          : {}),
        ...(record.state.finishedAt !== undefined
          ? { runSettledAt: record.state.finishedAt }
          : {}),
        parentHarnessId: record.parent.harnessId,
      },
    ];
  });
  return { entries };
}

async function readTranscript(
  host: CoreDelegationReadHost,
  params: DelegationTranscriptGetParams,
): Promise<DelegationTranscriptGetResult> {
  assertValidId(params.projectId, 'projectId');
  assertValidId(params.worktreeId, 'worktreeId');
  assertValidId(params.chatId, 'chatId');
  assertValidId(params.delegationId, 'delegationId');
  if (params.archivedContainerId !== undefined) {
    assertValidId(params.archivedContainerId, 'archivedContainerId');
  }
  if (params.standaloneHistory || params.archivedContainerId) {
    throw canopyCapabilityUnavailableError(
      'Archived delegation transcripts require an archive store.',
    );
  }
  const reader = activeTranscriptReader(host);
  const scopedReader = reader ? await reader.openScope(params) : undefined;
  const workspaceDir = host.workspaceRoot(params.projectId);
  const store = new ChatStorageV2(
    workspaceDir,
    worktreeStorageKey(params.projectId, params.worktreeId),
  );
  if ((await store.authority()) !== 'v2') {
    throw canopyCapabilityUnavailableError(
      'Legacy v1 chat storage is not read by the daemon.',
    );
  }
  const format = await store.format();
  if (format === 'v4') {
    if (!scopedReader) {
      // Format v4 scopes keep delegate transcripts in registered child streams,
      // including checkpointed ones whose journal is gone; only the chat host
      // reads those, so Electron main serves them in process.
      throw canopyCapabilityUnavailableError(
        'Format v4 chat storage requires the chat host.',
      );
    }
    if ((await store.journalFile()) !== undefined) {
      throw canopyCapabilityUnavailableError(
        'Uncheckpointed journal-backed chat storage requires the owning writer.',
      );
    }
    await scopedReader.assertDelegationLogReadable(params);
    const logs = new ChatDelegationLogs(
      path.join(store.directory, 'transcripts'),
      true,
      store.sealing.sealed,
    );
    const items = await logs.read(params.chatId, {
      delegationId: params.delegationId,
      runGeneration: params.runGeneration,
    });
    return { items };
  }
  const indexes = await store.indexes();
  const hasChat =
    indexes.live.tabs.some((tab) => tab.id === params.chatId) ||
    indexes.archive.archived.some((entry) => entry.tab.id === params.chatId);
  if (!hasChat) {
    throw notFound('Chat was not found in this scope.');
  }
  const logs = new ChatDelegationLogs(
    path.join(store.directory, 'transcripts'),
    true,
    store.sealing.sealed,
  );
  const items = await logs.read(params.chatId, {
    delegationId: params.delegationId,
    runGeneration: params.runGeneration,
  });
  return { items };
}

async function readStreamTranscriptPage(
  scopedReader: CoreDelegationScopedTranscriptReader,
  params: DelegationTranscriptPageParams,
  header: Exclude<ResolvedDelegationGeneration, { readonly kind: 'legacy' }>,
): Promise<DelegationTranscriptPageResult> {
  if (header.kind === 'content_unavailable') {
    if (
      header.failure.code === 'not_found' ||
      header.failure.code === 'unauthorized'
    ) {
      throw notFound('The delegation transcript is unavailable.');
    }
    if (header.failure.code === 'invalid_request') {
      throw invalidRequest('Invalid managed delegation request.');
    }
    if (header.failure.code === 'unsupported_format') {
      throw canopyCapabilityUnavailableError(
        'Format v4 chat storage is required for stream-backed delegation reads.',
      );
    }
    throw unavailable('The delegation transcript is unavailable.');
  }
  const revision = header.stream?.streamRevision ?? 0;
  const unchangedHeader =
    params.sinceRevision !== undefined && revision <= params.sinceRevision;
  const envelope: DelegationTranscriptPageResult = {
    task: {
      description: header.task.description,
      prompt: header.task.prompt,
      executionMode: header.task.executionMode,
    },
    snapshot: header.snapshot,
    runGeneration: header.runGeneration,
    revision,
    items: [],
    hasMore: false,
    ...(unchangedHeader ? { unchanged: true as const } : {}),
  };
  const encodedBudget =
    DELEGATION_COMPATIBILITY_PAGE_LIMITS.encodedBytes -
    (Buffer.byteLength(JSON.stringify({ ok: true, ...envelope }), 'utf8') - 2);
  if (encodedBudget <= 2) {
    throw unavailable('The delegation transcript is unavailable.');
  }
  // Sequences are nonnegative, so beforeSequence 0 is an empty range. The
  // protocol accepts 0 and the legacy path answers an empty page, but the
  // repository rejects values below 1, so answer it here.
  if (!header.stream || unchangedHeader || params.beforeSequence === 0) {
    return envelope;
  }
  const page = await scopedReader.readCompatibilityPage({
    target: header.target,
    streamRevision: revision,
    ...(params.beforeSequence !== undefined
      ? { beforeSequence: params.beforeSequence }
      : {}),
    limit: params.limit ?? 100,
    encodedBudget,
  });
  if (!page.ok) {
    if (page.code === 'invalid_request') {
      throw invalidRequest('Invalid managed delegation request.');
    }
    if (page.code === 'not_found') {
      throw notFound('The delegation transcript is unavailable.');
    }
    throw unavailable('The delegation transcript is unavailable.');
  }
  const unchanged =
    params.sinceRevision !== undefined &&
    page.streamRevision <= params.sinceRevision;
  const result: DelegationTranscriptPageResult = {
    ...envelope,
    revision: page.streamRevision,
    items: unchanged ? [] : [...page.items],
    hasMore: unchanged ? false : page.hasMore,
    ...(unchanged ? { unchanged: true as const } : {}),
  };
  if (
    Buffer.byteLength(JSON.stringify({ ok: true, ...result }), 'utf8') >
    DELEGATION_COMPATIBILITY_PAGE_LIMITS.encodedBytes
  ) {
    throw unavailable('The delegation transcript is unavailable.');
  }
  return result;
}

async function readTranscriptPage(
  host: CoreDelegationReadHost,
  params: DelegationTranscriptPageParams,
): Promise<DelegationTranscriptPageResult> {
  assertValidId(params.projectId, 'projectId');
  assertValidId(params.worktreeId, 'worktreeId');
  assertValidId(params.chatId, 'chatId');
  assertValidId(params.delegationId, 'delegationId');
  const reader = activeTranscriptReader(host);
  const scopedReader = reader ? await reader.openScope(params) : undefined;
  const record = await new FileDelegationStorage(
    path.join(host.delegationDirectory(params), 'runs'),
  ).loadOne(params.delegationId);
  if (
    !record ||
    record.parent.projectId !== params.projectId ||
    !isSavedWorktreeReference(
      params.projectId,
      params.worktreeId,
      record.parent.worktreeId,
    ) ||
    record.parent.chatId !== params.chatId
  ) {
    throw notFound('The delegation was not found in this chat.');
  }
  const readMetadata = readMetadataOrFailClosed(record);
  const streamBacked = readMetadata?.current.store === 'stream';
  if (streamBacked) {
    if (!scopedReader) {
      throw canopyCapabilityUnavailableError(
        'Stream-backed delegation records require a transcript reader.',
      );
    }
    await assertCheckpointedFormat4ForRepositoryRead(host, params);
    const header = await scopedReader.resolveGenerationHeader(
      { record, readMetadata },
      params.runGeneration ?? record.state.runGeneration,
    );
    if (header.kind !== 'legacy') {
      return readStreamTranscriptPage(scopedReader, params, header);
    }
  }
  const candidates: readonly AgentDelegationTranscript[] = [
    ...(legacyPrefixView(record).history ?? []),
    ...(streamBacked ? [] : [currentTranscript(record)]),
  ];
  const selected =
    params.runGeneration === undefined
      ? latestTranscript(candidates, params.delegationId)
      : candidates.find(
          (transcript) =>
            transcript.delegationId === params.delegationId &&
            transcript.runGeneration === params.runGeneration,
        );
  if (!selected) {
    throw notFound('The delegation transcript was not found.');
  }
  if (
    params.sinceRevision !== undefined &&
    selected.sequence <= params.sinceRevision
  ) {
    return {
      task: {
        description: selected.task.description,
        prompt: selected.task.prompt,
        executionMode: selected.task.executionMode,
      },
      snapshot: selected.snapshot,
      runGeneration: selected.runGeneration,
      revision: selected.sequence,
      items: [],
      hasMore: false,
      unchanged: true,
    };
  }
  const requestedLimit = params.limit ?? 100;
  const available = [...selected.transcript]
    .filter(
      (item) =>
        params.beforeSequence === undefined ||
        item.sequence < params.beforeSequence,
    )
    .sort((left, right) => left.sequence - right.sequence);
  const items: AgentDelegationTranscriptItem[] = available.slice(
    Math.max(0, available.length - requestedLimit),
  );
  return {
    task: {
      description: selected.task.description,
      prompt: selected.task.prompt,
      executionMode: selected.task.executionMode,
    },
    snapshot: selected.snapshot,
    runGeneration: selected.runGeneration,
    revision: selected.sequence,
    items,
    hasMore: available.length > items.length,
  };
}

async function readWorktreeSummary(
  host: CoreDelegationReadHost,
  params: DelegationRevisionParams,
  callerSignal: AbortSignal,
): Promise<DelegationWorktreeSummaryResult> {
  assertConfinedReadsSupported();
  assertValidId(params.projectId, 'projectId');
  assertValidId(params.worktreeId, 'worktreeId');
  assertValidId(params.delegationId, 'delegationId');
  const directory = host.delegationDirectory(params);
  const record = await new FileDelegationStorage(
    path.join(directory, 'runs'),
  ).loadOne(params.delegationId);
  if (
    !record?.isolationRevision ||
    record.isolationRevision !== params.revision ||
    record.parent.projectId !== params.projectId ||
    !isSavedWorktreeReference(
      params.projectId,
      params.worktreeId,
      record.parent.worktreeId,
    )
  ) {
    throw unavailable("The revision isn't this delegate's starting revision.");
  }
  const signal = combineAbortSignal(callerSignal, ISOLATED_READ_TIMEOUT_MS);
  try {
    const summary = await host.worktreeReads.summary(
      params,
      delegationApplyState(record),
      signal,
    );
    return { summary };
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw unavailable("Couldn't read the delegate's worktree summary.");
  }
}

async function readChanges(
  host: CoreDelegationReadHost,
  params: DelegationRevisionParams,
  callerSignal: AbortSignal,
): Promise<DelegationChangesGetResult> {
  assertConfinedReadsSupported();
  assertValidId(params.projectId, 'projectId');
  assertValidId(params.worktreeId, 'worktreeId');
  assertValidId(params.delegationId, 'delegationId');
  const directory = host.delegationDirectory(params);
  const record = await new FileDelegationStorage(
    path.join(directory, 'runs'),
  ).loadOne(params.delegationId);
  if (
    !record?.isolationRevision ||
    record.isolationRevision !== params.revision ||
    record.parent.projectId !== params.projectId ||
    !isSavedWorktreeReference(
      params.projectId,
      params.worktreeId,
      record.parent.worktreeId,
    )
  ) {
    throw unavailable("The revision isn't this delegate's starting revision.");
  }
  const signal = combineAbortSignal(callerSignal, ISOLATED_READ_TIMEOUT_MS);
  try {
    const changes = await host.worktreeReads.changes(params, signal);
    return {
      changes: {
        files: [...changes.files],
        ...(changes.omittedFiles !== undefined && {
          omittedFiles: changes.omittedFiles,
        }),
      },
    };
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw unavailable("Couldn't read the delegate's changes.");
  }
}

function assertUserCaller(context: CanopyHandlerContext): void {
  if (context.caller.interfaceKind === 'mcp') {
    throw canopyCapabilityUnavailableError(
      'Agents manage their delegates with their delegation tools.',
    );
  }
}

function assertChatScope(params: {
  readonly scope: { readonly workspaceId: string; readonly worktreeId: string };
  readonly chatId: string;
}): DelegationChatParams {
  if (
    !isValidId(params.scope.workspaceId, 'workspaceId') ||
    !isValidId(params.scope.worktreeId, 'worktreeId') ||
    !isValidId(params.chatId, 'chatId')
  ) {
    throw invalidRequest('Invalid chat.');
  }
  return {
    projectId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
    chatId: params.chatId,
  };
}

function descends(
  snapshot: AgentDelegationSnapshot,
  ancestorId: string,
  byId: ReadonlyMap<string, AgentDelegationSnapshot>,
): boolean {
  const seen = new Set<string>();
  let parentId = snapshot.parentDelegationId;
  while (parentId !== undefined && !seen.has(parentId)) {
    if (parentId === ancestorId) return true;
    seen.add(parentId);
    parentId = byId.get(parentId)?.parentDelegationId;
  }
  return false;
}

function pageStart(cursor: string | undefined, total: number): number {
  if (cursor === undefined) return 0;
  const start = /^(0|[1-9]\d{0,8})$/.test(cursor) ? Number(cursor) : -1;
  if (start < 0 || start > total) {
    throw invalidRequest('The cursor is not one this list returned.');
  }
  return start;
}

function lifetimeOf(status: ManagedDelegationLifetimeStatus): {
  used: number;
  limit: number;
} {
  switch (status.kind) {
    case 'available':
      return { used: status.occupied, limit: status.limit };
    case 'unsupported':
      throw canopyCapabilityUnavailableError(
        'This worktree has no delegation limit.',
      );
    case 'error':
      if (status.reason === 'invalid_request') {
        throw invalidRequest('Invalid worktree.');
      }
      if (status.reason === 'scope_unavailable') {
        throw new CanopyOperationError({
          kind: 'not_found',
          message: 'The worktree is not available.',
          retry: { kind: 'never' },
        });
      }
      break;
    case 'unavailable':
      break;
  }
  throw new CanopyOperationError({
    kind: 'unavailable',
    message: 'The delegation limit cannot be read right now.',
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

const agentTurnOnly = (what: string) => (): Promise<never> =>
  Promise.reject(
    canopyCapabilityUnavailableError(
      `${what} is made from an agent's own turn; desktop agents use their delegation tools.`,
    ),
  );

async function readManagedDelegationGet(
  host: CoreDelegationReadHost,
  params: {
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    };
    readonly chatId: string;
    readonly delegationId: string;
  },
  context: CanopyHandlerContext,
): Promise<AgentDelegationSnapshot> {
  assertUserCaller(context);
  const target = assertChatScope(params);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(params.delegationId)) {
    throw notFound('The delegation was not found in this chat.');
  }
  const reader = activeTranscriptReader(host);
  const scopedReader = reader ? await reader.openScope(target) : undefined;
  const storage = new FileDelegationStorage(
    path.join(host.delegationDirectory(target), 'runs'),
  );
  if (!(await storage.validateDirectoryReadOnly())) {
    throw notFound('The delegation was not found in this chat.');
  }
  let record: StoredDelegation | undefined;
  try {
    record = await storage.loadOne(params.delegationId);
  } catch {
    throw unavailable('The delegation record is invalid.');
  }
  if (
    !record ||
    record.parent.projectId !== target.projectId ||
    !isSavedWorktreeReference(
      target.projectId,
      target.worktreeId,
      record.parent.worktreeId,
    ) ||
    record.parent.chatId !== target.chatId
  ) {
    throw notFound('The delegation was not found in this chat.');
  }
  const readMetadata = readMetadataOrFailClosed(record);
  if (readMetadata?.current.store === 'stream') {
    if (!scopedReader) {
      throw canopyCapabilityUnavailableError(
        'Stream-backed delegation records require a transcript reader.',
      );
    }
    await assertCheckpointedFormat4ForRepositoryRead(host, target);
    const header = await scopedReader.resolveGenerationHeader(
      { record, readMetadata },
      record.state.runGeneration,
    );
    if (header.kind === 'content_unavailable') {
      if (
        header.failure.code === 'not_found' ||
        header.failure.code === 'unauthorized'
      ) {
        throw notFound('The delegation was not found in this chat.');
      }
      if (header.failure.code === 'unsupported_format') {
        throw canopyCapabilityUnavailableError(
          'Format v4 chat storage is required for stream-backed delegation reads.',
        );
      }
      throw unavailable('Delegation generation metadata is unavailable.');
    }
    if (header.kind === 'legacy') {
      return projectStoredDelegationSnapshot(record);
    }
    return header.snapshot;
  }
  return projectStoredDelegationSnapshot(record);
}

async function readManagedDelegationList(
  host: CoreDelegationReadHost,
  params: {
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    };
    readonly chatId: string;
    readonly underDelegationId?: string;
    readonly cursor?: string;
  },
  context: CanopyHandlerContext,
): Promise<{
  items: AgentDelegationSnapshot[];
  nextCursor: string | null;
}> {
  assertUserCaller(context);
  const target = assertChatScope(params);
  const { entries: treeEntries } = await readTree(host, target);
  const latest = new Map<string, ManagedDelegationTreeEntry>();
  for (const entry of treeEntries) {
    const id = entry.snapshot.delegationId;
    const kept = latest.get(id);
    if (!kept || entry.runGeneration > kept.runGeneration) {
      latest.set(id, entry);
    }
  }
  const entries = [...latest.values()]
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt ||
        left.snapshot.delegationId.localeCompare(right.snapshot.delegationId),
    )
    .map((entry) => entry.snapshot);
  const under = params.underDelegationId;
  const byId = new Map(
    entries.map((snapshot) => [snapshot.delegationId, snapshot]),
  );
  const reached =
    under === undefined
      ? entries
      : entries.filter((snapshot) => descends(snapshot, under, byId));
  const start = pageStart(params.cursor, reached.length);
  const end = start + MANAGED_DELEGATION_LIST_PAGE_MAX;
  return {
    items: reached.slice(start, end),
    nextCursor: end < reached.length ? String(end) : null,
  };
}

/** Creates the query and stream handlers for `core.managedDelegation.*` reads. */
export function createCoreDelegationReadHandlers(
  host: CoreDelegationReadHost,
): CoreDelegationReadHandlers {
  // Delegation host ports are installed by the host's chat seam installer
  // (core-daemon's installDaemonChatHostPorts), never by this module.
  const lifetimeTracker =
    host.lifetimeTracker ??
    new DelegationLifetimeTracker((scope) => readLifetimeSnapshot(host, scope));

  const queries: CoreDelegationReadQueryHandlers = {
    'core.managedDelegation.roots.list': (params) => readRoots(host, params),
    'core.managedDelegation.tree.get': (params) => readTree(host, params),
    'core.managedDelegation.activity.list':
      (): Promise<DelegationActivityListResult> =>
        Promise.resolve({ items: host.activityStore.listChatActivity() }),
    'core.managedDelegation.transcript.get': (params) =>
      readTranscript(host, params),
    'core.managedDelegation.transcript.page': (params) =>
      readTranscriptPage(host, params),
    'core.managedDelegation.worktree.summary': (params, context) =>
      readWorktreeSummary(host, params, context.signal),
    'core.managedDelegation.lifetime.status': async (
      params,
    ): Promise<DelegationLifetimeStatusResult> => {
      if (
        !isValidId(params.projectId, 'projectId') ||
        !isValidId(params.worktreeId, 'worktreeId')
      ) {
        return { kind: 'error', reason: 'invalid_request' };
      }
      if (!(await host.worktreeExists(params))) {
        return { kind: 'error', reason: 'scope_unavailable' };
      }
      return lifetimeTracker.getLifetimeStatus(params);
    },
    'core.managedDelegation.modelPolicy.catalog':
      async (): Promise<DelegationModelPolicyCatalogResult> => {
        const catalog = await host.getModelPolicyCatalog();
        return {
          catalog: {
            models: catalog.models.map((model) => ({
              ...model,
              routes: [...model.routes],
            })),
            billingGroups: [...catalog.billingGroups],
          },
        };
      },
    'core.managedDelegation.changes.get': (params, context) =>
      readChanges(host, params, context.signal),
    'core.managedDelegation.get': (params, context) =>
      readManagedDelegationGet(host, params, context),
    'core.managedDelegation.list': (params, context) =>
      readManagedDelegationList(host, params, context),
    'core.managedDelegation.lifetime.get': async (params, context) => {
      assertUserCaller(context);
      const target = assertChatScope(params);
      const scope = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      };
      if (!(await host.worktreeExists(scope))) {
        return lifetimeOf({ kind: 'error', reason: 'scope_unavailable' });
      }
      return lifetimeOf(await lifetimeTracker.getLifetimeStatus(scope));
    },
    'core.managedDelegation.models.list': agentTurnOnly('Model discovery'),
    'core.managedDelegation.output.read': agentTurnOnly('A result read'),
  };

  const streams: CoreDelegationReadStreamHandlers = {
    'core.managedDelegation.activity.events': (
      _params,
      _context,
      sink,
    ): Promise<(() => void) | void> => {
      const unsubscribe = host.activityStore.subscribe((entry) => {
        const activity = toDelegationChatActivity(entry);
        if (!activity) return;
        const item: DelegationActivityEventsItem = { activity };
        if (sink.emit(item) === null) unsubscribe();
      });
      return Promise.resolve(unsubscribe);
    },
    'core.managedDelegation.lifetime.events': (
      _params,
      _context,
      sink,
    ): Promise<(() => void) | void> => {
      const unsubscribe = lifetimeTracker.subscribe((scope) => {
        const item: DelegationLifetimeEventsItem = {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
        };
        if (sink.emit(item) === null) unsubscribe();
      });
      return Promise.resolve(unsubscribe);
    },
  };

  return { queries, streams, lifetimeTracker };
}

/** Composes the `core.managedDelegation.reads` module for core-daemon or tests. */
export function createCoreDelegationReadModule(
  host: CoreDelegationReadHost,
): RuntimeModule {
  const { queries, streams } = createCoreDelegationReadHandlers(host);
  return defineRuntimeModule({
    name: 'core.managedDelegation.reads',
    plane: 'core',
    definitions: {
      queries: ALL_DELEGATION_READ_QUERY_DEFINITIONS,
      instructions: {},
      streams: CORE_MANAGED_DELEGATION_READ_STREAM_DEFINITIONS,
    },
    handlers: {
      queries,
      instructions: {},
      streams,
    },
  });
}
