import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats, type Dir, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { THINKING_LEVELS } from '@canopy/protocol/thinking';
import {
  DELEGATION_STORAGE_ENTRY_LIMIT,
  DELEGATION_STORAGE_RECORD_LIMIT,
} from '@canopy/protocol/delegation/discovery';
import {
  type AgentDelegationTranscriptItem,
  type AgentDelegationTranscript,
  type AgentDelegationSnapshot,
  DELEGATION_APPLY_FAILURE_LIMITS,
  DELEGATION_APPLY_FAILURE_REASONS,
  DELEGATION_APPLY_ISSUE_REASONS,
  DELEGATION_CAPABILITY_SKIP_REASONS,
  DELEGATION_STOP_REASONS,
  isDelegationCapabilitySummary,
  isAgentDelegationTranscript,
  isAgentDelegationTranscriptItem,
  parseAgentDelegationSpawnRequest,
} from '@canopy/protocol/delegation';
import {
  delegationContentVersion,
  type DelegationStorage,
  type StoredDelegation,
} from './broker';
import { DELEGATION_APPLY_FILE_BOUND } from './apply-limits';
import {
  DELEGATION_CAPABILITY_GRANT_LIMITS,
  isDelegationCapabilityId,
  type DelegationCapabilityGrant,
} from './capability-grant';
import {
  decodeManagedMessageReceiptV2,
  encodeManagedMessageReceiptV2,
  isVersionedManagedMessageReceipt,
  type ManagedMessageReceiptV2,
} from './managed-message-receipt-v2';
import type { StoredManagedDelegationMessageResult } from './managed-message-receipt-v2';
export type { StoredManagedDelegationMessageResult } from './managed-message-receipt-v2';
import { delegationHostOperatingSystem as hostOperatingSystem } from './delegation-host-ports';
import { assertPrivateDirectoryAcl, renameWithRetry } from './private-storage';
import {
  decodeStoredDelegationV3,
  encodeStoredDelegationV3,
} from './record-v3';
import { DelegationReadMetadataError } from './record-read-metadata';
import { isTerminalDelegationSummary } from './terminal-summary';

export const DELEGATION_STORAGE_RECORD_MAX_BYTES = 32 * 1024 * 1024;
const RECORD_RETRY_WINDOW_MS = 250;
const RECORD_RETRY_DELAY_MS = 5;

export interface DelegationRecordVersionCounts {
  readonly v1: number;
  readonly v2: number;
  readonly v3: number;
}

type DelegationRecordVersion = 1 | 2 | 3;

const DELEGATION_RECORD_PREFIX_BYTES = 64;
const DELEGATION_RECORD_PREFIX = /^\{"version":([123]),"/;
const DELEGATION_RECORD_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
const CLOSING_BRACE = 0x7d;

class DelegationRecordNotFileError extends Error {
  public constructor() {
    super('Invalid delegation storage entry');
  }
}

export class InvalidRetainedDelegationRecordError extends Error {
  public constructor() {
    super('Invalid retained delegation record');
    this.name = 'InvalidRetainedDelegationRecordError';
  }
}

function isNoFollowRefusal(error: unknown): boolean {
  return (
    constants.O_NOFOLLOW !== undefined &&
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ELOOP' || error.code === 'EMLINK')
  );
}
async function recordOutcome<T>(
  read: () => Promise<T>,
  sameDirectory: () => Promise<boolean>,
): Promise<
  | { readonly kind: 'read'; readonly value: T }
  | { readonly kind: 'absent' }
  | { readonly kind: 'damaged' }
> {
  try {
    return { kind: 'read', value: await read() };
  } catch (error) {
    if (error instanceof DelegationRecordNotFileError) throw error;
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      if (await sameDirectory()) return { kind: 'absent' };
      throw new Error('Delegation storage directory changed during the scan');
    }
    return { kind: 'damaged' };
  }
}

const DIRECTORY_CHANGED =
  'Delegation storage directory changed during the scan';

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export async function openScanDirectory(
  directory: string,
  validate: () => Promise<boolean>,
  useDirectoryHandle: boolean = constants.O_DIRECTORY !== undefined,
): Promise<
  | {
      readonly entries: Dir;
      readonly identity: { readonly dev: bigint; readonly ino: bigint };
      readonly verify: () => Promise<boolean>;
      readonly close: () => Promise<void>;
    }
  | undefined
> {
  let handle: fs.FileHandle | undefined;
  let opened: { readonly dev: bigint; readonly ino: bigint };
  try {
    if (useDirectoryHandle) {
      handle = await fs.open(
        directory,
        constants.O_RDONLY |
          (constants.O_DIRECTORY ?? 0) |
          (constants.O_NOFOLLOW ?? 0),
      );
      const info = await handle.stat({ bigint: true });
      if (!info.isDirectory()) throw new Error(DIRECTORY_CHANGED);
      opened = { dev: info.dev, ino: info.ino };
    } else {
      const info = await fs.lstat(directory, { bigint: true });
      if (!info.isDirectory()) throw new Error(DIRECTORY_CHANGED);
      opened = { dev: info.dev, ino: info.ino };
    }
  } catch (error) {
    await handle?.close();
    if (isMissing(error)) return undefined;
    await validate();
    throw error;
  }
  const verify = async (): Promise<boolean> => {
    try {
      const now = await fs.lstat(directory, { bigint: true });
      return (
        now.isDirectory() && now.dev === opened.dev && now.ino === opened.ino
      );
    } catch {
      return false;
    }
  };
  let entries: Dir;
  try {
    if (!(await validate())) throw new Error(DIRECTORY_CHANGED);
    if (!(await verify())) throw new Error(DIRECTORY_CHANGED);
    entries = await fs.opendir(directory);
  } catch (error) {
    await handle?.close();
    throw error;
  }
  if (!(await verify())) {
    await entries.close().catch((): undefined => undefined);
    await handle?.close();
    throw new Error(DIRECTORY_CHANGED);
  }
  return {
    entries,
    identity: opened,
    verify,
    close: async (): Promise<void> => {
      await entries.close().catch((): undefined => undefined);
      await handle?.close();
    },
  };
}

interface RecordFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function identityOf(info: BigIntStats): RecordFileIdentity {
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
  };
}

function sameIdentity(
  left: RecordFileIdentity,
  right: RecordFileIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

const DELEGATION_RECORD_REREAD: unique symbol = Symbol('reread');
const DELEGATION_STORAGE_TEXT_MAX_CHARACTERS = 16 * 1024 * 1024;
const DELEGATION_STORAGE_TRANSCRIPT_MAX_ITEMS = 65_536;

export type PrivateDelegationCommitOutcome =
  | { readonly outcome: 'written' }
  | { readonly outcome: 'not_written'; readonly error: unknown }
  | { readonly outcome: 'uncertain'; readonly error: unknown };

const label = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\0\r\n]+$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const capabilityId = z.custom<string>(isDelegationCapabilityId);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const thinking = z.enum(THINKING_LEVELS);
const terminal = z.enum([
  'completed',
  'failed',
  'cancelled',
  'deadline_exceeded',
]);
const settled = z.enum([
  'completed',
  'failed',
  'cancelled',
  'deadline_exceeded',
  'interrupted',
]);
const error = z.strictObject({
  code: z.enum([
    'invalid_request',
    'capability_unavailable',
    'route_unavailable',
    'auth_required',
    'interaction_required',
    'policy_blocked',
    'capacity_exceeded',
    'parent_unavailable',
    'launch_uncertain',
    'runtime_error',
    'terminated_by_parent',
  ]),
  message: z.string().max(4096),
  retryable: z.boolean(),
});
const channel = z.enum(['foreground', 'background']);
const stopReason = z.enum(DELEGATION_STOP_REASONS);
const stoppedBy = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({
    kind: z.literal('agent'),
    depth: z.number().int().min(0).max(9),
    delegationId: label.optional(),
    description: z.string().min(1).max(200).optional(),
  }),
]);
export const delegationMessageAuthorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({
    kind: z.literal('agent'),
    depth: z.number().int().min(0).max(9),
    delegationId: label.optional(),
    description: z.string().min(1).max(200).optional(),
  }),
]);
const delivery = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unclaimed') }),
  z.strictObject({ status: z.literal('queued'), channel }),
  z.strictObject({ status: z.literal('dispatching'), channel }),
  z.strictObject({ status: z.literal('uncertain'), channel }),
  z.strictObject({
    status: z.literal('acknowledged'),
    channel,
    receiptId: label,
  }),
  z.strictObject({
    status: z.literal('suppressed'),
    reason: z.enum([
      'parent_gone',
      'user_cancelled',
      'automatic_delivery_removed',
    ]),
  }),
]);
const relativePath = z.string().min(1).max(4095);
const legacyFileContent = z.string().max(65536).nullable();

function isJsonData(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === undefined) return true;
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value))
    return value.every((item) => isJsonData(item, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.getPrototypeOf(value) === Object.prototype
    ? Object.values(value).every((item) => isJsonData(item, depth + 1))
    : false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isStoredSnapshot(
  value: unknown,
): value is AgentDelegationSnapshot {
  if (!isRecord(value) || !isJsonData(value)) return false;
  const snapshot = value;
  if (
    typeof snapshot.delegationId !== 'string' ||
    typeof snapshot.status !== 'string' ||
    ![
      'pending',
      'running',
      'interrupted',
      'completed',
      'failed',
      'cancelled',
      'deadline_exceeded',
    ].includes(snapshot.status)
  )
    return false;
  try {
    return (
      Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') <=
      DELEGATION_STORAGE_RECORD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

const legacyFileChanges = z.array(
  z.looseObject({
    id: z.string(),
    path: z.string(),
    after: z.string().nullable(),
  }),
);
type LegacyFileChange = z.output<typeof legacyFileChanges>[number];

function migrateRetainedFileChanges(
  record: z.output<typeof storedRecord>,
): StoredDelegation {
  const { appliedChangeIds, ...rest } = record;
  const { fileChanges, ...state } = record.state;
  const applied = new Set(appliedChangeIds ?? []);
  const versions = new Map<string, string>();
  const receive = (changes: readonly LegacyFileChange[]): void => {
    for (const change of changes)
      if (applied.has(change.id))
        versions.set(change.path, delegationContentVersion(change.after));
  };
  const history = record.history?.map((transcript) => {
    const legacy = legacyFileChanges.safeParse(
      Reflect.get(transcript.snapshot, 'fileChanges'),
    );
    if (legacy.success) receive(legacy.data);
    const snapshot = { ...transcript.snapshot };
    Reflect.deleteProperty(snapshot, 'fileChanges');
    return { ...transcript, snapshot };
  });
  receive(fileChanges ?? []);
  return {
    ...rest,
    state,
    ...(history ? { history } : {}),
    ...(!record.appliedFiles && versions.size
      ? {
          appliedFiles: Array.from(versions, ([file, delegate]) => ({
            path: file,
            delegate,
          })),
        }
      : {}),
  };
}
const applyFailure = z.strictObject({
  reason: z.enum(DELEGATION_APPLY_FAILURE_REASONS),
  issues: z
    .array(
      z.strictObject({
        path: relativePath,
        reason: z.enum(DELEGATION_APPLY_ISSUE_REASONS),
        parentDiff: z
          .string()
          .max(DELEGATION_APPLY_FAILURE_LIMITS.diffBytes)
          .optional(),
        parentDiffTruncated: z.boolean().optional(),
      }),
    )
    .max(DELEGATION_APPLY_FAILURE_LIMITS.issues),
  omittedIssues: counter.optional(),
  guidance: z.string().max(DELEGATION_APPLY_FAILURE_LIMITS.guidanceCharacters),
});
export const delegationControlSchema = z.strictObject({
  operationId: z.uuid(),
  key: hash,
  requestHash: hash,
  occurredAt: counter.optional(),
  operation: z.enum([
    'follow_up',
    'resume',
    'steer',
    'interrupt',
    'apply',
    'discard',
  ]),
  message: z.string().max(32768).optional(),
  permissions: z
    .strictObject({ writePaths: z.array(z.string().min(1).max(4095)).max(64) })
    .optional(),
  status: z.enum(['accepted', 'completed', 'failed']),
  sender: delegationMessageAuthorSchema.optional(),
  firstOutcome: z.custom<AgentDelegationSnapshot>(isStoredSnapshot).optional(),
  firstError: error.optional(),
  steeringDelivery: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('accepted'),
        attemptId: label,
        providerTurnId: label.optional(),
      }),
      z.strictObject({
        kind: z.enum(['rejected', 'unknown']),
        attemptId: label,
        reason: z.string().max(4096),
        fallback: z.literal('ordinary').optional(),
      }),
    ])
    .optional(),
  error: z.string().max(512).optional(),
  applyFailure: applyFailure.optional(),
});
export const delegationHistorySchema = z
  .array(z.custom<AgentDelegationTranscript>(isAgentDelegationTranscript))
  .max(16);
export const delegationResultsSchema = z
  .array(
    z.strictObject({
      resultIndex: counter.positive(),
      runGeneration: counter.positive(),
      status: settled,
      settledAt: counter,
      finalText: z
        .string()
        .max(DELEGATION_STORAGE_TEXT_MAX_CHARACTERS)
        .optional(),
      partialText: z
        .string()
        .max(DELEGATION_STORAGE_TEXT_MAX_CHARACTERS)
        .optional(),
      outputTruncated: z.boolean(),
      error: error.optional(),
      usage: z
        .strictObject({
          inputTokens: counter.optional(),
          outputTokens: counter.optional(),
          cachedInputTokens: counter.optional(),
          cacheCreationInputTokens: counter.optional(),
          costUsd: z.number().nonnegative().finite().optional(),
        })
        .optional(),
      stopReason: stopReason.optional(),
    }),
  )
  .max(17)
  .refine(
    (results) =>
      results.every((result, index) => {
        const previous = results[index - 1];
        return (
          result.resultIndex === index + 1 &&
          (previous === undefined ||
            result.runGeneration > previous.runGeneration)
        );
      }),
    'Delegation results must have stable ordered indices',
  );
const stopRequest = z.strictObject({
  operationId: z.uuid(),
  key: hash.optional(),
  runGeneration: counter.positive().optional(),
  status: z.enum(['accepted', 'completed', 'failed']),
});
const userMessageReceipt = z.strictObject({
  operationId: z.uuid(),
  key: hash,
  requestHash: hash,
  delegationId: label,
  operation: z.enum(['follow_up', 'steer', 'interrupt']),
  error,
});
const capabilityGrant = z.strictObject({
  inherit: z.boolean(),
  explicit: z
    .array(capabilityId)
    .max(DELEGATION_CAPABILITY_GRANT_LIMITS.explicit),
  discovery: z.boolean(),
  loaded: z.array(capabilityId).max(DELEGATION_CAPABILITY_GRANT_LIMITS.loaded),
  skipped: z
    .array(
      z.strictObject({
        id: capabilityId,
        reason: z.enum(DELEGATION_CAPABILITY_SKIP_REASONS),
      }),
    )
    .max(DELEGATION_CAPABILITY_GRANT_LIMITS.skipped),
  overlayHash: hash,
  summary: z.custom<DelegationCapabilityGrant['summary']>(
    isDelegationCapabilitySummary,
  ),
});
const storedRecord = z
  .strictObject({
    version: z.union([z.literal(1), z.literal(2)]),
    transcriptRevision: counter.optional(),
    notificationOnly: z.boolean().optional(),
    deliveryId: z.uuid().optional(),
    resumeSessionId: label.optional(),
    history: delegationHistorySchema.optional(),
    results: delegationResultsSchema.optional(),
    control: delegationControlSchema.optional(),
    controls: z.array(delegationControlSchema).max(64).optional(),
    userMessageReceipts: z.array(userMessageReceipt).optional(),
    spawnIdentity: z.strictObject({ key: hash, hash }).optional(),
    workspaceDiscarded: z.boolean().optional(),
    authorityRevoked: z.boolean().optional(),
    interruptedGeneration: counter.optional(),
    stopRequested: stopRequest.optional(),
    stopRequests: z.array(stopRequest).max(64).optional(),
    appliedChangeIds: z.array(z.uuid()).optional(),
    appliedFiles: z
      .array(z.strictObject({ path: relativePath, delegate: hash }))
      .max(DELEGATION_APPLY_FILE_BOUND)
      .optional(),
    applyJournal: z
      .strictObject({
        operationId: z.uuid(),
        root: z.string().min(1).max(4096),
        store: z.string().min(1).max(4096).optional(),
        files: z
          .array(
            z.union([
              z.strictObject({
                path: relativePath,
                beforeBlob: hash.nullable(),
                afterBlob: hash.nullable(),
              }),
              z.strictObject({
                path: relativePath,
                before: legacyFileContent,
                after: legacyFileContent,
              }),
            ]),
          )
          .max(DELEGATION_APPLY_FILE_BOUND),
      })
      .optional(),
    applyLeases: z
      .array(
        z.strictObject({ path: relativePath, parent: hash, delegate: hash }),
      )
      .max(DELEGATION_APPLY_FILE_BOUND)
      .optional(),
    executionCwd: z.string().min(1).max(4096).optional(),
    inheritedCwd: z.string().min(1).max(4096).optional(),
    isolationBaseCwd: z.string().min(1).max(4096).optional(),
    isolationRevision: z.string().max(64).optional(),
    isolationReady: z.boolean().optional(),
    workspaceObservation: z
      .strictObject({
        consistency: z.literal('live_shared_worktree'),
        headRevision: z
          .string()
          .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
          .nullable(),
        dirty: z.boolean().nullable(),
        observedAt: counter,
      })
      .optional(),
    depth: z.number().int().min(1).max(10).optional(),
    parentDelegationId: label.optional(),
    parentRunGeneration: counter.positive().optional(),
    parentDescription: z.string().min(1).max(200).optional(),
    parent: z.strictObject({
      harnessId: label,
      projectId: label,
      worktreeId: label,
      chatId: label,
      sessionKey: label,
      turnId: label,
      userMessageId: label.optional(),
      toolCallId: label,
      runtimeGeneration: counter.positive(),
      depth: z.number().int().min(0).max(9),
      parentDelegationId: label.optional(),
      parentRunGeneration: counter.positive().optional(),
      parentDescription: z.string().min(1).max(200).optional(),
    }),
    task: z.unknown().transform((input, context) => {
      const parsed = parseAgentDelegationSpawnRequest(input);
      if (parsed.ok) return parsed.value;
      context.addIssue({
        code: 'custom',
        message: 'Invalid retained delegation task',
      });
      return z.NEVER;
    }),
    route: z
      .strictObject({
        selectedModelId: label,
        selectedModelLabel: label.optional(),
        runtimeModelLabel: label.optional(),
        runtimeModelId: label,
        harnessId: label,
        runtimeKind: label,
        runnerRegistrationId: label,
        runtimeVersion: label,
        adapterVersion: label,
        modelSource: label,
        providerType: label,
        assignmentRevision: label,
        routeId: label.optional(),
        billingAuthority: label,
        aiCreditsRouted: z.boolean(),
        requestedThinkingLevel: thinking.optional(),
        effectiveThinkingLevel: thinking.optional(),
        capabilities: z.array(label).max(64),
        supportedThinkingLevels: z.array(thinking).max(7),
        capabilitySnapshotHash: label,
        capabilityGeneration: counter.positive(),
        policyRevision: label,
        authAccountKey: label.optional(),
        agentOverlay: z
          .strictObject({
            agentDefinitionId: label,
            agentDefinitionRevision: label,
            agentDefinitionHash: hash,
            pluginProjectionHash: hash,
            systemPromptAppend: z.string().max(1_048_576).optional(),
            artifact: z.strictObject({
              artifactId: hash,
              formatVersion: z.union([z.literal(1), z.literal(2)]),
              manifestHash: hash,
            }),
          })
          .optional(),
        capabilityOverlay: z
          .strictObject({
            capabilityProjectionHash: hash,
            artifact: z.strictObject({
              artifactId: hash,
              formatVersion: z.literal(3),
              manifestHash: hash,
            }),
          })
          .optional(),
      })
      .optional(),
    capabilityGrant: capabilityGrant.optional(),
    admission: z
      .strictObject({
        runGeneration: counter.positive(),
        state: z.enum(['waiting', 'granted']),
        queuedAt: counter,
        grantedAt: counter.optional(),
      })
      .optional(),
    callKey: hash,
    requestHash: hash,
    createdAt: counter,
    deadlineAt: counter.optional(),
    state: z.strictObject({
      delegationId: z.uuid(),
      runGeneration: counter.positive(),
      sequence: counter,
      status: z.enum([
        'pending',
        'running',
        'interrupted',
        ...terminal.options,
      ]),
      nativeSessionId: label.optional(),
      startedAt: counter.optional(),
      finishedAt: counter.optional(),
      transcript: z
        .array(
          z.custom<AgentDelegationTranscriptItem>(
            isAgentDelegationTranscriptItem,
          ),
        )
        .max(DELEGATION_STORAGE_TRANSCRIPT_MAX_ITEMS)
        .optional(),
      partialText: z
        .string()
        .max(DELEGATION_STORAGE_TEXT_MAX_CHARACTERS)
        .optional(),
      finalText: z
        .string()
        .max(DELEGATION_STORAGE_TEXT_MAX_CHARACTERS)
        .optional(),
      error: error.optional(),
      outputTruncated: z.boolean(),
      approvalPending: z.boolean().optional(),
      fileChanges: legacyFileChanges.max(64).optional(),
      stopReason: stopReason.optional(),
      cancelledByUser: z.boolean().optional(),
      stoppedBy: stoppedBy.optional(),
      usage: z
        .strictObject({
          inputTokens: counter.optional(),
          outputTokens: counter.optional(),
          cachedInputTokens: counter.optional(),
          cacheCreationInputTokens: counter.optional(),
          costUsd: z.number().nonnegative().finite().optional(),
        })
        .optional(),
    }),
    launch: z.strictObject({
      version: z.literal(1),
      delegationId: z.uuid(),
      launchKey: hash,
      runGeneration: counter.positive(),
      phase: z.enum([
        'reserved',
        'starting',
        'identified',
        'interrupted',
        'settled',
      ]),
      nativeSessionId: label.optional(),
      terminalStatus: terminal.optional(),
    }),
    delivery,
  })
  .refine(
    (record) =>
      record.state.delegationId === record.launch.delegationId &&
      record.state.runGeneration === record.launch.runGeneration &&
      record.callKey === record.launch.launchKey &&
      (record.route === undefined ||
        record.task.modelId === record.route.selectedModelId) &&
      (record.deadlineAt === undefined ||
        record.deadlineAt > record.createdAt) &&
      (record.launch.phase === 'settled') ===
        (record.launch.terminalStatus !== undefined) &&
      (record.state.stopReason === undefined
        ? record.state.cancelledByUser === undefined
        : record.state.cancelledByUser ===
          (record.state.stopReason === 'user_cancelled')) &&
      (record.state.stopReason !== 'deadline_exceeded' ||
        record.state.status === 'deadline_exceeded') &&
      (record.state.stopReason === undefined ||
        record.state.stopReason === 'deadline_exceeded' ||
        record.state.status === 'cancelled') &&
      (record.state.stoppedBy === undefined ||
        record.state.stopReason === 'ancestor_stopped' ||
        record.state.stopReason ===
          (record.state.stoppedBy.kind === 'user'
            ? 'user_cancelled'
            : 'stopped_by_parent')),
    'Inconsistent delegation identity',
  );
const stored = storedRecord.transform(migrateRetainedFileChanges);

export interface StoredManagedDelegationMessageReceiptV1 {
  readonly operationId: string;
  readonly requestHash: string;
  readonly status: 'pending' | 'complete';
  readonly result?: StoredManagedDelegationMessageResult;
}

export type StoredManagedDelegationMessageReceipt =
  | StoredManagedDelegationMessageReceiptV1
  | ManagedMessageReceiptV2;

const managedMessageResult = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    snapshot: z.custom<AgentDelegationSnapshot>(isStoredSnapshot),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'parent_unavailable',
      'busy',
      'not_found',
      'discarded',
      'invalid_request',
      'failed',
    ]),
    error: z.string().max(4096),
  }),
]);
const managedMessageReceiptV1 = z.discriminatedUnion('status', [
  z.strictObject({
    operationId: z.uuid(),
    requestHash: hash,
    status: z.literal('pending'),
  }),
  z.strictObject({
    operationId: z.uuid(),
    requestHash: hash,
    status: z.literal('complete'),
    result: managedMessageResult,
  }),
]);

const managedMessageReceiptName = (operationId: string): string => {
  const digest = createHash('sha256').update(operationId).digest('hex');
  return `${digest}.json`;
};

export class PrivateDelegationRecordFile {
  constructor(
    readonly name: string,
    readonly bytes: Buffer,
  ) {
    if (!/^[A-Za-z0-9_-]{1,128}\.json$/.test(name))
      throw new Error('Invalid delegation record name');
  }
}

const storedDelegationRecord = (
  text: string,
  name: string,
): StoredDelegation | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, 'version') === 3
  ) {
    let record: StoredDelegation;
    try {
      record = decodeStoredDelegationV3(value);
    } catch (error) {
      if (error instanceof DelegationReadMetadataError) return undefined;
      throw error;
    }
    return name === `${record.state.delegationId}.json` ? record : undefined;
  }
  const parsed = stored.safeParse(value);
  if (!parsed.success) return undefined;
  const record = parsed.data;
  return name === `${record.state.delegationId}.json` ? record : undefined;
};

function storedDelegationRecordStrict(
  text: string,
  name: string,
): StoredDelegation {
  const record = storedDelegationRecord(text, name);
  if (record === undefined) throw new InvalidRetainedDelegationRecordError();
  return record;
}

function storedDelegationFile(
  record: StoredDelegation,
): PrivateDelegationRecordFile {
  if (record.version === 3)
    return new PrivateDelegationRecordFile(
      `${record.state.delegationId}.json`,
      Buffer.from(
        encodeStoredDelegationV3(
          decodeStoredDelegationV3(JSON.parse(JSON.stringify(record))),
        ),
        'utf8',
      ),
    );
  const serialized = JSON.stringify(record);
  if (typeof serialized !== 'string')
    throw new Error('Invalid delegation record');
  const normalized: unknown = JSON.parse(serialized);
  const checked = stored.parse(normalized);
  return new PrivateDelegationRecordFile(
    `${checked.state.delegationId}.json`,
    Buffer.from(JSON.stringify(checked), 'utf8'),
  );
}

export class FileDelegationStorage implements DelegationStorage {
  constructor(
    private readonly directory: string,
    private readonly options: {
      readonly create?: boolean;
      readonly guardReplace?: boolean;
      readonly expectedDirectory?: {
        readonly dev: bigint;
        readonly ino: bigint;
      };
    } = {},
  ) {
    if (!path.isAbsolute(directory))
      throw new Error('Delegation storage must be absolute');
  }

  private readonly readIdentities = new Map<string, RecordFileIdentity>();

  async loadReadOnly({ skipInvalid = false } = {}): Promise<{
    readonly records: readonly StoredDelegation[];
    readonly missing: boolean;
  }> {
    const records: StoredDelegation[] = [];
    const present = await this.forEachRecordReadOnly(async (name) => {
      const record = skipInvalid
        ? await this.read(name, storedDelegationRecord)
        : await this.readRetained(name);
      if (record) records.push(record);
    });
    records.sort((left, right) =>
      left.state.delegationId < right.state.delegationId
        ? -1
        : left.state.delegationId > right.state.delegationId
          ? 1
          : 0,
    );
    return { records, missing: !present };
  }

  async countVersionsReadOnly(): Promise<{
    readonly counts: DelegationRecordVersionCounts;
    readonly missing: boolean;
    readonly damaged: number;
  }> {
    let v1 = 0;
    let v2 = 0;
    let v3 = 0;
    let damaged = 0;
    const present = await this.forEachRecordReadOnly(
      async (name, sameDirectory) => {
        const outcome = await recordOutcome(
          async (): Promise<DelegationRecordVersion> =>
            (await this.readRecordPrefixVersion(name)) ??
            (await this.readRetained(name)).version,
          sameDirectory,
        );
        if (outcome.kind === 'absent') return;
        if (outcome.kind === 'damaged') {
          damaged += 1;
          return;
        }
        if (outcome.value === 1) v1 += 1;
        else if (outcome.value === 2) v2 += 1;
        else v3 += 1;
      },
    );
    return { counts: { v1, v2, v3 }, missing: !present, damaged };
  }

  async loadStreamRecordsReadOnly(): Promise<{
    readonly records: readonly StoredDelegation[];
    readonly missing: boolean;
    readonly damaged: number;
    readonly present: number;
  }> {
    const records: StoredDelegation[] = [];
    let damaged = 0;
    let presentRecords = 0;
    const present = await this.forEachRecordReadOnly(
      async (name, sameDirectory) => {
        const outcome = await recordOutcome(
          async (): Promise<StoredDelegation | undefined> => {
            const version = await this.readRecordPrefixVersion(name);
            if (version === 1 || version === 2) return undefined;
            return this.readRetained(name);
          },
          sameDirectory,
        );
        if (outcome.kind !== 'absent') presentRecords += 1;
        if (outcome.kind === 'damaged') damaged += 1;
        else if (outcome.kind === 'read' && outcome.value?.version === 3)
          records.push(outcome.value);
      },
    );
    return {
      records,
      missing: !present,
      damaged,
      present: presentRecords,
    };
  }

  private async forEachRecordReadOnly(
    visit: (
      name: string,
      sameDirectory: () => Promise<boolean>,
    ) => Promise<void>,
  ): Promise<boolean> {
    const scan = await openScanDirectory(this.directory, () =>
      this.validateDirectoryReadOnly(),
    );
    const expected = this.options.expectedDirectory;
    if (!scan) {
      if (expected) throw new Error(DIRECTORY_CHANGED);
      return false;
    }
    try {
      if (
        expected &&
        (scan.identity.dev !== expected.dev ||
          scan.identity.ino !== expected.ino)
      )
        throw new Error(DIRECTORY_CHANGED);
      let entries = 0;
      let records = 0;
      for await (const entry of scan.entries) {
        if (++entries > DELEGATION_STORAGE_ENTRY_LIMIT)
          throw new Error('Delegation storage exceeds its entry bound');
        if (!entry.name.endsWith('.json')) continue;
        if (!entry.isFile())
          throw new Error('Invalid delegation storage entry');
        await visit(entry.name, scan.verify);
        if (++records > DELEGATION_STORAGE_RECORD_LIMIT)
          throw new Error('Delegation storage exceeds its record bound');
      }
      if (!(await scan.verify())) throw new Error(DIRECTORY_CHANGED);
      return true;
    } finally {
      await scan.close();
    }
  }

  private async readRetained(name: string): Promise<StoredDelegation> {
    const record = await this.read(name, storedDelegationRecord);
    if (!record) throw new InvalidRetainedDelegationRecordError();
    return record;
  }

  private async readRecordPrefixVersion(
    name: string,
  ): Promise<DelegationRecordVersion | undefined> {
    if (!DELEGATION_RECORD_NAME.test(name)) return undefined;
    return this.read(
      name,
      (): undefined => undefined,
      async (
        handle,
        size,
      ): Promise<
        DelegationRecordVersion | undefined | typeof DELEGATION_RECORD_REREAD
      > => {
        if (size < DELEGATION_RECORD_PREFIX_BYTES) return undefined;
        const head = Buffer.alloc(DELEGATION_RECORD_PREFIX_BYTES);
        const tail = Buffer.alloc(1);
        const headRead = await handle.read(head, 0, head.length, 0);
        const tailRead = await handle.read(tail, 0, 1, size - 1);
        if (
          headRead.bytesRead !== head.length ||
          tailRead.bytesRead !== 1 ||
          tail[0] !== CLOSING_BRACE
        )
          return undefined;
        const version = DELEGATION_RECORD_PREFIX.exec(
          head.toString('latin1'),
        )?.[1];
        if (version === '1') return 1;
        if (version === '2') return 2;
        if (version === '3') return 3;
        return undefined;
      },
    );
  }

  validateDirectoryReadOnly(): Promise<boolean> {
    return this.prepareDirectory({ create: false });
  }

  async load(): Promise<readonly StoredDelegation[]> {
    await this.prepareDirectory();
    const records: StoredDelegation[] = [];
    const directory = await fs.opendir(this.directory);
    let entries = 0;
    for await (const entry of directory) {
      if (++entries > DELEGATION_STORAGE_ENTRY_LIMIT)
        throw new Error('Delegation storage exceeds its entry bound');
      if (!entry.name.endsWith('.json')) continue;
      if (!entry.isFile()) throw new Error('Invalid delegation storage entry');
      const record = await this.read(entry.name, storedDelegationRecord);
      if (!record) continue;
      records.push(record);
      if (records.length > DELEGATION_STORAGE_RECORD_LIMIT)
        throw new Error('Delegation storage exceeds its record bound');
    }
    return records.sort((left, right) =>
      left.state.delegationId < right.state.delegationId
        ? -1
        : left.state.delegationId > right.state.delegationId
          ? 1
          : 0,
    );
  }

  async loadOne(delegationId: string): Promise<StoredDelegation | undefined> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(delegationId))
      throw new Error('Invalid delegation record name');
    if (!(await this.prepareDirectory({ create: false }))) return undefined;
    let record: StoredDelegation | undefined;
    try {
      record = await this.read(
        `${delegationId}.json`,
        storedDelegationRecordStrict,
      );
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return undefined;
      throw error;
    }
    if (record === undefined) throw new InvalidRetainedDelegationRecordError();
    return record;
  }

  async read<T>(
    name: string,
    parse: (text: string, name: string) => T | undefined,
    partial?: (
      handle: fs.FileHandle,
      size: number,
    ) => Promise<T | undefined | typeof DELEGATION_RECORD_REREAD>,
  ): Promise<T | undefined> {
    let retryDeadline: number | undefined;
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 3) {
        const now = performance.now();
        retryDeadline ??= now + RECORD_RETRY_WINDOW_MS;
        if (now < retryDeadline)
          await sleep(Math.min(RECORD_RETRY_DELAY_MS, retryDeadline - now));
        if (performance.now() >= retryDeadline)
          throw new Error('Delegation record changed while reading');
      }
      let handle: fs.FileHandle;
      try {
        handle = await fs.open(
          path.join(this.directory, name),
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
      } catch (error) {
        if (isNoFollowRefusal(error)) throw new DelegationRecordNotFileError();
        throw error;
      }
      try {
        const stat = await handle.stat();
        if (stat.nlink === 0) continue;
        if (!stat.isFile()) throw new DelegationRecordNotFileError();
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size > DELEGATION_STORAGE_RECORD_MAX_BYTES ||
          (hostOperatingSystem() !== 'win32' && (stat.mode & 0o077) !== 0)
        )
          throw new Error('Invalid private delegation record');
        if (partial) {
          const before = await handle.stat({ bigint: true });
          let value = await partial(handle, stat.size);
          const after = await handle.stat({ bigint: true });
          if (
            before.size !== BigInt(stat.size) ||
            before.nlink !== 1n ||
            after.nlink !== 1n ||
            after.ino !== before.ino ||
            after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs ||
            after.ctimeNs !== before.ctimeNs
          )
            value = DELEGATION_RECORD_REREAD;
          if (value === DELEGATION_RECORD_REREAD) continue;
          return value;
        }
        const before = this.options.guardReplace
          ? await handle.stat({ bigint: true })
          : undefined;
        const bytes = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== stat.size)
          throw new Error('Delegation record changed while reading');
        if (before) {
          const after = await handle.stat({ bigint: true });
          if (
            before.size !== BigInt(stat.size) ||
            before.nlink !== 1n ||
            after.nlink !== 1n ||
            !sameIdentity(identityOf(before), identityOf(after))
          )
            continue;
          const value = parse(
            bytes.subarray(0, bytesRead).toString('utf8'),
            name,
          );
          if (value !== undefined)
            this.readIdentities.set(name, identityOf(after));
          return value;
        }
        return parse(bytes.subarray(0, bytesRead).toString('utf8'), name);
      } finally {
        await handle.close();
      }
    }
  }

  async commit(
    record: StoredDelegation | PrivateDelegationRecordFile,
    progress?: { replaced: boolean },
  ): Promise<void> {
    if (
      !(record instanceof PrivateDelegationRecordFile) &&
      isTerminalDelegationSummary(record)
    )
      throw new Error(
        'Terminal delegation summaries cannot be committed as records',
      );
    const { name, bytes } =
      record instanceof PrivateDelegationRecordFile
        ? record
        : storedDelegationFile(record);
    if (bytes.byteLength > DELEGATION_STORAGE_RECORD_MAX_BYTES)
      throw new Error('Delegation record exceeds its byte bound');
    const directoryReady = await this.prepareDirectory({
      create: this.options.create ?? true,
    });
    if (!directoryReady)
      throw new Error('Delegation storage directory is missing');
    const temporary = path.join(this.directory, `${randomUUID()}.pending`);
    try {
      const target = path.join(this.directory, name);
      const file = await fs.open(
        temporary,
        this.options.guardReplace ? 'wx+' : 'wx',
        0o600,
      );
      let held: fs.FileHandle | undefined;
      try {
        await file.writeFile(bytes);
        await file.sync();
        if (this.options.guardReplace) held = file;
      } finally {
        if (!held) await file.close();
      }
      if (held) {
        try {
          await this.guardedRename(
            held,
            temporary,
            target,
            name,
            bytes,
            progress,
          );
        } finally {
          await held.close();
        }
      } else {
        await renameWithRetry(temporary, target);
      }
      if (progress) progress.replaced = true;
      if (hostOperatingSystem() !== 'win32') {
        const directory = await fs.open(this.directory, 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  private async guardedRename(
    written: fs.FileHandle,
    temporary: string,
    target: string,
    name: string,
    bytes: Uint8Array,
    progress?: { replaced: boolean },
  ): Promise<void> {
    const expected = this.readIdentities.get(name);
    if (!expected)
      throw new Error('Delegation record was not read before this commit');
    const pre = await written.stat({ bigint: true });
    const readBack = Buffer.alloc(bytes.byteLength + 1);
    const { bytesRead } = await written.read(readBack, 0, readBack.length, 0);
    if (
      pre.nlink !== 1n ||
      pre.size !== BigInt(bytes.byteLength) ||
      bytesRead !== bytes.byteLength ||
      !readBack.subarray(0, bytesRead).equals(bytes)
    )
      throw new Error('Pending delegation record changed before its rename');
    await renameWithRetry(
      temporary,
      target,
      undefined,
      async (from: string, to: string): Promise<void> => {
        let pending: BigIntStats | undefined;
        try {
          pending = await fs.lstat(from, { bigint: true });
        } catch {
          pending = undefined;
        }
        const held = await written.stat({ bigint: true });
        if (
          !pending ||
          !pending.isFile() ||
          pending.nlink !== 1n ||
          pending.dev !== pre.dev ||
          pending.ino !== pre.ino ||
          held.nlink !== 1n ||
          held.size !== pre.size ||
          held.mtimeNs !== pre.mtimeNs ||
          held.ctimeNs !== pre.ctimeNs
        )
          throw new Error(
            'Pending delegation record changed before its rename',
          );
        let current: BigIntStats | undefined;
        try {
          current = await fs.lstat(to, { bigint: true });
        } catch {
          current = undefined;
        }
        if (
          !current ||
          !current.isFile() ||
          current.nlink !== 1n ||
          !sameIdentity(expected, identityOf(current))
        )
          throw new Error('Delegation record changed since it was read');
        await fs.rename(from, to);
        if (progress) progress.replaced = true;
      },
    );
    const post = await written.stat({ bigint: true });
    let installed: BigIntStats | undefined;
    try {
      installed = await fs.lstat(target, { bigint: true });
    } catch {
      installed = undefined;
    }
    if (
      installed?.isFile() === true &&
      installed.nlink === 1n &&
      installed.dev === post.dev &&
      installed.ino === post.ino &&
      post.nlink === 1n &&
      post.dev === pre.dev &&
      post.ino === pre.ino &&
      post.size === pre.size &&
      post.mtimeNs === pre.mtimeNs
    ) {
      this.readIdentities.set(name, identityOf(post));
      return;
    }
    this.readIdentities.delete(name);
    throw new Error('Delegation record changed during its commit');
  }

  async commitWithOutcome(
    record: StoredDelegation | PrivateDelegationRecordFile,
  ): Promise<PrivateDelegationCommitOutcome> {
    const progress = { replaced: false };
    try {
      await this.commit(record, progress);
      return { outcome: 'written' };
    } catch (error) {
      return progress.replaced
        ? { outcome: 'uncertain', error }
        : { outcome: 'not_written', error };
    }
  }

  async prepareDirectory({ create = true } = {}): Promise<boolean> {
    if (create)
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    let stat: Stats;
    try {
      stat = await fs.lstat(this.directory);
    } catch (error) {
      if (
        !create &&
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return false;
      throw error;
    }
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (hostOperatingSystem() !== 'win32' && (stat.mode & 0o077) !== 0)
    )
      throw new Error('Delegation storage directory is not private');
    await assertPrivateDirectoryAcl(this.directory);
    return true;
  }
}

export class FileManagedDelegationMessageStorage {
  private readonly files: FileDelegationStorage;

  constructor(directory: string) {
    this.files = new FileDelegationStorage(directory);
  }

  async load(
    operationId: string,
  ): Promise<StoredManagedDelegationMessageReceipt | undefined> {
    const parsedId = z.uuid().safeParse(operationId);
    if (!parsedId.success) return undefined;
    await this.files.prepareDirectory();
    return this.readReceipt(operationId);
  }

  async loadReadOnly(
    operationId: string,
  ): Promise<StoredManagedDelegationMessageReceipt | undefined> {
    const parsedId = z.uuid().safeParse(operationId);
    if (!parsedId.success) return undefined;
    if (!(await this.files.prepareDirectory({ create: false })))
      return undefined;
    return this.readReceipt(operationId);
  }

  private async readReceipt(
    operationId: string,
  ): Promise<StoredManagedDelegationMessageReceipt | undefined> {
    try {
      return await this.files.read(
        managedMessageReceiptName(operationId),
        (text, name) => {
          let value: unknown;
          try {
            value = JSON.parse(text);
          } catch {
            throw new Error('Invalid private delegation message receipt');
          }
          const receipt = isVersionedManagedMessageReceipt(value)
            ? decodeManagedMessageReceiptV2(value)
            : managedMessageReceiptV1.parse(value);
          if (
            name !== managedMessageReceiptName(receipt.operationId) ||
            receipt.operationId !== operationId
          )
            throw new Error('Invalid private delegation message receipt');
          return receipt;
        },
      );
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return undefined;
      throw error;
    }
  }

  async commit(receipt: StoredManagedDelegationMessageReceipt): Promise<void> {
    const encoded =
      'version' in receipt
        ? encodeManagedMessageReceiptV2(receipt)
        : JSON.stringify(managedMessageReceiptV1.parse(receipt));
    await this.files.commit(
      new PrivateDelegationRecordFile(
        managedMessageReceiptName(receipt.operationId),
        Buffer.from(encoded, 'utf8'),
      ),
    );
  }
}
