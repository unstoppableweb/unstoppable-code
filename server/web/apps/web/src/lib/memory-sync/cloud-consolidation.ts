import { inspectMemoryLinks } from '@canopy/memory-consolidation/link-health';
import { measureMemoryConsolidation } from '@canopy/memory-consolidation/metrics';
import { recordUncommittedConsolidation } from './consolidation-state';
import { createHash, randomUUID } from 'node:crypto';
import {
  INBOX_INPUT_BUDGET_BYTES,
  IMPORTS_INPUT_BUDGET_BYTES,
  MAX_INBOX_FILES_PER_RUN,
  MEMORY_CONSOLIDATION_PACKAGE_VERSION,
  MEMORY_CONSOLIDATION_PROMPT_VERSION,
  TOPICS_INPUT_BUDGET_BYTES,
  importEntryFitsBudget,
  isListedTopicName,
  isMemoryIndexWithinLimits,
  logicalMemorySourcePath,
  promptEntryCostBytes,
  promptEntryFitsBudget,
  redactMemoryContent,
  runMemoryConsolidation,
  topicIdentity,
  type ConsolidationInput,
  type ConsolidationInputFile,
  type ConsolidationInputOmission,
  type MemoryConsolidationApplyPlan,
  type MemoryConsolidationResult,
  type ScopeTopicInventory,
} from '@canopy/memory-consolidation';
import {
  MEMORY_INDEX_PATH,
  MEMORY_SYNC_TIMINGS,
  createMemoryUlidFactory,
  isMemoryDocumentPath,
  type MemoryDocumentChange,
  type MemoryLease,
  type MemoryNoteRecord,
} from '@canopy/protocol/memory-sync';
import { loggerFor, type WebLogger } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  MemoryCloudChargeConflictError,
  recordMemoryCloudCharge,
  settleDueMemoryCloudCharges,
  settleMemoryCloudCharge,
  type MemoryCloudChargeDebit,
  type MemoryCloudChargeInput,
} from './cloud-charge-store';
import { currentServerConsolidationConsent } from './cloud-consent';
import { commitMemoryScope } from './commit-service';
import { cloudIneligibleNoteIds } from './cloud-note-eligibility';
import { sha256Hex } from './crypto';
import {
  MEMORY_DOCUMENT_VERSION_SELECT,
  memoryDocument,
  memoryDocumentsAtRevision,
} from './document-store';
import { MemorySyncHttpError } from './errors';
import {
  acquireMemoryLeaseLocked,
  releaseMemoryLease,
  renewMemoryLease,
  type AcquireMemoryLeaseResult,
} from './lease-store';
import { memoryUsageKey } from './lease-service';
import {
  resolveMemoryConsolidationPolicy,
  type MemoryConsolidationDecision,
  type MemoryConsolidationFunding,
  type MemoryConsolidationPolicyScope,
} from './consolidation-policy';
import { MEMORY_NOTE_RECORD_SELECT, memoryNoteRecord } from './note-records';
import { memorySyncFailure } from './results';
import { loadMemoryScope } from './scope-service';
import { withLockedMemoryScope } from './scope-store';
import { usedMemoryDocumentPaths } from './usage-store';

const logger = loggerFor('memory-sync-cloud-consolidation');
const DEFAULT_CANDIDATE_LIMIT = 10;
const TOPICS_PREFIX = 'topics/';
const CLOUD_RETRY_BASE_MS = MEMORY_SYNC_TIMINGS.consolidationMinIntervalMs;
const CLOUD_RETRY_MAX_MS = 24 * 60 * 60_000;

function cloudRetryDelayMs(attempts: number): number {
  return Math.min(
    CLOUD_RETRY_BASE_MS * 2 ** (attempts - 1),
    CLOUD_RETRY_MAX_MS,
  );
}

export interface CloudConsolidationModel {
  complete(input: {
    readonly signal: AbortSignal;
    readonly model: string;
    readonly system: string;
    readonly user: string;
    readonly schema: Record<string, unknown>;
    readonly beforeRequest: () => Promise<void>;
  }): Promise<{ readonly value: unknown; readonly costUsd?: number }>;
}

export class CloudConsolidationModelError extends Error {
  constructor(
    message: string,
    readonly costUsd: number | undefined,
  ) {
    super(message);
    this.name = 'CloudConsolidationModelError';
  }
}

export interface CloudConsolidationBilling extends MemoryConsolidationFunding {
  charge(input: MemoryCloudChargeDebit): Promise<void>;
}

export interface CloudConsolidationDependencies {
  readonly workerId: string;
  readonly model: CloudConsolidationModel;
  readonly billing: CloudConsolidationBilling;
  readonly rolloutEnabled: (userId: number) => Promise<boolean>;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly logger?: Pick<WebLogger, 'info' | 'warn'>;
  readonly limit?: number;
}

const CANDIDATE_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  kind: true,
} satisfies Prisma.MemoryScopeSelect;

const POLICY_SCOPE_SELECT = {
  userId: true,
  kind: true,
  projectExternalId: true,
  trackedWorkspaceId: true,
  serverConsolidation: true,
  syncState: true,
} satisfies Prisma.MemoryScopeSelect;

type CandidateScope = Prisma.MemoryScopeGetPayload<{
  select: typeof CANDIDATE_SELECT;
}>;

function backstopCutoffs(now: Date): {
  readonly pendingBefore: Date;
  readonly consolidatedBefore: Date;
} {
  return {
    pendingBefore: new Date(
      now.getTime() - MEMORY_SYNC_TIMINGS.cloudBackstopPendingAgeMs,
    ),
    consolidatedBefore: new Date(
      now.getTime() - MEMORY_SYNC_TIMINGS.consolidationMinIntervalMs,
    ),
  };
}

export function isCloudBackstopEligible(
  scope: {
    readonly syncState: 'ACTIVE' | 'SUSPENDED';
    readonly oldestPendingAt: Date | null;
    readonly lastConsolidatedAt: Date | null;
    readonly nextCloudAttemptAt: Date | null;
  },
  now: Date,
): boolean {
  const cutoffs = backstopCutoffs(now);
  return (
    scope.syncState === 'ACTIVE' &&
    scope.oldestPendingAt !== null &&
    scope.oldestPendingAt.getTime() <= cutoffs.pendingBefore.getTime() &&
    (scope.lastConsolidatedAt === null ||
      scope.lastConsolidatedAt.getTime() <=
        cutoffs.consolidatedBefore.getTime()) &&
    (scope.nextCloudAttemptAt === null ||
      scope.nextCloudAttemptAt.getTime() <= now.getTime())
  );
}

export async function listCloudConsolidationCandidates(
  now: Date,
  limit: number,
): Promise<CandidateScope[]> {
  const cutoffs = backstopCutoffs(now);
  return prisma.memoryScope.findMany({
    where: {
      syncState: 'ACTIVE',
      oldestPendingAt: { lte: cutoffs.pendingBefore },
      AND: [
        {
          OR: [
            { lastConsolidatedAt: null },
            { lastConsolidatedAt: { lte: cutoffs.consolidatedBefore } },
          ],
        },
        {
          OR: [
            { nextCloudAttemptAt: null },
            { nextCloudAttemptAt: { lte: now } },
          ],
        },
        {
          OR: [
            { lease: { is: null } },
            {
              lease: {
                is: {
                  OR: [
                    { state: 'RELEASED' },
                    { expiresAt: { lte: now } },
                    { maxUntil: { lte: now } },
                  ],
                },
              },
            },
          ],
        },
      ],
    },
    orderBy: [{ cloudAttempts: 'asc' }, { oldestPendingAt: 'asc' }],
    take: limit,
    select: CANDIDATE_SELECT,
  });
}

async function deferCloudAttempts(
  scope: CandidateScope,
  now: Date,
  log: Pick<WebLogger, 'warn'>,
): Promise<void> {
  try {
    await withLockedMemoryScope(
      { userId: scope.userId, scopeId: scope.externalId },
      async (tx, locked) => {
        const row = await tx.memoryScope.findUniqueOrThrow({
          where: { id: locked.id },
          select: { cloudAttempts: true, nextCloudAttemptAt: true },
        });
        if (
          row.nextCloudAttemptAt !== null &&
          row.nextCloudAttemptAt.getTime() > now.getTime()
        ) {
          return;
        }
        const attempts = row.cloudAttempts + 1;
        await tx.memoryScope.update({
          where: { id: locked.id },
          data: {
            cloudAttempts: attempts,
            nextCloudAttemptAt: new Date(
              now.getTime() + cloudRetryDelayMs(attempts),
            ),
          },
        });
      },
    );
  } catch (error) {
    log.warn('memory_sync.consolidation.defer_failed', {
      error,
    });
  }
}

export async function acquireCloudMemoryLease(input: {
  readonly userId: number;
  readonly scopeId: string;
  readonly workerId: string;
  readonly now: Date;
}): Promise<AcquireMemoryLeaseResult> {
  return withLockedMemoryScope(
    { userId: input.userId, scopeId: input.scopeId },
    async (tx, locked) => {
      const row = await tx.memoryScope.findUniqueOrThrow({
        where: { id: locked.id },
        select: {
          syncState: true,
          oldestPendingAt: true,
          lastConsolidatedAt: true,
          nextCloudAttemptAt: true,
        },
      });
      if (!isCloudBackstopEligible(row, input.now)) {
        return memorySyncFailure('memory_lease_not_eligible');
      }
      return acquireMemoryLeaseLocked(
        tx,
        locked,
        { kind: 'cloud', workerId: input.workerId },
        'scheduled',
        input.now,
      );
    },
  );
}

interface CollectedInput {
  readonly input: ConsolidationInput;
  readonly oversizedImports: ConsolidationInputOmission;
  readonly noteIds: ReadonlyMap<string, string>;
  readonly scopeTopics: ScopeTopicInventory;
  readonly topicVersions: ReadonlyMap<string, number>;
  readonly usageTracked: boolean;
}

interface UsageRow {
  readonly usageCount: number;
  readonly lastUsedAt: string | null;
  readonly firstSeenAt: string;
}

function compareTopicsForRetention(
  left: ConsolidationInputFile,
  right: ConsolidationInputFile,
): number {
  return (
    right.usage.usageCount - left.usage.usageCount ||
    (right.usage.lastUsedAt ?? '').localeCompare(left.usage.lastUsedAt ?? '') ||
    left.filename.localeCompare(right.filename)
  );
}

function selectWithinBudget(
  candidates: readonly ConsolidationInputFile[],
  budgetBytes: number,
  maxFiles: number,
  onOverBudget: 'stop' | 'skip',
): { files: ConsolidationInputFile[]; omitted: ConsolidationInputOmission } {
  const files: ConsolidationInputFile[] = [];
  const omitted: ConsolidationInputOmission = { fileCount: 0, totalBytes: 0 };
  let included = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    const file = candidates[index];
    if (file === undefined) continue;
    const cost = promptEntryCostBytes(file);
    if (files.length >= maxFiles || included + cost > budgetBytes) {
      omitted.fileCount += 1;
      omitted.totalBytes += cost;
      if (
        files.length >= maxFiles ||
        (onOverBudget === 'stop' && promptEntryFitsBudget(file, budgetBytes))
      ) {
        for (const rest of candidates.slice(index + 1)) {
          omitted.fileCount += 1;
          omitted.totalBytes += promptEntryCostBytes(rest);
        }
        break;
      }
      continue;
    }
    files.push(file);
    included += cost;
  }
  return { files, omitted };
}

function inputHash(input: {
  readonly memoryMd: string;
  readonly files: readonly ConsolidationInputFile[];
}): string {
  const hash = createHash('sha256');
  hash.update(`${MEMORY_INDEX_PATH}\0`);
  hash.update(input.memoryMd);
  for (const file of [...input.files].sort((left, right) =>
    left.fileKey.localeCompare(right.fileKey),
  )) {
    hash.update('\0');
    hash.update(file.fileKey);
    hash.update('\0');
    hash.update(file.content);
    if (file.importMetadata !== undefined) {
      hash.update('\0import\0');
      hash.update(JSON.stringify(file.importMetadata));
    }
  }
  return hash.digest('hex');
}

async function usageByKey(
  tx: Prisma.TransactionClient,
  scopeRowId: number,
): Promise<Map<string, UsageRow>> {
  const rows = await tx.memoryUsageCounter.groupBy({
    by: ['fileKeyIdentity'],
    where: { memoryScopeId: scopeRowId },
    _sum: { usageCount: true },
    _max: { lastUsedAt: true },
    _min: { firstSeenAt: true },
  });
  return new Map(
    rows.flatMap((row) =>
      row._min.firstSeenAt === null
        ? []
        : [
            [
              row.fileKeyIdentity,
              {
                usageCount: row._sum.usageCount ?? 0,
                lastUsedAt: row._max.lastUsedAt?.toISOString() ?? null,
                firstSeenAt: row._min.firstSeenAt.toISOString(),
              },
            ],
          ],
    ),
  );
}

function fileUsage(
  usage: ReadonlyMap<string, UsageRow>,
  fileKey: string,
  createdAt: string,
): ConsolidationInputFile['usage'] {
  const row = usage.get(memoryUsageKey(fileKey));
  return {
    usageCount: row?.usageCount ?? 0,
    lastUsedAt: row?.lastUsedAt ?? null,
    createdAt: row?.firstSeenAt ?? createdAt,
  };
}

type PendingNoteInput =
  | {
      readonly kind: 'inbox' | 'import';
      readonly file: ConsolidationInputFile;
    }
  | { readonly kind: 'oversized'; readonly costBytes: number }
  | { readonly kind: 'skipped' };

function pendingNoteInput(
  note: MemoryNoteRecord,
  usage: ReadonlyMap<string, UsageRow>,
): PendingNoteInput {
  const filename = note.fileKey.slice(note.fileKey.indexOf('/') + 1);
  const base = {
    fileKey: note.fileKey,
    filename,
    content: note.body,
    modifiedAt: note.modifiedAt,
    usage: fileUsage(usage, note.fileKey, note.createdAt),
  };
  const source = note.importSource;
  if (source === undefined) return { kind: 'inbox', file: base };
  if (source.tool === 'canopy-device') return { kind: 'skipped' };
  const importMetadata = {
    sourceTool: source.tool,
    originalPath: redactMemoryContent(
      logicalMemorySourcePath(source.tool, source.sourceFilename),
    ),
    sourceFilename: redactMemoryContent(source.sourceFilename),
    ...(source.repo === undefined ? {} : { repo: source.repo }),
    modified: source.modifiedAt,
  };
  const file = { ...base, importMetadata };
  return importEntryFitsBudget({
    filename,
    content: note.body,
    ...importMetadata,
  })
    ? { kind: 'import', file }
    : { kind: 'oversized', costBytes: promptEntryCostBytes(file) };
}

async function collectCloudConsolidationInput(
  scope: {
    readonly id: number;
    readonly externalId: string;
    readonly kind: 'USER' | 'PROJECT';
  },
  baseRevision: number,
): Promise<CollectedInput> {
  return prisma.$transaction(
    async (tx) => {
      const head = await tx.memoryScope.findUniqueOrThrow({
        where: { id: scope.id },
        select: { usageTrackingSince: true },
      });
      const usage = await usageByKey(tx, scope.id);
      const versions = await tx.memoryDocumentVersion.findMany({
        where: memoryDocumentsAtRevision(scope.id, baseRevision),
        orderBy: { pathIdentity: 'asc' },
        select: { ...MEMORY_DOCUMENT_VERSION_SELECT, createdAt: true },
      });
      let memoryMd = '';
      const topics: ConsolidationInputFile[] = [];
      const topicNames: string[] = [];
      const topicIdentities = new Set<string>();
      const topicVersions = new Map<string, number>();
      for (const version of versions) {
        const document = memoryDocument(scope.externalId, version);
        if (version.pathIdentity === MEMORY_INDEX_PATH) {
          memoryMd = document.content;
          continue;
        }
        const filename = document.path.slice(TOPICS_PREFIX.length);
        topicIdentities.add(topicIdentity(filename));
        topicVersions.set(document.path, version.revisionAdded);
        if (isListedTopicName(filename)) topicNames.push(filename);
        topics.push({
          fileKey: document.path,
          filename,
          content: document.content,
          modifiedAt: version.createdAt.toISOString(),
          usage: fileUsage(
            usage,
            document.path,
            version.createdAt.toISOString(),
          ),
        });
      }
      const notes = await tx.memoryNote.findMany({
        where: { memoryScopeId: scope.id, state: 'PENDING' },
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        select: MEMORY_NOTE_RECORD_SELECT,
      });
      const ineligible = new Set(
        await cloudIneligibleNoteIds(
          tx,
          scope,
          notes.map((row) => row.externalId),
        ),
      );
      const noteIds = new Map<string, string>();
      const inbox: ConsolidationInputFile[] = [];
      const imports: ConsolidationInputFile[] = [];
      const oversizedImports: ConsolidationInputOmission = {
        fileCount: 0,
        totalBytes: 0,
      };
      for (const row of notes) {
        if (ineligible.has(row.externalId)) continue;
        const note = memoryNoteRecord(scope.externalId, row);
        const pending = pendingNoteInput(note, usage);
        if (pending.kind === 'skipped') continue;
        if (pending.kind === 'oversized') {
          oversizedImports.fileCount += 1;
          oversizedImports.totalBytes += pending.costBytes;
          continue;
        }
        (pending.kind === 'inbox' ? inbox : imports).push(pending.file);
        noteIds.set(note.fileKey, note.noteId);
      }
      imports.sort(
        (left, right) =>
          (left.importMetadata?.modified ?? '').localeCompare(
            right.importMetadata?.modified ?? '',
          ) || left.fileKey.localeCompare(right.fileKey),
      );
      const inboxBatch = selectWithinBudget(
        inbox,
        INBOX_INPUT_BUDGET_BYTES,
        MAX_INBOX_FILES_PER_RUN,
        'stop',
      );
      const importBatch = selectWithinBudget(
        imports,
        IMPORTS_INPUT_BUDGET_BYTES,
        Number.POSITIVE_INFINITY,
        'stop',
      );
      const topicBatch = selectWithinBudget(
        [...topics].sort(compareTopicsForRetention),
        TOPICS_INPUT_BUDGET_BYTES,
        Number.POSITIVE_INFINITY,
        'skip',
      );
      const files = [...topics, ...inboxBatch.files, ...importBatch.files];
      return {
        input: {
          memoryMd,
          allTopicFiles: topics,
          linkHealth: inspectMemoryLinks({ memoryMd, topicFiles: topics }),
          topicFiles: topicBatch.files,
          inboxFiles: inboxBatch.files,
          importFiles: importBatch.files,
          omittedTopicFiles: topicBatch.omitted,
          omittedInboxFiles: inboxBatch.omitted,
          omittedImportFiles: {
            fileCount:
              importBatch.omitted.fileCount + oversizedImports.fileCount,
            totalBytes:
              importBatch.omitted.totalBytes + oversizedImports.totalBytes,
          },
          inputHash: inputHash({ memoryMd, files }),
          indexWithinLimits: isMemoryIndexWithinLimits(memoryMd),
          usageTrackingSince: head.usageTrackingSince?.toISOString() ?? null,
        },
        oversizedImports,
        noteIds,
        scopeTopics: { names: topicNames, identities: topicIdentities },
        topicVersions,
        usageTracked: usage.size > 0,
      };
    },
    { isolationLevel: 'RepeatableRead', timeout: 60_000 },
  );
}

async function confirmPrunableTopics(
  scope: { readonly id: number },
  collected: CollectedInput,
  candidates: readonly ConsolidationInputFile[],
): Promise<ConsolidationInputFile[]> {
  if (candidates.length === 0 || !collected.usageTracked) return [];
  const paths = candidates.map((file) => file.fileKey);
  const used = new Set(await usedMemoryDocumentPaths(prisma, scope.id, paths));
  const current = await prisma.memoryDocumentVersion.findMany({
    where: {
      memoryScopeId: scope.id,
      revisionRemoved: null,
      path: { in: paths },
    },
    select: { path: true, revisionAdded: true },
  });
  const currentRevision = new Map(
    current.map((version) => [version.path, version.revisionAdded]),
  );
  return candidates.filter(
    (file) =>
      currentRevision.get(file.fileKey) ===
        collected.topicVersions.get(file.fileKey) && !used.has(file.fileKey),
  );
}

function noteIdsOf(
  collected: CollectedInput,
  files: readonly ConsolidationInputFile[],
): string[] {
  return files.flatMap((file) => {
    const noteId = collected.noteIds.get(file.fileKey);
    return noteId === undefined ? [] : [noteId];
  });
}

function planChanges(
  plan: MemoryConsolidationApplyPlan,
): MemoryDocumentChange[] {
  const changes: MemoryDocumentChange[] = [];
  if (plan.writesDocuments) {
    changes.push({
      op: 'put',
      path: MEMORY_INDEX_PATH,
      content: plan.output.memoryMd,
      contentHash: sha256Hex(plan.output.memoryMd),
    });
    for (const topic of plan.output.topicFiles ?? []) {
      const path = `${TOPICS_PREFIX}${topic.filename}`;
      if (!isMemoryDocumentPath(path)) {
        throw new Error('Consolidation produced a topic name the sync rejects');
      }
      changes.push({
        op: 'put',
        path,
        content: topic.content,
        contentHash: sha256Hex(topic.content),
      });
    }
  }
  for (const topic of plan.prunedTopics) {
    changes.push({ op: 'delete', path: topic.fileKey });
  }
  return changes;
}

const SUPERSEDED_CODES = new Set([
  'memory_revision_conflict',
  'memory_notes_changed',
  'memory_lease_lost',
  'memory_scope_suspended',
  'memory_scope_device_only',
  'memory_sync_disabled',
]);

export type CloudConsolidationOutcome =
  | MemoryConsolidationResult['status']
  | 'skipped';

export interface CloudConsolidationRun {
  readonly status: CloudConsolidationOutcome;
  readonly reason?: string;
  readonly committedRevision?: number;
  readonly costUsd: number;
}

interface RunProgress {
  modelCalled: boolean;
  costUsd: number;
  consumedNotes: number;
}

interface RunContext {
  readonly scope: CandidateScope;
  readonly decision: Extract<MemoryConsolidationDecision, { allowed: true }>;
  readonly lease: MemoryLease;
  readonly usageRequestId: string;
  readonly dependencies: CloudConsolidationDependencies;
  readonly controller: AbortController;
  readonly progress: RunProgress;
}

const ROLLOUT_OFF = 'memory_sync_rollout_off';

const SHUT_DOWN: CloudConsolidationRun = {
  status: 'cancelled',
  reason: 'shutdown',
  costUsd: 0,
};

const LEASE_LOST: CloudConsolidationRun = {
  status: 'cancelled',
  reason: 'memory_lease_lost',
  costUsd: 0,
};

const ROLLOUT_STOPPED: CloudConsolidationRun = {
  status: 'cancelled',
  reason: ROLLOUT_OFF,
  costUsd: 0,
};

async function ownerRolloutOn(
  scope: CandidateScope,
  dependencies: CloudConsolidationDependencies,
): Promise<boolean> {
  try {
    return await dependencies.rolloutEnabled(scope.userId);
  } catch (error) {
    (dependencies.logger ?? logger).warn(
      'memory_sync.consolidation.rollout_check_failed',
      { error: error instanceof Error ? error.name : 'error' },
    );
    return false;
  }
}

const CONSENT_WITHHELD = 'consent_withheld';
const SCOPE_NOT_FOUND = 'memory_scope_not_found';

const SCOPE_GONE: CloudConsolidationRun = {
  status: 'skipped',
  reason: SCOPE_NOT_FOUND,
  costUsd: 0,
};

class CloudDispatchRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`Cloud consolidation may no longer process this input: ${reason}`);
    this.name = 'CloudDispatchRefusedError';
  }
}

async function currentPolicyScope(
  scope: CandidateScope,
): Promise<MemoryConsolidationPolicyScope | null> {
  return prisma.memoryScope.findUnique({
    where: { id: scope.id },
    select: POLICY_SCOPE_SELECT,
  });
}

async function currentProcessingRefusal(
  context: RunContext,
  inputNoteIds: readonly string[],
): Promise<string | null> {
  const current = await currentPolicyScope(context.scope);
  if (current === null) return SCOPE_NOT_FOUND;
  const decision = await resolveMemoryConsolidationPolicy(
    current,
    context.dependencies.billing,
    { modelId: context.decision.modelId },
  );
  if (!decision.allowed) return decision.reason;
  const closed = await cloudIneligibleNoteIds(
    prisma,
    context.scope,
    inputNoteIds,
  );
  return closed.length > 0 ? 'memory_notes_changed' : null;
}

function runCharge(context: RunContext): MemoryCloudChargeInput {
  return {
    owner: context.decision.payer.owner,
    actorUserId: context.decision.payer.actorUserId,
    costUsd: context.progress.costUsd,
    usageRequestId: context.usageRequestId,
    modelId: context.decision.modelId,
    leaseId: context.lease.leaseId,
    leaseEpoch: context.lease.epoch,
  };
}

async function runLeased(context: RunContext): Promise<CloudConsolidationRun> {
  const { scope, decision, lease, dependencies, controller, progress } =
    context;
  const now = dependencies.now ?? ((): Date => new Date());
  const log = dependencies.logger ?? logger;
  const nextCommitId = createMemoryUlidFactory();
  const collected = await collectCloudConsolidationInput(
    scope,
    lease.baseRevision,
  );
  if (collected.oversizedImports.fileCount > 0) {
    log.warn('memory_sync.consolidation.import_too_large', {
      notes: collected.oversizedImports.fileCount,
      bytes: collected.oversizedImports.totalBytes,
    });
  }
  const inputNoteIds = noteIdsOf(collected, [
    ...collected.input.inboxFiles,
    ...collected.input.importFiles,
  ]);
  let committedRevision: number | undefined;
  let refusal: string | undefined;
  let dispatchRefusal: string | undefined;
  const fence = { leaseId: lease.leaseId, epoch: lease.epoch };
  const result = await runMemoryConsolidation(collected.input, {
    model: async (request) => {
      const gate = async (): Promise<void> => {
        if (dispatchRefusal !== undefined) {
          throw new CloudDispatchRefusedError(dispatchRefusal);
        }
        const refused = await currentProcessingRefusal(
          context,
          inputNoteIds,
        ).catch((error: unknown) => {
          controller.abort();
          throw error;
        });
        if (refused === null) return;
        dispatchRefusal = refused;
        controller.abort();
        log.warn('memory_sync.consolidation.dispatch_refused', {
          reason: refused,
          purpose: request.purpose,
          modelCalled: progress.modelCalled,
        });
        throw new CloudDispatchRefusedError(refused);
      };
      await gate();
      progress.modelCalled = true;
      try {
        const answer = await dependencies.model.complete({
          signal: controller.signal,
          model: decision.modelId,
          system: request.systemPrompt,
          user: request.userMessage,
          schema: request.schema,
          beforeRequest: gate,
        });
        progress.costUsd += answer.costUsd ?? 0;
        return { value: answer.value };
      } catch (error) {
        if (error instanceof CloudConsolidationModelError) {
          progress.costUsd += error.costUsd ?? 0;
        }
        throw error;
      }
    },
    shouldContinue: () => !controller.signal.aborted,
    listScopeTopics: async () => collected.scopeTopics,
    confirmPrunable: (candidates) =>
      confirmPrunableTopics(scope, collected, candidates),
    apply: async (plan) => {
      const consumedNoteIds = noteIdsOf(collected, [
        ...plan.consumedInboxFiles,
        ...plan.consumedImportFiles,
      ]);
      const changes = planChanges(plan);
      if (changes.length === 0 && consumedNoteIds.length === 0) return true;
      const refused = await currentProcessingRefusal(context, inputNoteIds);
      if (refused !== null) {
        refusal = refused;
        return false;
      }
      if (!(await ownerRolloutOn(scope, dependencies))) {
        refusal = ROLLOUT_OFF;
        return false;
      }
      try {
        const committed = await commitMemoryScope({
          userId: scope.userId,
          scope: await loadMemoryScope(scope.userId, scope.externalId),
          holder: { kind: 'cloud', workerId: dependencies.workerId },
          inputNoteIds,
          prunedTopicPaths: plan.prunedTopics.map((topic) => topic.fileKey),
          ...(progress.costUsd > 0 ? { cloudCharge: runCharge(context) } : {}),
          request: {
            commitId: nextCommitId(),
            kind: 'consolidation',
            baseRevision: lease.baseRevision,
            lease: fence,
            changes,
            consumedNoteIds,
            metadata: {
              consolidation: plan.consolidation,
              model: {
                modelId: decision.modelId,
                ...(decision.modelId.includes('/')
                  ? { provider: decision.modelId.split('/')[0] }
                  : {}),
              },
              promptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
              consolidationPackageVersion: MEMORY_CONSOLIDATION_PACKAGE_VERSION,
              inputHash: collected.input.inputHash,
            },
          },
        });
        committedRevision = committed.revision.revision;
        progress.consumedNotes = consumedNoteIds.length;
        return true;
      } catch (error) {
        if (!(error instanceof MemorySyncHttpError)) throw error;
        if (error.code === 'memory_lease_not_eligible') {
          refusal = CONSENT_WITHHELD;
          return false;
        }
        if (SUPERSEDED_CODES.has(error.code)) {
          refusal = error.code;
          return false;
        }
        throw error;
      }
    },
    warn: (message: string, code: string): void => {
      if (dispatchRefusal !== undefined) return;
      log.warn('memory_sync.consolidation.warning', { code });
    },
    now,
  });
  if (result.metrics !== undefined) {
    log.info('memory_sync.consolidation.health', { ...result.metrics });
  }
  if (
    committedRevision === undefined &&
    refusal === undefined &&
    dispatchRefusal === undefined &&
    !controller.signal.aborted
  ) {
    const tree = {
      memoryMd: collected.input.memoryMd,
      topicFiles: collected.input.allTopicFiles ?? collected.input.topicFiles,
    };
    await recordUncommittedConsolidation(
      { userId: scope.userId, scopeId: scope.externalId },
      lease.baseRevision,
      {
        result: result.status,
        metrics: result.metrics ?? measureMemoryConsolidation(tree, tree, 0),
      },
      now(),
    );
  }
  if (dispatchRefusal !== undefined) {
    return {
      status: 'skipped',
      reason: dispatchRefusal,
      costUsd: progress.costUsd,
    };
  }
  if (result.status === 'cancelled' && !progress.modelCalled) {
    return dependencies.signal?.aborted ? SHUT_DOWN : LEASE_LOST;
  }
  const reason =
    refusal ??
    (result.status === 'failed' || result.status === 'invalid-output'
      ? result.status
      : undefined);
  return {
    status: result.status,
    ...(reason === undefined ? {} : { reason }),
    ...(committedRevision === undefined ? {} : { committedRevision }),
    costUsd: progress.costUsd,
  };
}

function countsAsAttempt(
  run: CloudConsolidationRun,
  progress: RunProgress,
): boolean {
  if (progress.consumedNotes > 0) return false;
  if (run.reason === ROLLOUT_OFF) return false;
  return progress.modelCalled || run.status !== 'cancelled';
}

const RELEASE_OUTCOME: Readonly<
  Record<
    CloudConsolidationOutcome,
    'committed' | 'clean' | 'abandoned' | 'failed'
  >
> = {
  success: 'committed',
  partial: 'committed',
  clean: 'clean',
  cancelled: 'abandoned',
  'invalid-output': 'failed',
  failed: 'failed',
  skipped: 'abandoned',
};

async function releaseCloudLease(
  scope: CandidateScope,
  lease: MemoryLease,
  status: CloudConsolidationOutcome,
  now: Date,
): Promise<void> {
  await releaseMemoryLease({
    scope: { userId: scope.userId, scopeId: scope.externalId },
    fence: { leaseId: lease.leaseId, epoch: lease.epoch },
    outcome: RELEASE_OUTCOME[status],
    now,
  }).catch(() => undefined);
}

export async function consolidateMemoryScopeInCloud(
  scope: CandidateScope,
  dependencies: CloudConsolidationDependencies,
): Promise<CloudConsolidationRun> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  dependencies.signal?.addEventListener('abort', stop, { once: true });
  try {
    if (dependencies.signal?.aborted) return SHUT_DOWN;
    return await consolidateUntilShutDown(scope, dependencies, controller);
  } finally {
    dependencies.signal?.removeEventListener('abort', stop);
  }
}

async function consolidateUntilShutDown(
  scope: CandidateScope,
  dependencies: CloudConsolidationDependencies,
  controller: AbortController,
): Promise<CloudConsolidationRun> {
  const now = dependencies.now ?? ((): Date => new Date());
  const log = dependencies.logger ?? logger;
  const current = await currentPolicyScope(scope);
  if (current === null) return SCOPE_GONE;
  const rollout = await dependencies
    .rolloutEnabled(scope.userId)
    .catch((error: unknown) => {
      log.warn('memory_sync.consolidation.rollout_check_failed', {
        error: error instanceof Error ? error.name : 'error',
      });
      return null;
    });
  if (rollout === null) {
    return { status: 'skipped', reason: ROLLOUT_OFF, costUsd: 0 };
  }
  if (!rollout) {
    await deferCloudAttempts(scope, now(), log);
    return { status: 'skipped', reason: ROLLOUT_OFF, costUsd: 0 };
  }
  const decision = await resolveMemoryConsolidationPolicy(
    current,
    dependencies.billing,
  );
  if (dependencies.signal?.aborted) return SHUT_DOWN;
  if (!decision.allowed) {
    await deferCloudAttempts(scope, now(), log);
    return { status: 'skipped', reason: decision.reason, costUsd: 0 };
  }
  const acquired = await acquireCloudMemoryLease({
    userId: scope.userId,
    scopeId: scope.externalId,
    workerId: dependencies.workerId,
    now: now(),
  });
  if (!acquired.ok)
    return { status: 'skipped', reason: acquired.code, costUsd: 0 };
  const { lease } = acquired;
  if (dependencies.signal?.aborted) {
    await releaseCloudLease(scope, lease, SHUT_DOWN.status, now());
    return SHUT_DOWN;
  }
  if (!(await ownerRolloutOn(scope, dependencies))) {
    await releaseCloudLease(scope, lease, ROLLOUT_STOPPED.status, now());
    return ROLLOUT_STOPPED;
  }
  const renewal = setInterval(() => {
    void renewMemoryLease({
      scope: { userId: scope.userId, scopeId: scope.externalId },
      fence: { leaseId: lease.leaseId, epoch: lease.epoch },
      now: now(),
    })
      .then((renewed) => {
        if (!renewed.ok) controller.abort();
      })
      .catch(() => undefined);
  }, MEMORY_SYNC_TIMINGS.leaseRenewIntervalMs);
  renewal.unref();
  const progress: RunProgress = {
    modelCalled: false,
    costUsd: 0,
    consumedNotes: 0,
  };
  const context: RunContext = {
    scope,
    decision,
    lease,
    usageRequestId: `memory-sync:${randomUUID()}`,
    dependencies,
    controller,
    progress,
  };
  let run: CloudConsolidationRun;
  try {
    run = await runLeased(context);
  } catch (error) {
    run = {
      status: 'failed',
      reason: error instanceof Error ? error.name : 'error',
      costUsd: progress.costUsd,
    };
  } finally {
    clearInterval(renewal);
  }
  const owed = await recordOwedCharge(context, run, now(), log);
  if (countsAsAttempt(run, progress)) {
    await deferCloudAttempts(scope, now(), log);
  }
  await releaseCloudLease(scope, lease, run.status, now());
  if (owed !== null) await debitOwedCharge(owed, dependencies, now(), log);
  return run;
}

interface OwedCharge {
  readonly charge: MemoryCloudChargeInput;
  readonly recorded: boolean;
}

async function recordOwedCharge(
  context: RunContext,
  run: CloudConsolidationRun,
  now: Date,
  log: Pick<WebLogger, 'warn'>,
): Promise<OwedCharge | null> {
  const { progress, scope } = context;
  const waived =
    progress.costUsd > 0 && (await consentWithdrawnBeforeCommit(scope, run));
  if (run.reason === CONSENT_WITHHELD || waived) {
    log.warn('memory_sync.consolidation.consent_withdrawn', {
      status: run.status,
      modelCalled: progress.modelCalled,
      waivedCostUsd: roundedUsd(waived ? progress.costUsd : 0),
    });
  }
  if (progress.costUsd <= 0 || waived) return null;
  const charge = runCharge(context);
  const recorded = await recordRunCharge(scope, charge, now, log);
  if (recorded === 'conflict') return null;
  return { charge, recorded: recorded === 'recorded' };
}

async function debitOwedCharge(
  owed: OwedCharge,
  dependencies: CloudConsolidationDependencies,
  now: Date,
  log: Pick<WebLogger, 'info' | 'warn'>,
): Promise<void> {
  const debit = (charge: MemoryCloudChargeDebit): Promise<void> =>
    dependencies.billing.charge(charge);
  try {
    if (owed.recorded) {
      await settleMemoryCloudCharge(
        owed.charge.usageRequestId,
        debit,
        now,
        log,
      );
    } else {
      await debit(owed.charge);
    }
  } catch (error) {
    log.warn('memory_sync.consolidation.charge_failed', {
      recorded: owed.recorded,
      error,
    });
  }
}

function roundedUsd(costUsd: number): number {
  return Math.round(costUsd * 1_000_000) / 1_000_000;
}

async function consentWithdrawnBeforeCommit(
  scope: CandidateScope,
  run: CloudConsolidationRun,
): Promise<boolean> {
  if (run.committedRevision !== undefined) return false;
  if (run.reason === CONSENT_WITHHELD) return true;
  try {
    return (await currentServerConsolidationConsent(scope)) === false;
  } catch {
    return false;
  }
}

async function recordRunCharge(
  scope: CandidateScope,
  charge: MemoryCloudChargeInput,
  now: Date,
  log: Pick<WebLogger, 'warn'>,
): Promise<'recorded' | 'unrecorded' | 'conflict'> {
  try {
    const exists = await prisma.memoryScope.count({ where: { id: scope.id } });
    const linked = exists > 0 ? scope.id : null;
    await recordMemoryCloudCharge(prisma, linked, charge, now);
    return 'recorded';
  } catch (error) {
    if (error instanceof MemoryCloudChargeConflictError) {
      log.warn('memory_sync.consolidation.charge_conflict', {
        costUsd: roundedUsd(charge.costUsd),
        leaseEpoch: charge.leaseEpoch,
      });
      return 'conflict';
    }
    log.warn('memory_sync.consolidation.charge_unrecorded', {
      costUsd: roundedUsd(charge.costUsd),
      error,
    });
    return 'unrecorded';
  }
}

async function settleOwedCharges(
  dependencies: CloudConsolidationDependencies,
  now: Date,
  log: Pick<WebLogger, 'info' | 'warn'>,
): Promise<void> {
  try {
    const swept = await settleDueMemoryCloudCharges({
      charge: (debit) => dependencies.billing.charge(debit),
      now,
      log,
      signal: dependencies.signal,
    });
    if (swept.settled + swept.retrying + swept.deadLettered > 0) {
      log.info('memory_sync.consolidation.charges_retried', { ...swept });
    }
  } catch (error) {
    log.warn('memory_sync.consolidation.charge_sweep_failed', {
      error,
    });
  }
}

export async function runMemorySyncCloudConsolidationPass(
  dependencies: CloudConsolidationDependencies,
): Promise<{ readonly scopes: number; readonly committed: number }> {
  const log = dependencies.logger ?? logger;
  const now = dependencies.now ?? ((): Date => new Date());
  if (!dependencies.signal?.aborted) {
    await settleOwedCharges(dependencies, now(), log);
  }
  const candidates = await listCloudConsolidationCandidates(
    now(),
    dependencies.limit ?? DEFAULT_CANDIDATE_LIMIT,
  );
  let committed = 0;
  for (const scope of candidates) {
    if (dependencies.signal?.aborted) break;
    const startedAt = Date.now();
    const run = await consolidateMemoryScopeInCloud(scope, dependencies);
    if (run.committedRevision !== undefined) committed += 1;
    log.info('memory_sync.consolidation.run', {
      holder: 'cloud',
      status: run.status,
      ...(run.reason === undefined ? {} : { reason: run.reason }),
      committed: run.committedRevision !== undefined,
      durationMs: Date.now() - startedAt,
      costUsd: roundedUsd(run.costUsd),
    });
  }
  return { scopes: candidates.length, committed };
}
