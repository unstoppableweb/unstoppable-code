import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isSavedWorktreeReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  ManagedDelegationLifetimeService,
  type ManagedDelegationLifetimeLimitResult,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-policy';
import type {
  StopAllOutcome,
  StopAllRootStop,
} from '@canopy/desktop-shared/node/agent/delegation/user-stop-all';
import {
  DELEGATION_COMPATIBILITY_PAGE_LIMITS,
  type ResolvedDelegationGeneration,
  type DelegationRecordReader,
  type DelegationRecordReadInput,
} from '@canopy/desktop-shared/node/agent/delegation/record-reader-contract';
import { isManagedDelegationSurfaceEnabled } from '@canopy/desktop-shared/node/agent/delegation/surface-profiles';
import {
  projectStoredDelegationSnapshot,
  type StoredDelegation,
} from '@canopy/desktop-shared/node/delegation/broker';
import { readDelegationLifetimeBaselineReadOnly } from '@canopy/desktop-shared/node/delegation/lifetime-baseline';
import { ManagedMessageReceiptDecodeError } from '@canopy/desktop-shared/node/delegation/managed-message-receipt-v2';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import {
  DelegationReadMetadataError,
  readDelegationRecordMetadata,
  type DelegationReadMetadataSource,
} from '@canopy/desktop-shared/node/delegation/record-read-metadata';
import {
  delegationRecordLastActivityAt,
  legacyCurrentTranscript,
  legacyPrefixView,
} from '@canopy/desktop-shared/node/delegation/record-v3';
import {
  FileDelegationStorage,
  FileManagedDelegationMessageStorage,
  type StoredManagedDelegationMessageReceipt,
} from '@canopy/desktop-shared/node/delegation/storage';
import type {
  ManagedDelegationMessageRequest,
  ManagedDelegationMessageResult,
  ManagedDelegationTranscriptPageRequest,
  ManagedDelegationTranscriptPageResult,
} from '@canopy/desktop-shared/types';
import type { DynamicToolSpec } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolSpec';
import type { JsonValue } from '@canopy/protocol';
import type {
  AgentDelegationResult,
  AgentDelegationSnapshot,
  AgentDelegationTranscript,
  AgentDelegationTranscriptItem,
  DelegationWorkspaceChanges,
  ManagedDelegationLifetimeStatus,
  ManagedDelegationRootEntry,
  ManagedDelegationTranscriptPage,
  ManagedDelegationTreeEntry,
  ManagedDelegationWorktreeSummary,
} from '@canopy/protocol/delegation';
import {
  managedDelegationEffectiveLifetimeLimit,
  normalizeManagedDelegationMaxConcurrent,
  normalizeManagedDelegationMaxDepth,
  type ManagedDelegationMode,
} from '@canopy/protocol/delegation/discovery';
import { DaemonDelegationSession } from './daemon-session';
import { delegatesThroughDaemon, electronMainDelegationRefusal } from './gate';
import {
  managedDelegationRecordReader,
  readMetadataOfRecord,
} from './host-read-composition';
import {
  resolveDelegationPolicyAgainstCommitted,
  type DelegationPolicyIntent,
} from './lifecycle';
import {
  managedDelegationLifetimeStatus,
  type LifetimeScope,
  type LifetimeSnapshot,
} from './lifetime-status';
import { UnsupportedDelegationRecordReader } from './record-reader';
import {
  getWorktreeDataDir,
  loadPreferencesStore,
  loadResolveWorktree,
  logMainProcessWarn,
  validateId,
  WatcherRecipientNotReadyError,
  type AgentInterfacePort,
  type AgentSessionOptions,
  type LedgerToolsRuntime,
} from './service-host-ports';

let delegationReadMetadata: DelegationReadMetadataSource | undefined =
  readMetadataOfRecord;
let delegationRecordReader: DelegationRecordReader =
  managedDelegationRecordReader;

export function configureManagedDelegationReaders(options: {
  readonly readMetadata?: DelegationReadMetadataSource;
  readonly reader?: DelegationRecordReader;
}): () => void {
  const previousSource = delegationReadMetadata;
  const previousReader = delegationRecordReader;
  delegationReadMetadata = options.readMetadata;
  delegationRecordReader =
    options.reader ?? new UnsupportedDelegationRecordReader();
  managedDelegationRootCache.clear();
  return () => {
    delegationReadMetadata = previousSource;
    delegationRecordReader = previousReader;
    managedDelegationRootCache.clear();
  };
}

type DelegationHarness =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode';

export {
  ManagedDelegationLifetimeService,
  type ManagedDelegationLifetimeLimitResult,
};

let managedDelegationLifetimeService = new ManagedDelegationLifetimeService();

export function configureManagedDelegationLifetimeService(
  service: ManagedDelegationLifetimeService,
): () => void {
  const previous = managedDelegationLifetimeService;
  managedDelegationLifetimeService = service;
  managedDelegationLifetimeStatus.changedAll();
  return () => {
    managedDelegationLifetimeService = previous;
    managedDelegationLifetimeStatus.changedAll();
  };
}

export interface ManagedDelegationChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ManagedDelegationSession {
  readonly parent: DelegationParent;
  readonly harness: DelegationHarness;
  readonly tools: readonly {
    name: string;
    description: string;
    inputSchema: object;
  }[];
  readonly systemPromptGuidance: string | undefined;
  readonly codexTools: DynamicToolSpec[];
  readonly mcpTools: {
    name: string;
    description: string;
    inputSchema: JsonValue;
  }[];
  readonly activeCount: number;
  setLedgerTools(runtime: LedgerToolsRuntime | undefined): void;
  bareClaudeName(name: string): string;
  ownsTool(name: string): boolean;
  observe(
    event: unknown,
    userMessageId: string | undefined,
    rootThreadId?: string,
  ): void;
  updatePolicy(mode: ManagedDelegationMode): void;
  applyPolicyGuidance(text: string): string;
  retireTurn(): void;
  detach(): void;
}

const managedDelegationRootCache = new Map<
  string,
  {
    readonly entries: readonly ManagedDelegationRootEntry[];
    readonly expiresAt: number;
  }
>();
const MANAGED_DELEGATION_ROOT_CACHE_TTL_MS = 2_000;
const MANAGED_DELEGATION_ROOT_CACHE_SCOPES = 100;

export const configureDelegationFeed: (
  parent: DelegationParent,
  runtime: LedgerToolsRuntime | undefined,
) => void = (parent) => {
  parent.configureFeed(undefined);
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delegationDirectory(
  options: Pick<AgentSessionOptions, 'projectId' | 'worktreeId'>,
): string {
  return path.join(
    getWorktreeDataDir(options.projectId, options.worktreeId),
    'delegation',
  );
}

export const deliverManagedDelegationWatcherToChild: (
  scope: { projectId: string; worktreeId: string },
  delegationId: string,
  hiddenContextText: string,
  deliveryId: string,
  admit?: () => boolean,
) => Promise<void> = () => Promise.reject(new WatcherRecipientNotReadyError());

export const managedDelegationWorkingDirectory: (
  scope: { projectId: string; worktreeId: string; chatId: string },
  delegationId: string,
) => Promise<string | undefined> = () => Promise.resolve(undefined);

export async function readManagedDelegationLifetimeSnapshot(
  scope: LifetimeScope,
): Promise<LifetimeSnapshot> {
  if (
    !validDelegationIdentifier(scope.projectId, 'projectId') ||
    !validDelegationIdentifier(scope.worktreeId, 'worktreeId')
  )
    return { kind: 'error', reason: 'invalid_request' };
  const directory = delegationDirectory(scope);
  try {
    const [{ resolveWorktreeCwd }, { readPreferencesFileDetailed }] =
      await Promise.all([loadResolveWorktree(), loadPreferencesStore()]);
    try {
      const info = await stat(
        resolveWorktreeCwd(scope.projectId, scope.worktreeId),
      );
      if (!info.isDirectory())
        return { kind: 'error', reason: 'scope_unavailable' };
    } catch {
      return { kind: 'error', reason: 'scope_unavailable' };
    }
    const [baseline, loaded, preferences] = await Promise.all([
      readDelegationLifetimeBaselineReadOnly(
        new FileDelegationStorage(directory),
      ),
      new FileDelegationStorage(path.join(directory, 'runs')).loadReadOnly(),
      readPreferencesFileDetailed(),
    ]);
    if (baseline.kind === 'unavailable') return baseline;
    if (preferences.authority === 'unreadable')
      return { kind: 'error', reason: 'read_failed' };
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
    )
      return { kind: 'error', reason: 'read_failed' };
    const retained = loaded.records.length;
    const cap = managedDelegationLifetimeService.cap;
    const setting = managedDelegationLifetimeService.normalize(
      preferences.preferences.managedDelegationLifetimeLimit,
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

export async function getManagedDelegationLifetimeStatus(
  scope: LifetimeScope,
): Promise<ManagedDelegationLifetimeStatus> {
  if (
    !validDelegationIdentifier(scope.projectId, 'projectId') ||
    !validDelegationIdentifier(scope.worktreeId, 'worktreeId')
  )
    return { kind: 'error', reason: 'invalid_request' };
  try {
    const { resolveWorktreeCwd } = await loadResolveWorktree();
    if (
      !(
        await stat(resolveWorktreeCwd(scope.projectId, scope.worktreeId))
      ).isDirectory()
    )
      return { kind: 'error', reason: 'scope_unavailable' };
  } catch {
    return { kind: 'error', reason: 'scope_unavailable' };
  }
  return managedDelegationLifetimeStatus.getLifetimeStatus(scope);
}

export function extendManagedDelegationLifetimeLimit(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<ManagedDelegationLifetimeLimitResult> {
  managedDelegationLifetimeStatus.changed(scope);
  return Promise.resolve({ ok: false, reason: 'unavailable' });
}

export function createManagedDelegationSession(options: {
  harness: DelegationHarness;
  sessionKey: string;
  currentOptions: () => AgentSessionOptions;
  currentTurn: () => string | undefined;
  currentMessage?: () => string | undefined;
  interfacePort: AgentInterfacePort;
  onActivityChange?: (count: number) => void;
  onTranscript?: (
    delegation: AgentDelegationTranscript,
    options?: { readonly replay?: true },
  ) => void;
}): Promise<ManagedDelegationSession> {
  const surface =
    options.currentOptions().managedDelegationSurface ?? 'worktree-chat';
  if (
    options.harness === 'claude' &&
    delegatesThroughDaemon(options.currentOptions())
  )
    return Promise.resolve(new DaemonDelegationSession(options));
  return Promise.reject(
    isManagedDelegationSurfaceEnabled(surface)
      ? electronMainDelegationRefusal()
      : new Error('Managed delegation is unavailable for this chat surface.'),
  );
}

function recordReadInput(record: StoredDelegation): DelegationRecordReadInput {
  return {
    record,
    ...(delegationReadMetadata
      ? {
          readMetadata: readDelegationRecordMetadata(
            delegationReadMetadata,
            record,
          ),
        }
      : {}),
  };
}

export async function settleManagedDelegationPolicyUpdate(
  requested: DelegationPolicyIntent,
): Promise<DelegationPolicyIntent> {
  const resolved = resolveDelegationPolicyAgainstCommitted(requested);
  const applied: DelegationPolicyIntent = {
    ...(resolved.mode !== undefined ? { mode: resolved.mode } : {}),
    ...(resolved.maxDepth !== undefined
      ? { maxDepth: normalizeManagedDelegationMaxDepth(resolved.maxDepth) }
      : {}),
    ...(resolved.maxConcurrent !== undefined
      ? {
          maxConcurrent: normalizeManagedDelegationMaxConcurrent(
            resolved.maxConcurrent,
          ),
        }
      : {}),
    ...(resolved.lifetimeLimit !== undefined
      ? {
          lifetimeLimit: managedDelegationLifetimeService.normalize(
            resolved.lifetimeLimit,
          ),
        }
      : {}),
  };
  if (applied.mode === 'off') await revokeManagedDelegations();
  return applied;
}

export const revokeManagedDelegations: (
  harnessId?: string,
) => Promise<void> = () =>
  __CANOPY_E2E__ &&
  process.env.CANOPY_E2E_FORCE_DELEGATION_REVOCATION_FAILURE === '1'
    ? Promise.reject(new Error('E2E forced incomplete delegation revocation'))
    : Promise.resolve();

function parentUnavailable(): AgentDelegationResult<never> {
  return {
    ok: false,
    error: {
      code: 'parent_unavailable',
      message: 'This chat has no delegations to stop.',
      retryable: false,
    },
  };
}

export const stopManagedDelegationForUser: (
  target: ManagedDelegationChatTarget,
  delegationId: string,
  expectedRunGeneration?: number,
) => Promise<AgentDelegationResult<AgentDelegationSnapshot>> = () =>
  Promise.resolve(parentUnavailable());

export const inspectManagedDelegationForUser: (
  target: ManagedDelegationChatTarget,
  delegationId: string,
) => Promise<AgentDelegationResult<AgentDelegationSnapshot | null>> = () =>
  Promise.resolve(parentUnavailable());

export const stopAllManagedDelegationsForUser: (
  target: ManagedDelegationChatTarget,
  options?: { readonly stopRoot?: StopAllRootStop },
) => Promise<AgentDelegationResult<StopAllOutcome>> = () =>
  Promise.resolve(parentUnavailable());

export async function readManagedDelegationChangesForUser(
  scope: { readonly projectId: string; readonly worktreeId: string },
  delegationId: string,
  revision: string,
  signal: AbortSignal,
): Promise<DelegationWorkspaceChanges> {
  const directory = delegationDirectory(scope);
  const record = await new FileDelegationStorage(
    path.join(directory, 'runs'),
  ).loadOne(delegationId);
  if (!record?.isolationRevision || record.isolationRevision !== revision)
    throw new Error("The revision isn't this delegate's starting revision.");
  const { readIsolatedDelegationChanges } = await import('./manage-workspace');
  return readIsolatedDelegationChanges({
    directory,
    delegationId,
    revision: record.isolationRevision,
    signal,
  });
}

function validDelegationIdentifier(value: unknown, label: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    validateId(value, label);
    return true;
  } catch {
    return false;
  }
}

function validChatTarget(target: ManagedDelegationChatTarget): boolean {
  return (
    validDelegationIdentifier(target.projectId, 'projectId') &&
    validDelegationIdentifier(target.worktreeId, 'worktreeId') &&
    validDelegationIdentifier(target.chatId, 'chatId')
  );
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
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
    .reduce<AgentDelegationTranscript | undefined>(
      (latest, transcript) =>
        !latest || transcript.runGeneration > latest.runGeneration
          ? transcript
          : latest,
      undefined,
    );
}

function userMessageError(
  code: Extract<ManagedDelegationMessageResult, { ok: false }>['code'],
  error: string,
): ManagedDelegationMessageResult {
  return { ok: false, code, error };
}

function managedMessageRequestHash(
  req: ManagedDelegationMessageRequest,
): string {
  const message = req.operation === 'interrupt' ? undefined : req.message;
  return createHash('sha256')
    .update(
      JSON.stringify([
        req.projectId,
        req.worktreeId,
        req.chatId,
        req.delegationId,
        req.operation,
        message,
      ]) ?? '',
    )
    .digest('hex');
}

export const syncManagedDelegationLifetimeBaselineForHost: (
  scope: { readonly projectId: string; readonly worktreeId: string },
  options?: { readonly uncertain?: boolean },
) => Promise<void> = (scope) => {
  managedDelegationLifetimeStatus.changed(scope);
  return Promise.resolve();
};

export function deliverLiveManagedDelegationMessageForHost(
  req: ManagedDelegationMessageRequest,
  expectedStore: 'legacy' | 'stream',
  signal?: AbortSignal,
): Promise<
  | { readonly kind: 'result'; readonly result: ManagedDelegationMessageResult }
  | { readonly kind: 'no_live_broker' }
  | { readonly kind: 'withdrawn' }
> {
  return Promise.resolve(
    signal?.aborted ? { kind: 'withdrawn' } : { kind: 'no_live_broker' },
  );
}

export async function messageManagedDelegationForUser(
  req: ManagedDelegationMessageRequest,
): Promise<ManagedDelegationMessageResult> {
  if (!record(req) || !validChatTarget(req))
    return userMessageError('invalid_request', 'Invalid delegation message.');
  if (
    !validDelegationIdentifier(req.delegationId, 'delegationId') ||
    !isUuid(req.operationId)
  )
    return userMessageError(
      'invalid_request',
      'Invalid delegation message identity.',
    );
  let requestHash: string;
  try {
    requestHash = managedMessageRequestHash(req);
  } catch {
    return userMessageError('invalid_request', 'Invalid delegation message.');
  }
  const operationId = req.operationId.toLowerCase();
  let receipt: StoredManagedDelegationMessageReceipt | undefined;
  try {
    receipt = await new FileManagedDelegationMessageStorage(
      path.join(delegationDirectory(req), 'user-messages'),
    ).loadReadOnly(operationId);
  } catch (error) {
    if (error instanceof ManagedMessageReceiptDecodeError)
      logMainProcessWarn(
        '[delegation] Invalid versioned managed-message receipt',
        { operationId },
      );
    return userMessageError(
      'failed',
      'The delegation message receipt is unavailable.',
    );
  }
  if (!receipt)
    return userMessageError(
      'parent_unavailable',
      "Couldn't reach the background service, so this message wasn't sent. Try again.",
    );
  if (receipt.requestHash !== requestHash)
    return userMessageError(
      'invalid_request',
      'An operation ID cannot be reused with different arguments.',
    );
  if (receipt.status !== 'complete')
    return userMessageError(
      'busy',
      'The delegate message outcome is still pending.',
    );
  return receipt.result
    ? structuredClone(receipt.result)
    : userMessageError('failed', 'The delegation message receipt is invalid.');
}

export async function readManagedDelegationTreeForUser(
  target: ManagedDelegationChatTarget,
): Promise<ManagedDelegationTreeEntry[]> {
  if (!validChatTarget(target)) return [];
  const { records } = await new FileDelegationStorage(
    path.join(delegationDirectory(target), 'runs'),
  ).loadReadOnly({ skipInvalid: true });
  const retained = records.filter(
    (record) =>
      record.parent.projectId === target.projectId &&
      isSavedWorktreeReference(
        target.projectId,
        target.worktreeId,
        record.parent.worktreeId,
      ) &&
      record.parent.chatId === target.chatId,
  );
  const inputs = new Map(
    retained.map((record) => [record, recordReadInput(record)]),
  );
  const createdAtOf = (record: StoredDelegation): number =>
    inputs.get(record)?.readMetadata?.current.store === 'stream'
      ? (inputs.get(record)?.readMetadata?.originAt ?? record.createdAt)
      : (legacyPrefixView(record).history?.[0]?.createdAt ?? record.createdAt);
  const selectedRecords = [...retained]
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
  for (const record of selectedRecords) {
    const input = inputs.get(record);
    if (input?.readMetadata?.current.store === 'stream')
      streamRuns.set(
        record,
        await delegationRecordReader.resolveGenerationList(input),
      );
  }
  return selectedRecords.flatMap((record): ManagedDelegationTreeEntry[] => {
    const createdAt = createdAtOf(record);
    const generations = streamRuns.get(record);
    const legacyRuns = new Map(
      (legacyPrefixView(record).history ?? []).map((run) => [
        run.runGeneration,
        run,
      ]),
    );
    if (generations)
      return generations.flatMap((run): ManagedDelegationTreeEntry[] => {
        if (run.kind === 'content_unavailable') {
          if (
            run.failure.code === 'not_found' ||
            run.failure.code === 'unauthorized'
          ) {
            logMainProcessWarn('[delegation] Omitted unavailable generation', {
              runGeneration: run.runGeneration,
            });
            return [];
          }
          throw new Error('Delegation generation metadata is unavailable');
        }
        if (run.kind === 'legacy') {
          const legacy = legacyRuns.get(run.runGeneration);
          return legacy
            ? [
                {
                  snapshot: legacy.snapshot,
                  ...legacy.task,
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
            ...run.task,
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
    const earlierRuns = (legacyPrefixView(record).history ?? [])
      .filter((run) => run.runGeneration < record.state.runGeneration)
      .map((run): ManagedDelegationTreeEntry => ({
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
}

async function streamTranscriptPage(
  req: ManagedDelegationTranscriptPageRequest,
  header: Exclude<ResolvedDelegationGeneration, { kind: 'legacy' }>,
): Promise<ManagedDelegationTranscriptPageResult> {
  if (header.kind === 'content_unavailable') {
    const notFound =
      header.failure.code === 'not_found' ||
      header.failure.code === 'unauthorized';
    if (notFound)
      logMainProcessWarn('[delegation] Transcript generation unavailable', {
        runGeneration: header.runGeneration,
      });
    return {
      ok: false,
      code: notFound ? 'not_found' : 'failed',
      error: 'The delegation transcript is unavailable.',
    };
  }
  const revision = header.stream?.streamRevision ?? 0;
  const envelope: Extract<ManagedDelegationTranscriptPageResult, { ok: true }> =
    {
      ok: true,
      task: header.task,
      snapshot: header.snapshot,
      runGeneration: header.runGeneration,
      revision,
      items: [],
      hasMore: false,
      ...(req.sinceRevision !== undefined && revision <= req.sinceRevision
        ? { unchanged: true }
        : {}),
    };
  const encodedBudget =
    DELEGATION_COMPATIBILITY_PAGE_LIMITS.encodedBytes -
    (Buffer.byteLength(JSON.stringify(envelope), 'utf8') - 2);
  if (encodedBudget <= 2)
    return {
      ok: false,
      code: 'failed',
      error: 'The delegation transcript is unavailable.',
    };
  if (!header.stream || envelope.unchanged) return envelope;
  const { getChatStateService } =
    await import('../../services/chat-state-service');
  const page = await getChatStateService().childStreamCompatibilityPage(
    { projectId: req.projectId, worktreeId: req.worktreeId },
    {
      target: header.target,
      streamRevision: revision,
      beforeSequence: req.beforeSequence,
      limit: req.limit ?? 100,
      encodedBudget,
    },
  );
  if (!page.ok)
    return {
      ok: false,
      code: page.code,
      error: 'The delegation transcript is unavailable.',
    };
  const unchanged =
    req.sinceRevision !== undefined && page.streamRevision <= req.sinceRevision;
  const result: ManagedDelegationTranscriptPageResult = {
    ...envelope,
    revision: page.streamRevision,
    items: unchanged ? [] : [...page.items],
    hasMore: unchanged ? false : page.hasMore,
    ...(unchanged ? { unchanged: true } : {}),
  };
  return Buffer.byteLength(JSON.stringify(result), 'utf8') >
    DELEGATION_COMPATIBILITY_PAGE_LIMITS.encodedBytes
    ? {
        ok: false,
        code: 'failed',
        error: 'The delegation transcript is unavailable.',
      }
    : result;
}

export async function readManagedDelegationTranscriptForUser(
  req: ManagedDelegationTranscriptPageRequest,
): Promise<ManagedDelegationTranscriptPageResult> {
  if (
    !validChatTarget(req) ||
    !validDelegationIdentifier(req.delegationId, 'delegationId') ||
    (req.limit !== undefined &&
      (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > 200)) ||
    (req.beforeSequence !== undefined &&
      (!Number.isSafeInteger(req.beforeSequence) || req.beforeSequence < 0)) ||
    (req.runGeneration !== undefined &&
      (!Number.isSafeInteger(req.runGeneration) || req.runGeneration < 1)) ||
    (req.sinceRevision !== undefined &&
      (!Number.isSafeInteger(req.sinceRevision) || req.sinceRevision < 0))
  )
    return {
      ok: false,
      code: 'invalid_request',
      error: 'Invalid delegation transcript request.',
    };
  const record = await new FileDelegationStorage(
    path.join(delegationDirectory(req), 'runs'),
  ).loadOne(req.delegationId);
  if (
    !record ||
    record.parent.projectId !== req.projectId ||
    !isSavedWorktreeReference(
      req.projectId,
      req.worktreeId,
      record.parent.worktreeId,
    ) ||
    record.parent.chatId !== req.chatId
  )
    return {
      ok: false,
      code: 'not_found',
      error: 'The delegation was not found in this chat.',
    };
  const input = recordReadInput(record);
  if (input.readMetadata?.current.store === 'stream') {
    try {
      const header = await delegationRecordReader.resolveGenerationHeader(
        input,
        req.runGeneration ?? record.state.runGeneration,
      );
      if (header.kind !== 'legacy')
        return await streamTranscriptPage(req, header);
    } catch (error) {
      if (error instanceof DelegationReadMetadataError) throw error;
      return {
        ok: false,
        code: 'failed',
        error: 'The delegation transcript is unavailable.',
      };
    }
  }
  const transcripts = [
    ...(legacyPrefixView(record).history ?? []),
    currentTranscript(record),
  ];
  const latest =
    req.runGeneration === undefined
      ? latestTranscript(transcripts, req.delegationId)
      : transcripts.find(
          (transcript) =>
            transcript.delegationId === req.delegationId &&
            transcript.runGeneration === req.runGeneration,
        );
  if (!latest)
    return {
      ok: false,
      code: 'not_found',
      error: 'The delegation transcript was not found.',
    };
  const { snapshot } = latest;
  if (req.sinceRevision !== undefined && latest.sequence <= req.sinceRevision)
    return {
      ok: true,
      task: latest.task,
      snapshot,
      runGeneration: latest.runGeneration,
      revision: latest.sequence,
      items: [],
      hasMore: false,
      unchanged: true,
    };
  const requestedLimit = req.limit ?? 100;
  const available = [...latest.transcript]
    .filter(
      (item) =>
        req.beforeSequence === undefined || item.sequence < req.beforeSequence,
    )
    .sort((left, right) => left.sequence - right.sequence);
  const items: AgentDelegationTranscriptItem[] = available.slice(
    Math.max(0, available.length - requestedLimit),
  );
  const page: ManagedDelegationTranscriptPage = {
    task: latest.task,
    snapshot,
    runGeneration: latest.runGeneration,
    revision: latest.sequence,
    items,
    hasMore: available.length > items.length,
  };
  return { ok: true, ...page };
}

export async function readManagedDelegationRootsForUser(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<ManagedDelegationRootEntry[]> {
  if (
    !validDelegationIdentifier(scope.projectId, 'projectId') ||
    !validDelegationIdentifier(scope.worktreeId, 'worktreeId')
  )
    return [];
  const directory = delegationDirectory(scope);
  const cached = managedDelegationRootCache.get(directory);
  if (cached && cached.expiresAt > Date.now())
    return cached.entries.map((entry) => ({ ...entry }));
  if (cached) managedDelegationRootCache.delete(directory);
  const { records } = await new FileDelegationStorage(
    path.join(directory, 'runs'),
  ).loadReadOnly({ skipInvalid: true });
  const grouped = new Map<
    string,
    { readonly records: StoredDelegation[]; lastActivityAt: number }
  >();
  const readInputs = new Map<StoredDelegation, DelegationRecordReadInput>();
  for (const record of records) {
    if (
      record.parent.projectId !== scope.projectId ||
      !isSavedWorktreeReference(
        scope.projectId,
        scope.worktreeId,
        record.parent.worktreeId,
      )
    )
      continue;
    const entries = grouped.get(record.parent.chatId);
    const input = recordReadInput(record);
    readInputs.set(record, input);
    const activity =
      input.readMetadata?.current.store === 'stream'
        ? input.readMetadata.lastActivityAt
        : delegationRecordLastActivityAt(record);
    if (entries) {
      entries.records.push(record);
      entries.lastActivityAt = Math.max(entries.lastActivityAt, activity);
    } else {
      grouped.set(record.parent.chatId, {
        records: [record],
        lastActivityAt: activity,
      });
    }
  }
  for (const [record, input] of Array.from(readInputs)) {
    if (input.readMetadata?.current.store !== 'stream') continue;
    const activity = await delegationRecordReader.resolveActivity(input);
    const group = grouped.get(record.parent.chatId);
    if (group) group.lastActivityAt = Math.max(group.lastActivityAt, activity);
  }
  const entries = Array.from(grouped, ([chatId, group]) => ({
    chatId,
    total: group.records.length,
    live: 0,
    lastActivityAt: group.lastActivityAt,
  }))
    .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
    .slice(0, 1000);
  managedDelegationRootCache.delete(directory);
  managedDelegationRootCache.set(directory, {
    entries,
    expiresAt: Date.now() + MANAGED_DELEGATION_ROOT_CACHE_TTL_MS,
  });
  while (
    managedDelegationRootCache.size > MANAGED_DELEGATION_ROOT_CACHE_SCOPES
  ) {
    const oldest = managedDelegationRootCache.keys().next().value;
    if (oldest === undefined) break;
    managedDelegationRootCache.delete(oldest);
  }
  return entries.map((entry) => ({ ...entry }));
}

export async function readManagedDelegationWorktreeSummaryForUser(
  scope: { readonly projectId: string; readonly worktreeId: string },
  delegationId: string,
  revision: string,
  signal: AbortSignal,
): Promise<ManagedDelegationWorktreeSummary> {
  if (
    !validDelegationIdentifier(scope.projectId, 'projectId') ||
    !validDelegationIdentifier(scope.worktreeId, 'worktreeId') ||
    !validDelegationIdentifier(delegationId, 'delegationId') ||
    !validDelegationIdentifier(revision, 'revision')
  )
    throw new Error('Invalid managed delegation worktree summary request.');
  const directory = delegationDirectory(scope);
  const record = await new FileDelegationStorage(
    path.join(directory, 'runs'),
  ).loadOne(delegationId);
  if (!record?.isolationRevision || record.isolationRevision !== revision)
    throw new Error("The revision isn't this delegate's starting revision.");
  const { readIsolatedDelegationWorktreeSummary } =
    await import('./manage-workspace');
  return readIsolatedDelegationWorktreeSummary({
    directory,
    delegationId,
    revision: record.isolationRevision,
    record,
    signal,
  });
}

export function closeManagedDelegationScopeForLifecycle(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}): Promise<void> {
  managedDelegationRootCache.delete(delegationDirectory(target));
  managedDelegationLifetimeStatus.changed(target);
  return Promise.resolve();
}
