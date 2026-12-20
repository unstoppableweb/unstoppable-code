import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  CloudAccountSessionProbe,
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { cloudAccountCredentialDigest } from '@canopy/core-runtime/node/cloud-account/authority';
import type { DiagnosticsLog } from '@canopy/core-runtime/node/observability/diagnostics-log';
import type { DaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { worktreePublishedId } from '@canopy/core-runtime/node/w5/worktree-publication';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  MAX_TELEMETRY_ATTENTION_PER_REQUEST,
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  MAX_TELEMETRY_INGEST_BATCH_BYTES,
  MAX_TELEMETRY_LABEL_LENGTH,
  MAX_TELEMETRY_NAME_LENGTH,
  MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE,
  MAX_TELEMETRY_PLANS_PER_WORKTREE,
  MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE,
  MAX_TELEMETRY_SHARE_BODY_BYTES,
  MAX_TELEMETRY_SUMMARIES_PER_WORKTREE,
  RUN_SHARE_ID_SUFFIX,
  TELEMETRY_OWNER_SCOPE_CONFLICT_CODE,
  TELEMETRY_SCOPE_PROHIBITED_CODE,
  TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE,
  telemetryNamespacedClientLocalId,
  telemetryPrivateOwnerConflictClientLocalId,
  type PrStateValue,
  type TelemetryAttention,
  type TelemetryAttentionReason,
  type TelemetryAttentionState,
  type TelemetryIngestRequest,
  type TelemetryIngestResponse,
  type TelemetryPipelineRunPayload,
  type TelemetryPlanPayload,
  type TelemetryPullRequestPayload,
  type TelemetryShareScope,
  type TelemetryTurnPayload,
  type TelemetryWorkspaceType,
  type TelemetryWorktreeStatus,
  type TelemetryWorktreeSummarySnapshot,
} from '@canopy/protocol';
import type {
  CoreConfigTelemetrySummariesSharing,
  CoreConfigTelemetrySyncIngestEventParams,
  CoreConfigTelemetrySyncIngestSessionResult,
  CoreConfigTelemetrySyncShareEligibilityResult,
  CoreConfigTelemetrySyncStatus,
  CoreConfigTelemetrySyncStatusSnapshot,
} from '@canopy/protocol/canopy-core';
import { isOrgTeamsLapsed } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import { normalizeOrgEnforcedSettingsWithStatus } from '@canopy/protocol/canopy-server/org-enforced-parsing';
import { MAX_TELEMETRY_TURNS_PER_WORKTREE } from '@canopy/protocol';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import {
  botMemoryOriginForAuditEntry,
  botMemoryOriginForProject,
  redactBotMemoryLines,
  scrubBotMemoryText,
} from './bot-memory-redaction';
import {
  assertConfinedNoSymlinkPath,
  atomicWriteFile,
  checkWorktreePresenceInDataRoot,
  listTrackedPlansDetailedFromDataRoot,
  loadFinishedChatEntriesFromDataRoot,
  loadTranscriptBodyDetailedFromDataRoot,
  openConfinedRegularFile,
  readAuditRetentionDaysFromDataRoot,
  readWorkEntriesFromDataRoot,
  readWorkspaceIndexEntryFromDataRoot,
  readWorkspaceWorktreesFromDataRoot,
  resolveLocalMemoryPolicyFromDataRoot,
  resolveShareRunWorkOwnerFromDataRoot,
  resolveSpaceNotificationScopeFromDataRoot,
  resolveWorkOwnerOrganizationFromDataRoot,
  resolveWorkspaceOwnerBindingFromDataRoot,
  worktreeExistsInDataRoot,
  type PersonalOrgLinkResolver,
  type ResolvedWorkspaceOwnerBinding,
  type SpaceNotificationScope,
  type WorkOwnerOrganization,
  type WorkspaceOwnerBinding,
} from './data-root-readers';
import {
  buildTelemetryAttention,
  buildTelemetryAttentionDetail,
  capTelemetrySharingToConsentHistory,
  clampId,
  clampText,
  DEFAULT_SHARING,
  emptyTelemetryEnforcementByOrganization,
  enforcementForOrganization,
  getSentinelTelemetryWorkspace,
  isTelemetryTurnAuditEntry,
  isWorkflowAuditTranscriptLike,
  mapAuditEntryToTurnPayload,
  mapTrackedPlanToPlanPayload,
  mapVisibilityToShareScope,
  prepareTelemetryBody,
  PR_RECONCILIATION_WORKTREE_ID,
  prStateIsBehind,
  resolveEffectiveTelemetrySharing,
  resolveTelemetryDeliveryTarget,
  resolveTelemetryEnforcementByOrganizationFromAccount,
  sha256,
  spaceNotificationSourceRef,
  splitTelemetryIngestRequest,
  TELEMETRY_SHARING_SCOPES,
  type DataSharingOptInHistoryEntry,
  type StoredTelemetryEnforcementByOrganization,
  type TelemetryScopeKey,
  type TelemetrySharingPreferences,
  type TelemetrySharingVisibility,
} from './helpers';
import {
  DaemonTelemetrySyncPauseMonitor,
  oldestQueuedTelemetryItemAt,
  type TelemetrySyncHealthSnapshot,
} from './pause-monitor';

export const TELEMETRY_SYNC_DEBOUNCE_MS = 60_000;
export const TELEMETRY_SYNC_RETRY_DELAYS_MS: readonly number[] = [
  60_000, 120_000, 240_000, 480_000, 900_000,
];
export const MAX_TELEMETRY_CONSECUTIVE_SERVER_REJECTIONS = 10;

const QUEUE_LINE_VERSION = 2;
const SYNC_MAP_VERSION = 2;
const PRIVATE_OWNER_CONFLICT_ID_VARIANT = 'private-owner-conflict-v1' as const;
const MAX_PENDING_WORKTREES = 256;
const MAX_TOTAL_QUEUED_ITEMS = 5_000;
const MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_QUEUE_RECOVERY_BYTES = 64 * 1024 * 1024;
const MAX_SYNC_MAP_BYTES = 16 * 1024 * 1024;
const MAX_DELETED_WORKTREES = 1_000;
const MAX_USER_ACTIVITY_KEYS = 256;
const MAX_SHARE_STAGED_BYTES = 64 * 1024 * 1024;
/**
 * Most plans the shared-run viewer assembles for one run (the web's
 * `MAX_SHARED_RUN_PLANS`). A share with more would upload plans the viewer and
 * its download never show, so it reports `incomplete` instead.
 */
const MAX_SHARE_RUN_PLANS = 200;
/** Drain passes a deletion makes when policy refreshes interrupt it. */
const MAX_DELETION_DRAIN_ATTEMPTS = 3;
const WORST_CASE_REJECTION_COUNT = Math.max(
  MAX_TELEMETRY_CONSECUTIVE_SERVER_REJECTIONS,
  99,
);
const WORST_CASE_FIRST_REJECTION_AT = '9999-12-31T23:59:59.999Z';

interface WorktreeMeta {
  workspaceName: string;
  workspaceType: TelemetryWorkspaceType;
  branchName: string;
  status?: TelemetryWorktreeStatus;
  createdAt?: string;
}

interface PendingAttention {
  clientChatId: string;
  state: TelemetryAttentionState;
  reason: TelemetryAttentionReason;
  since: string;
  detail?: string;
}

interface PendingItem<T> {
  capturedAt?: string;
  memoryExcluded?: boolean;
  id: string;
  targetOrganizationId: string | null;
  value: T;
}

interface PersistedPendingItem<T> {
  capturedAt?: string;
  memoryExcluded?: boolean;
  id: string;
  targetOrganizationId?: string | null;
  selectedOrganizationId?: string | null;
  value: T;
}

interface PendingMetadata extends WorktreeMeta {
  dirty?: boolean;
}

interface PendingWorktree extends WorktreeMeta {
  projectId: string;
  worktreeId: string;
  publishedWorktreeId: string;
  turns: Map<string, PendingItem<TelemetryTurnPayload>>;
  plans: Map<string, PendingItem<TelemetryPlanPayload>>;
  pullRequests: Map<string, PendingItem<TelemetryPullRequestPayload>>;
  pipelineRuns: Map<string, PendingItem<TelemetryPipelineRunPayload>>;
  summaries: Map<string, PendingItem<string>>;
  summarySnapshots: Map<string, PendingItem<TelemetryWorktreeSummarySnapshot>>;
  attention: Map<string, PendingItem<PendingAttention>>;
  metadata: Map<string, PendingItem<PendingMetadata>>;
  consecutiveServerRejections?: number;
  firstRejectionAt?: string;
  uploadFailureQueued?: boolean;
  uploadFailureRoutes?: Set<string>;
}

interface PersistedPendingWorktree extends WorktreeMeta {
  publishedWorktreeId?: string;
  selectedOrganizationId?: string | null;
  items?: {
    turns: PersistedPendingItem<TelemetryTurnPayload>[];
    plans: PersistedPendingItem<TelemetryPlanPayload>[];
    pullRequests: PersistedPendingItem<TelemetryPullRequestPayload>[];
    pipelineRuns: PersistedPendingItem<TelemetryPipelineRunPayload>[];
    summaries: PersistedPendingItem<string>[];
    summarySnapshots: PersistedPendingItem<TelemetryWorktreeSummarySnapshot>[];
    metadata: PersistedPendingItem<PendingMetadata>[];
  };
  version: number;
  projectId: string;
  worktreeId: string;
  turns: TelemetryTurnPayload[];
  plans: TelemetryPlanPayload[];
  pullRequests: TelemetryPullRequestPayload[];
  pipelineRuns: TelemetryPipelineRunPayload[];
  summary?: string;
  summarySnapshots?: TelemetryWorktreeSummarySnapshot[];
  metaDirty?: boolean;
  consecutiveServerRejections?: number;
  firstRejectionAt?: string;
}

interface SyncMapRef {
  externalId: string;
  contentHash?: string;
}

interface SyncMapTarget {
  externalId: string;
  clientIdVariant?: typeof PRIVATE_OWNER_CONFLICT_ID_VARIANT;
  turns: Record<string, SyncMapRef>;
  plans: Record<string, SyncMapRef>;
  pullRequests: Record<
    string,
    {
      externalId: string;
      prUrl?: string;
      state?: PrStateValue;
      prUpdatedAt?: string;
      lastCheckedAt?: string;
    }
  >;
  pipelineRuns: Record<string, { externalId: string }>;
  summaries?: Record<string, { externalId: string }>;
  lastSummaryGeneratedAt?: string;
}

interface SyncMapWorktree {
  targets: Record<string, SyncMapTarget>;
  sharedContainerAnchors?: Record<string, string>;
}

interface SyncMapWorkspace {
  externalIds: Record<string, string>;
  worktrees: Record<string, SyncMapWorktree>;
}

interface TelemetrySyncMapFile {
  version: number;
  workspaces: Record<string, SyncMapWorkspace>;
  deletedWorktrees?: Record<string, string>;
  lastSyncedAt?: string;
  lastErrorAt?: string;
  lastError?: 'upload-failed';
}

interface ScopeContext {
  shareScope: TelemetryShareScope;
  teamId?: string;
  organizationId?: string;
  ownerOrganizationId?: string;
}

interface LapseConfirmationCache {
  confirmed: boolean;
}

type ScopeResolution =
  | {
      kind: 'targets';
      targets: ScopeContext[];
      filteredLapsed: boolean;
    }
  | { kind: 'unavailable' }
  | { kind: 'excluded' }
  | { kind: 'all-lapsed' };

interface FlushGroup {
  memoryExcluded: boolean;
  routeKey: string;
  shareScope: TelemetryShareScope;
  organizationId: string | null;
  carriesPresence: boolean;
  meta: WorktreeMeta;
  metaDirty: boolean;
  drop: () => void;
  turns: TelemetryTurnPayload[];
  plans: TelemetryPlanPayload[];
  pullRequests: TelemetryPullRequestPayload[];
  pipelineRuns: TelemetryPipelineRunPayload[];
  summary?: string;
  summaryCapturedAt?: string;
  summaries: TelemetryWorktreeSummarySnapshot[];
  attention?: TelemetryAttention[];
}

type TelemetryCollection =
  | 'metadata'
  | 'turns'
  | 'plans'
  | 'pullRequests'
  | 'pipelineRuns'
  | 'summaries'
  | 'summarySnapshots'
  | 'attention';

interface ItemRoute {
  routeKey: string;
  scope: TelemetryShareScope;
  organizationId: string | null;
  carriesPresence: boolean;
  includeBody: boolean;
  includeSummary: boolean;
}

class CloudUploadError extends Error {
  readonly status: number | undefined;
  readonly serverCode: string | undefined;
  readonly serverScope: string | undefined;

  constructor(
    message: string,
    options: {
      readonly status?: number;
      readonly serverCode?: string;
      readonly serverScope?: string;
    } = {},
  ) {
    super(message);
    this.name = 'CloudUploadError';
    this.status = options.status;
    this.serverCode = options.serverCode;
    this.serverScope = options.serverScope;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTelemetryEnforcementUnavailable(
  entry: Readonly<Record<string, unknown>>,
): boolean {
  if (entry['telemetryEnforcementUnavailable'] === true) return true;
  const rawEnforcedSettings = entry['enforcedSettings'];
  if (rawEnforcedSettings === undefined) return false;
  return (
    normalizeOrgEnforcedSettingsWithStatus(rawEnforcedSettings)
      .telemetryEnforcementUnavailable === true
  );
}

function parseIsoMs(value: string | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** One observed pull request state with the times that order it. */
interface PrObservation {
  readonly state?: PrStateValue | undefined;
  readonly prUpdatedAt?: string | undefined;
  readonly lastCheckedAt?: string | undefined;
}

/**
 * Orders two observations by time: negative when `a` is older, positive when
 * newer, 0 when neither `prUpdatedAt` nor `lastCheckedAt` orders them.
 */
function comparePrObservationTime(a: PrObservation, b: PrObservation): number {
  const aUpdated = parseIsoMs(a.prUpdatedAt);
  const bUpdated = parseIsoMs(b.prUpdatedAt);
  if (aUpdated !== null && bUpdated !== null && aUpdated !== bUpdated) {
    return aUpdated - bUpdated;
  }
  const aChecked = parseIsoMs(a.lastCheckedAt);
  const bChecked = parseIsoMs(b.lastCheckedAt);
  if (aChecked !== null && bChecked !== null && aChecked !== bChecked) {
    return aChecked - bChecked;
  }
  return 0;
}

/**
 * Whether `incoming` is older than `existing`. `merged` is the only terminal
 * state: a pull request can be reopened from `closed` or moved back to
 * `draft`, so every other transition is ordered by observation time. Without
 * comparable times, `rankFallback` orders by state rank so an unordered replay
 * cannot move a queued pull request backwards.
 */
function isPrObservationOlder(
  incoming: PrObservation,
  existing: PrObservation | undefined,
  rankFallback: boolean,
): boolean {
  if (existing === undefined || existing.state === undefined) return false;
  if (incoming.state !== 'merged' && existing.state === 'merged') return true;
  const order = comparePrObservationTime(incoming, existing);
  if (order !== 0) return order < 0;
  return (
    rankFallback &&
    incoming.state !== undefined &&
    prStateIsBehind(incoming.state, existing.state)
  );
}

/** Whether an observation carries a time that can order it. */
function hasPrObservationTime(observation: PrObservation): boolean {
  return (
    parseIsoMs(observation.prUpdatedAt) !== null ||
    parseIsoMs(observation.lastCheckedAt) !== null
  );
}

/**
 * The fresher of two recorded observations. `merged` is terminal. Otherwise
 * freshness decides, never state rank: a row with no times was recorded before
 * times were kept (live observations carry `lastCheckedAt`, and core-daemon
 * stamps reconcile observations on receipt), so any timed observation is
 * newer than it. Two timed or two untimed rows fall back to
 * {@link isPrObservationOlder}.
 */
function prUrlsCompatible(
  candidateUrl: string | undefined,
  recordedUrl: string | undefined,
): boolean {
  const a = candidateUrl?.trim();
  const b = recordedUrl?.trim();
  if (!a || !b) return true;
  return a === b;
}

function newerPrObservation(
  current: PrObservation | undefined,
  next: PrObservation,
): PrObservation {
  if (current === undefined || current.state === undefined) {
    return next.state === undefined && current !== undefined ? current : next;
  }
  if (next.state === undefined) return current;
  if (current.state === 'merged') return current;
  if (next.state === 'merged') return next;
  const currentTimed = hasPrObservationTime(current);
  if (currentTimed !== hasPrObservationTime(next)) {
    return currentTimed ? current : next;
  }
  return isPrObservationOlder(next, current, true) ? current : next;
}

function isIsoOlder(
  candidate: string | undefined,
  existing: string | undefined,
): boolean {
  const candidateMs = parseIsoMs(candidate);
  const existingMs = parseIsoMs(existing);
  return (
    candidateMs !== null && existingMs !== null && candidateMs < existingMs
  );
}

function newerIsoTimestamp(
  current: string | undefined,
  next: string | undefined,
): string | undefined {
  const currentMs = parseIsoMs(current);
  const nextMs = parseIsoMs(next);
  if (currentMs === null) return nextMs !== null ? next : current;
  if (nextMs === null) return current;
  return nextMs >= currentMs ? next : current;
}

/**
 * Whether a recorded observation should be replaced by `incoming`: a state
 * change that is not older than what was recorded.
 */
function prObservationAdvances(
  incoming: PrObservation,
  recorded: PrObservation | undefined,
): boolean {
  if (recorded === undefined || recorded.state === undefined) return true;
  if (incoming.state === recorded.state) return false;
  if (recorded.state === 'merged') return false;
  // `merged` is terminal: GitHub reporting it is never stale, whatever time
  // a recorded pre-merge observation carries.
  if (incoming.state === 'merged') return true;
  const order = comparePrObservationTime(incoming, recorded);
  if (order !== 0) return order > 0;
  // An untimed observation cannot displace a timed observation with a
  // different non-merged state.
  if (hasPrObservationTime(recorded) && !hasPrObservationTime(incoming)) {
    return false;
  }
  // Without comparable times (a row recorded before times were kept), a
  // reconcile observation is GitHub's current state: accept a forward move
  // by rank, and a reopen of a closed pull request.
  return (
    (incoming.state !== undefined &&
      prStateIsBehind(recorded.state, incoming.state)) ||
    (recorded.state === 'closed' &&
      (incoming.state === 'open' || incoming.state === 'draft'))
  );
}

function isPullRequestObservationStale(
  incoming: TelemetryPullRequestPayload,
  existingQueued: TelemetryPullRequestPayload | undefined,
  synced: PrObservation | undefined,
): boolean {
  // Acknowledged observations keep their times in the sync map, so a stale
  // retry is still rejected after the queue drains. A synced row without
  // times (written before they were recorded) only blocks after `merged`.
  if (isPrObservationOlder(incoming, synced, false)) return true;
  return isPrObservationOlder(incoming, existingQueued, true);
}

function isVisibility(value: unknown): value is TelemetrySharingVisibility {
  return (
    value === 'off' ||
    value === 'private' ||
    value === 'team' ||
    value === 'organization'
  );
}

function parseSharingPreferences(value: unknown): TelemetrySharingPreferences {
  if (!isPlainRecord(value)) return DEFAULT_SHARING;
  return {
    transcripts: isVisibility(value['transcripts'])
      ? value['transcripts']
      : 'off',
    plans: isVisibility(value['plans']) ? value['plans'] : 'off',
    metadata: isVisibility(value['metadata']) ? value['metadata'] : 'off',
    summaries: isVisibility(value['summaries']) ? value['summaries'] : 'off',
  };
}

function parseOptInHistory(value: unknown): DataSharingOptInHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: DataSharingOptInHistoryEntry[] = [];
  for (const row of value) {
    if (!isPlainRecord(row) || typeof row['enabledAt'] !== 'string') continue;
    entries.push({
      enabledAt: row['enabledAt'],
      sharing: parseSharingPreferences(row['sharing']),
    });
  }
  return entries;
}

function deliveryRouteKey(target: {
  scope: TelemetryShareScope;
  organizationId: string | null;
}): string {
  return target.scope === 'private'
    ? 'private'
    : JSON.stringify([target.scope, target.organizationId]);
}

function worktreeKey(projectId: string, worktreeId: string): string {
  return `${projectId}::${worktreeId}`;
}

function pendingWorktreeKey(
  entry: Pick<PendingWorktree, 'projectId' | 'worktreeId'>,
): string {
  return worktreeKey(entry.projectId, entry.worktreeId);
}

const OWNER_ROUTED = null;

function pendingItemKey(id: string, organizationId: string | null): string {
  return JSON.stringify([id, organizationId]);
}

function queueItem<T>(
  items: Map<string, PendingItem<T>>,
  id: string,
  value: T,
  organizationId: string | null,
  memoryExcluded?: boolean,
  capturedAt?: string,
  now: () => number = Date.now,
  replaceCapturedAt = false,
): void {
  const key = pendingItemKey(id, organizationId);
  const previousCapturedAt = items.get(key)?.capturedAt;
  const previouslyExcluded = items.get(key)?.memoryExcluded === true;
  const effectiveCapturedAt = replaceCapturedAt
    ? (newerIsoTimestamp(previousCapturedAt, capturedAt) ??
      capturedAt ??
      previousCapturedAt ??
      new Date(now()).toISOString())
    : (previousCapturedAt ?? capturedAt ?? new Date(now()).toISOString());
  items.delete(key);
  items.set(key, {
    id,
    targetOrganizationId: organizationId,
    capturedAt: effectiveCapturedAt,
    value,
    memoryExcluded: memoryExcluded === true || previouslyExcluded,
  });
}

function dropItems<T>(
  items: Map<string, PendingItem<T>>,
  sent: readonly PendingItem<unknown>[],
): void {
  for (const item of sent) {
    const key = pendingItemKey(item.id, item.targetOrganizationId);
    const current: unknown = items.get(key);
    if (current === item) items.delete(key);
  }
}

async function attemptStep(
  failures: unknown[],
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    failures.push(error);
  }
}

function throwStepFailures(failures: readonly unknown[]): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const details = failures
      .map((f) => (f instanceof Error ? f.message : String(f)))
      .join('; ');
    throw new Error(`Telemetry sync could not save: ${details}`);
  }
}

function pullRequestKey(repoId: string, prNumber: number): string {
  return `${repoId}#${prNumber}`;
}

function scopeTargetKey(context: ScopeContext): string {
  switch (context.shareScope) {
    case 'private':
      return 'private';
    case 'team':
      return `team:${context.teamId ?? ''}`;
    case 'organization':
      return `org:${context.organizationId ?? ''}`;
  }
}

function scopedClampedId(
  baseId: string,
  context: ScopeContext,
  clientIdVariant?: typeof PRIVATE_OWNER_CONFLICT_ID_VARIANT,
): string {
  if (context.shareScope === 'private') {
    if (clientIdVariant === PRIVATE_OWNER_CONFLICT_ID_VARIANT) {
      return telemetryPrivateOwnerConflictClientLocalId(baseId);
    }
    return clampId(baseId, MAX_TELEMETRY_CLIENT_ID_LENGTH);
  }
  return telemetryNamespacedClientLocalId(
    baseId,
    sha256(scopeTargetKey(context)),
  );
}

function runShareClientLocalId(baseId: string): string {
  return clampId(
    `${baseId}-${RUN_SHARE_ID_SUFFIX}`,
    MAX_TELEMETRY_CLIENT_ID_LENGTH,
  );
}

function stripTurnBody(turn: TelemetryTurnPayload): TelemetryTurnPayload {
  if (turn.body === undefined && turn.contentHash === undefined) {
    return turn;
  }
  const rest: TelemetryTurnPayload = { ...turn };
  delete rest.body;
  delete rest.contentHash;
  return rest;
}

function projectTurnForRoute(
  turn: TelemetryTurnPayload,
  includeBody: boolean,
  includeSummary: boolean,
): TelemetryTurnPayload {
  let projected = includeBody ? turn : stripTurnBody(turn);
  if (!includeSummary && projected.summary !== undefined) {
    projected = { ...projected };
    delete projected.summary;
  }
  return projected;
}

function sanitizeWorktreeMeta(meta: WorktreeMeta): WorktreeMeta {
  return {
    ...meta,
    workspaceName: clampText(
      redactSecrets(meta.workspaceName),
      MAX_TELEMETRY_NAME_LENGTH,
    ),
    branchName: clampText(
      redactSecrets(meta.branchName),
      MAX_TELEMETRY_LABEL_LENGTH,
    ),
  };
}

function sanitizeTurnPayload(
  turn: TelemetryTurnPayload,
  projectId?: string,
): TelemetryTurnPayload {
  const scrubBot =
    botMemoryOriginForAuditEntry({
      eventType: turn.eventType,
      projectId,
    }) !== 'other';
  let body = turn.body;
  if (body !== undefined && scrubBot) {
    body = redactBotMemoryLines(body.split('\n')).join('\n');
  }
  const labelText = scrubBot ? scrubBotMemoryText(turn.label) : turn.label;
  const summaryText =
    turn.summary !== undefined
      ? scrubBot
        ? scrubBotMemoryText(turn.summary)
        : turn.summary
      : undefined;
  const sanitized: TelemetryTurnPayload = {
    ...turn,
    label: clampText(redactSecrets(labelText), MAX_TELEMETRY_LABEL_LENGTH),
    ...(summaryText !== undefined
      ? { summary: redactSecrets(summaryText) }
      : {}),
    ...(body !== undefined ? { body: prepareTelemetryBody(body) } : {}),
  };
  if (sanitized.body !== undefined) {
    sanitized.contentHash = sha256(sanitized.body);
  }
  return sanitized;
}

function sanitizePlanPayload(
  plan: TelemetryPlanPayload,
  projectId?: string,
): TelemetryPlanPayload {
  const scrubBot = botMemoryOriginForProject(projectId) !== 'other';
  const scrub = (text: string): string =>
    scrubBot ? scrubBotMemoryText(text) : text;
  const sanitized: TelemetryPlanPayload = {
    ...plan,
    title: clampText(
      redactSecrets(scrub(plan.title)),
      MAX_TELEMETRY_LABEL_LENGTH,
    ),
    ...(plan.summary !== undefined
      ? { summary: redactSecrets(scrub(plan.summary)) }
      : {}),
    ...(plan.body !== undefined
      ? { body: prepareTelemetryBody(scrub(plan.body)) }
      : {}),
  };
  if (sanitized.body !== undefined) {
    sanitized.contentHash = sha256(sanitized.body);
  }
  return sanitized;
}

function sanitizeSummaryText(summary: string, projectId?: string): string {
  const scrubbed =
    botMemoryOriginForProject(projectId) !== 'other'
      ? scrubBotMemoryText(summary)
      : summary;
  return redactSecrets(scrubbed);
}

function sanitizePullRequestPayload(
  pr: TelemetryPullRequestPayload,
): TelemetryPullRequestPayload {
  return {
    ...pr,
    repoName: clampText(redactSecrets(pr.repoName), MAX_TELEMETRY_NAME_LENGTH),
    prUrl: pr.prUrl.trim(),
    title: clampText(redactSecrets(pr.title), MAX_TELEMETRY_LABEL_LENGTH),
  };
}

function sanitizePipelineRunPayload(
  run: TelemetryPipelineRunPayload,
): TelemetryPipelineRunPayload {
  return {
    ...run,
    pipelineName: clampText(
      redactSecrets(run.pipelineName),
      MAX_TELEMETRY_NAME_LENGTH,
    ),
  };
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return (
    value === undefined || (typeof value === 'number' && Number.isFinite(value))
  );
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isValidStoredTurn(value: unknown): value is TelemetryTurnPayload {
  return (
    isPlainRecord(value) &&
    typeof value['clientTurnId'] === 'string' &&
    value['clientTurnId'].length > 0 &&
    typeof value['eventType'] === 'string' &&
    typeof value['status'] === 'string' &&
    typeof value['provider'] === 'string' &&
    typeof value['label'] === 'string' &&
    typeof value['startedAt'] === 'string' &&
    isOptionalString(value['completedAt']) &&
    isOptionalString(value['model']) &&
    isOptionalString(value['chatMode']) &&
    isOptionalString(value['clientChatId']) &&
    isOptionalString(value['clientUserMessageId']) &&
    isOptionalString(value['clientRepoId']) &&
    isOptionalString(value['clientPipelineId']) &&
    isOptionalString(value['clientPipelineExecutionId']) &&
    isOptionalString(value['turnSource']) &&
    isOptionalString(value['summary']) &&
    isOptionalString(value['body']) &&
    isOptionalString(value['contentHash']) &&
    isOptionalString(value['providerAccountKey']) &&
    isOptionalString(value['providerAccountEmail']) &&
    isOptionalString(value['providerPlanType']) &&
    isOptionalFiniteNumber(value['durationMs']) &&
    isOptionalFiniteNumber(value['totalCostUsd']) &&
    isOptionalFiniteNumber(value['messageCount']) &&
    isOptionalFiniteNumber(value['assistantMessageCount']) &&
    isOptionalFiniteNumber(value['toolUseCount']) &&
    isOptionalFiniteNumber(value['subAgentCount']) &&
    isOptionalBoolean(value['aiCreditsRouted']) &&
    isOptionalBoolean(value['awaitingWake'])
  );
}

function isValidStoredPlan(value: unknown): value is TelemetryPlanPayload {
  return (
    isPlainRecord(value) &&
    typeof value['clientPlanId'] === 'string' &&
    value['clientPlanId'].length > 0 &&
    typeof value['title'] === 'string' &&
    typeof value['reviewStatus'] === 'string' &&
    isOptionalFiniteNumber(value['planVersion']) &&
    isOptionalFiniteNumber(value['planTextBytes']) &&
    isOptionalFiniteNumber(value['planLineCount']) &&
    isOptionalString(value['clientChatId']) &&
    isOptionalString(value['summary']) &&
    isOptionalString(value['body']) &&
    isOptionalString(value['contentHash']) &&
    isOptionalString(value['implementationStartedAt'])
  );
}

function isValidStoredPullRequest(
  value: unknown,
): value is TelemetryPullRequestPayload {
  return (
    isPlainRecord(value) &&
    typeof value['repoId'] === 'string' &&
    value['repoId'].length > 0 &&
    typeof value['repoName'] === 'string' &&
    typeof value['prNumber'] === 'number' &&
    Number.isFinite(value['prNumber']) &&
    typeof value['prUrl'] === 'string' &&
    typeof value['title'] === 'string' &&
    typeof value['state'] === 'string' &&
    typeof value['checkStatus'] === 'string' &&
    typeof value['reviewStatus'] === 'string' &&
    typeof value['hasConflicts'] === 'boolean' &&
    typeof value['commentCount'] === 'number' &&
    Number.isFinite(value['commentCount']) &&
    isOptionalString(value['prUpdatedAt']) &&
    isOptionalString(value['lastCheckedAt']) &&
    isOptionalString(value['openedAt']) &&
    isOptionalString(value['mergedAt']) &&
    isOptionalFiniteNumber(value['additions']) &&
    isOptionalFiniteNumber(value['deletions']) &&
    isOptionalFiniteNumber(value['changedFiles'])
  );
}

function isValidStoredPipelineRun(
  value: unknown,
): value is TelemetryPipelineRunPayload {
  return (
    isPlainRecord(value) &&
    typeof value['clientPipelineRunId'] === 'string' &&
    value['clientPipelineRunId'].length > 0 &&
    typeof value['pipelineId'] === 'string' &&
    typeof value['pipelineName'] === 'string' &&
    typeof value['status'] === 'string' &&
    typeof value['startedAt'] === 'string' &&
    isOptionalString(value['completedAt']) &&
    isOptionalFiniteNumber(value['runDurationMs']) &&
    isOptionalFiniteNumber(value['jobCount']) &&
    isOptionalFiniteNumber(value['stepCount']) &&
    isOptionalFiniteNumber(value['agentStepCount']) &&
    isOptionalFiniteNumber(value['retryCount'])
  );
}

function isValidStoredSummarySnapshot(
  value: unknown,
): value is TelemetryWorktreeSummarySnapshot {
  return (
    isPlainRecord(value) &&
    typeof value['clientSnapshotId'] === 'string' &&
    value['clientSnapshotId'].length > 0 &&
    typeof value['generatedAt'] === 'string' &&
    typeof value['summary'] === 'string'
  );
}

function isValidStoredMetadata(value: unknown): value is PendingMetadata {
  return (
    isPlainRecord(value) &&
    typeof value['workspaceName'] === 'string' &&
    typeof value['branchName'] === 'string' &&
    (value['workspaceType'] === 'single-repo' ||
      value['workspaceType'] === 'multi-repo' ||
      value['workspaceType'] === 'cowork') &&
    (value['status'] === undefined ||
      value['status'] === 'active' ||
      value['status'] === 'done') &&
    isOptionalString(value['createdAt']) &&
    isOptionalBoolean(value['dirty'])
  );
}

function sanitizeSyncMapFile(
  raw: unknown,
): { readonly map: TelemetrySyncMapFile; readonly changed: boolean } | null {
  if (!isPlainRecord(raw) || raw['version'] !== SYNC_MAP_VERSION) return null;
  const rawWorkspaces = raw['workspaces'];
  if (!isPlainRecord(rawWorkspaces)) return null;
  let changed = false;
  const workspaces: Record<string, SyncMapWorkspace> = {};
  for (const [projectId, wsVal] of Object.entries(rawWorkspaces)) {
    if (!isPlainRecord(wsVal) || !isPlainRecord(wsVal['worktrees'])) {
      changed = true;
      continue;
    }
    const externalIds: Record<string, string> = {};
    if (isPlainRecord(wsVal['externalIds'])) {
      for (const [k, v] of Object.entries(wsVal['externalIds'])) {
        if (typeof v === 'string') externalIds[k] = v;
        else changed = true;
      }
    } else if (wsVal['externalIds'] !== undefined) {
      changed = true;
    }
    const worktrees: Record<string, SyncMapWorktree> = {};
    for (const [wtId, wtVal] of Object.entries(wsVal['worktrees'])) {
      if (!isPlainRecord(wtVal) || !isPlainRecord(wtVal['targets'])) {
        changed = true;
        continue;
      }
      const targets: Record<string, SyncMapTarget> = {};
      for (const [targetKey, tVal] of Object.entries(wtVal['targets'])) {
        if (!isPlainRecord(tVal) || typeof tVal['externalId'] !== 'string') {
          changed = true;
          continue;
        }
        const turns: Record<string, SyncMapRef> = {};
        if (isPlainRecord(tVal['turns'])) {
          for (const [k, ref] of Object.entries(tVal['turns'])) {
            if (isPlainRecord(ref) && typeof ref['externalId'] === 'string') {
              if (
                ref['contentHash'] !== undefined &&
                typeof ref['contentHash'] !== 'string'
              ) {
                changed = true;
              }
              turns[k] = {
                externalId: ref['externalId'],
                ...(typeof ref['contentHash'] === 'string'
                  ? { contentHash: ref['contentHash'] }
                  : {}),
              };
            } else {
              changed = true;
            }
          }
        } else if (tVal['turns'] !== undefined) {
          changed = true;
        }
        const plans: Record<string, SyncMapRef> = {};
        if (isPlainRecord(tVal['plans'])) {
          for (const [k, ref] of Object.entries(tVal['plans'])) {
            if (isPlainRecord(ref) && typeof ref['externalId'] === 'string') {
              if (
                ref['contentHash'] !== undefined &&
                typeof ref['contentHash'] !== 'string'
              ) {
                changed = true;
              }
              plans[k] = {
                externalId: ref['externalId'],
                ...(typeof ref['contentHash'] === 'string'
                  ? { contentHash: ref['contentHash'] }
                  : {}),
              };
            } else {
              changed = true;
            }
          }
        } else if (tVal['plans'] !== undefined) {
          changed = true;
        }
        const pullRequests: SyncMapTarget['pullRequests'] = {};
        if (isPlainRecord(tVal['pullRequests'])) {
          for (const [k, ref] of Object.entries(tVal['pullRequests'])) {
            if (isPlainRecord(ref) && typeof ref['externalId'] === 'string') {
              const stateVal = ref['state'];
              if (
                (ref['prUrl'] !== undefined &&
                  typeof ref['prUrl'] !== 'string') ||
                (stateVal !== undefined &&
                  stateVal !== 'open' &&
                  stateVal !== 'draft' &&
                  stateVal !== 'merged' &&
                  stateVal !== 'closed')
              ) {
                changed = true;
              }
              pullRequests[k] = {
                externalId: ref['externalId'],
                ...(typeof ref['prUrl'] === 'string'
                  ? { prUrl: ref['prUrl'] }
                  : {}),
                ...(stateVal === 'open' ||
                stateVal === 'draft' ||
                stateVal === 'merged' ||
                stateVal === 'closed'
                  ? { state: stateVal }
                  : {}),
                ...(typeof ref['prUpdatedAt'] === 'string'
                  ? { prUpdatedAt: ref['prUpdatedAt'] }
                  : {}),
                ...(typeof ref['lastCheckedAt'] === 'string'
                  ? { lastCheckedAt: ref['lastCheckedAt'] }
                  : {}),
              };
            } else {
              changed = true;
            }
          }
        } else if (tVal['pullRequests'] !== undefined) {
          changed = true;
        }
        const pipelineRuns: Record<string, { externalId: string }> = {};
        if (isPlainRecord(tVal['pipelineRuns'])) {
          for (const [k, ref] of Object.entries(tVal['pipelineRuns'])) {
            if (isPlainRecord(ref) && typeof ref['externalId'] === 'string') {
              pipelineRuns[k] = { externalId: ref['externalId'] };
            } else {
              changed = true;
            }
          }
        } else if (tVal['pipelineRuns'] !== undefined) {
          changed = true;
        }
        const summaries: Record<string, { externalId: string }> = {};
        if (isPlainRecord(tVal['summaries'])) {
          for (const [k, ref] of Object.entries(tVal['summaries'])) {
            if (isPlainRecord(ref) && typeof ref['externalId'] === 'string') {
              summaries[k] = { externalId: ref['externalId'] };
            } else {
              changed = true;
            }
          }
        } else if (tVal['summaries'] !== undefined) {
          changed = true;
        }
        if (
          tVal['clientIdVariant'] !== undefined &&
          tVal['clientIdVariant'] !== PRIVATE_OWNER_CONFLICT_ID_VARIANT
        ) {
          changed = true;
        }
        if (
          tVal['lastSummaryGeneratedAt'] !== undefined &&
          typeof tVal['lastSummaryGeneratedAt'] !== 'string'
        ) {
          changed = true;
        }
        targets[targetKey] = {
          externalId: tVal['externalId'],
          ...(tVal['clientIdVariant'] === PRIVATE_OWNER_CONFLICT_ID_VARIANT
            ? { clientIdVariant: PRIVATE_OWNER_CONFLICT_ID_VARIANT }
            : {}),
          turns,
          plans,
          pullRequests,
          pipelineRuns,
          ...(Object.keys(summaries).length > 0 ? { summaries } : {}),
          ...(typeof tVal['lastSummaryGeneratedAt'] === 'string'
            ? { lastSummaryGeneratedAt: tVal['lastSummaryGeneratedAt'] }
            : {}),
        };
      }
      const anchors: Record<string, string> = {};
      if (isPlainRecord(wtVal['sharedContainerAnchors'])) {
        for (const [k, v] of Object.entries(wtVal['sharedContainerAnchors'])) {
          if (typeof v === 'string') anchors[k] = v;
          else changed = true;
        }
      } else if (wtVal['sharedContainerAnchors'] !== undefined) {
        changed = true;
      }
      worktrees[wtId] = {
        targets,
        ...(Object.keys(anchors).length > 0
          ? { sharedContainerAnchors: anchors }
          : {}),
      };
    }
    workspaces[projectId] = { externalIds, worktrees };
  }
  const deletedWorktrees: Record<string, string> = {};
  if (isPlainRecord(raw['deletedWorktrees'])) {
    for (const [k, v] of Object.entries(raw['deletedWorktrees'])) {
      if (typeof v === 'string') deletedWorktrees[k] = v;
      else changed = true;
    }
  } else if (raw['deletedWorktrees'] !== undefined) {
    changed = true;
  }
  if (
    (raw['lastSyncedAt'] !== undefined &&
      typeof raw['lastSyncedAt'] !== 'string') ||
    (raw['lastErrorAt'] !== undefined &&
      typeof raw['lastErrorAt'] !== 'string') ||
    (raw['lastError'] !== undefined && raw['lastError'] !== 'upload-failed')
  ) {
    changed = true;
  }
  const map: TelemetrySyncMapFile = {
    version: SYNC_MAP_VERSION,
    workspaces,
    ...(Object.keys(deletedWorktrees).length > 0 ? { deletedWorktrees } : {}),
    ...(typeof raw['lastSyncedAt'] === 'string'
      ? { lastSyncedAt: raw['lastSyncedAt'] }
      : {}),
    ...(typeof raw['lastErrorAt'] === 'string'
      ? { lastErrorAt: raw['lastErrorAt'] }
      : {}),
    ...(raw['lastError'] === 'upload-failed'
      ? { lastError: 'upload-failed' }
      : {}),
  };
  return { map, changed };
}

function serializePendingWorktreeLine(entry: PendingWorktree): string {
  const persisted: PersistedPendingWorktree = {
    version: QUEUE_LINE_VERSION,
    projectId: entry.projectId,
    worktreeId: entry.worktreeId,
    publishedWorktreeId: entry.publishedWorktreeId,
    workspaceName: entry.workspaceName,
    workspaceType: entry.workspaceType,
    branchName: entry.branchName,
    status: entry.status,
    createdAt: entry.createdAt,
    turns: [],
    plans: [],
    pullRequests: [],
    pipelineRuns: [],
    items: {
      turns: Array.from(entry.turns.values()),
      plans: Array.from(entry.plans.values()),
      pullRequests: Array.from(entry.pullRequests.values()),
      pipelineRuns: Array.from(entry.pipelineRuns.values()),
      summaries: Array.from(entry.summaries.values()),
      summarySnapshots: Array.from(entry.summarySnapshots.values()),
      metadata: Array.from(entry.metadata.values()),
    },
    consecutiveServerRejections: entry.consecutiveServerRejections,
    firstRejectionAt: entry.firstRejectionAt,
  };
  return JSON.stringify(persisted);
}

/**
 * Reserve worst-case retry metadata (`consecutiveServerRejections` and
 * `firstRejectionAt`) when budgeting queue lines so later 5xx rejections can
 * never push an admitted queue past `MAX_QUEUE_BYTES`.
 */
function reservedPendingWorktreeLineBytes(entry: PendingWorktree): number {
  const worstCase: PendingWorktree = {
    ...entry,
    consecutiveServerRejections: Math.max(
      entry.consecutiveServerRejections ?? 0,
      WORST_CASE_REJECTION_COUNT,
    ),
    firstRejectionAt:
      entry.firstRejectionAt &&
      entry.firstRejectionAt.length >= WORST_CASE_FIRST_REJECTION_AT.length
        ? entry.firstRejectionAt
        : WORST_CASE_FIRST_REJECTION_AT,
  };
  return Buffer.byteLength(serializePendingWorktreeLine(worstCase), 'utf8') + 1;
}

function countPendingWorktreeItems(entry: PendingWorktree): number {
  return (
    entry.metadata.size +
    entry.turns.size +
    entry.plans.size +
    entry.pullRequests.size +
    entry.pipelineRuns.size +
    entry.summaries.size +
    entry.summarySnapshots.size +
    entry.attention.size
  );
}

function clonePendingWorktree(entry: PendingWorktree): PendingWorktree {
  return {
    ...entry,
    turns: new Map(entry.turns),
    plans: new Map(entry.plans),
    pullRequests: new Map(entry.pullRequests),
    pipelineRuns: new Map(entry.pipelineRuns),
    summarySnapshots: new Map(entry.summarySnapshots),
    attention: new Map(entry.attention),
    summaries: new Map(entry.summaries),
    metadata: new Map(entry.metadata),
    ...(entry.uploadFailureRoutes
      ? { uploadFailureRoutes: new Set(entry.uploadFailureRoutes) }
      : {}),
  };
}

function parseIngestResponse(body: unknown): TelemetryIngestResponse {
  if (!isPlainRecord(body) || !isPlainRecord(body['workspace'])) {
    throw new CloudUploadError('Invalid telemetry ingest response shape');
  }
  const ws = body['workspace'];
  const externalId =
    typeof ws['externalId'] === 'string' ? ws['externalId'] : '';
  const rawWorktrees = Array.isArray(ws['worktrees']) ? ws['worktrees'] : [];
  const worktrees: TelemetryIngestResponse['workspace']['worktrees'] = [];
  for (const row of rawWorktrees) {
    if (!isPlainRecord(row)) continue;
    const clientLocalId =
      typeof row['clientLocalId'] === 'string' ? row['clientLocalId'] : '';
    const wtExternalId =
      typeof row['externalId'] === 'string' ? row['externalId'] : '';
    const parseTurnRefs = (
      arr: unknown,
    ): TelemetryIngestResponse['workspace']['worktrees'][number]['turns'] => {
      if (!Array.isArray(arr)) return [];
      const out: TelemetryIngestResponse['workspace']['worktrees'][number]['turns'] =
        [];
      for (const item of arr) {
        if (!isPlainRecord(item)) continue;
        const clientTurnId = item['clientTurnId'];
        const extVal = item['externalId'];
        if (typeof clientTurnId === 'string' && typeof extVal === 'string') {
          out.push({ clientTurnId, externalId: extVal });
        }
      }
      return out;
    };
    const parsePlanRefs = (
      arr: unknown,
    ): TelemetryIngestResponse['workspace']['worktrees'][number]['plans'] => {
      if (!Array.isArray(arr)) return [];
      const out: TelemetryIngestResponse['workspace']['worktrees'][number]['plans'] =
        [];
      for (const item of arr) {
        if (!isPlainRecord(item)) continue;
        const clientPlanId = item['clientPlanId'];
        const extVal = item['externalId'];
        if (typeof clientPlanId === 'string' && typeof extVal === 'string') {
          out.push({ clientPlanId, externalId: extVal });
        }
      }
      return out;
    };
    const parsePipelineRunRefs = (
      arr: unknown,
    ): TelemetryIngestResponse['workspace']['worktrees'][number]['pipelineRuns'] => {
      if (!Array.isArray(arr)) return [];
      const out: TelemetryIngestResponse['workspace']['worktrees'][number]['pipelineRuns'] =
        [];
      for (const item of arr) {
        if (!isPlainRecord(item)) continue;
        const clientPipelineRunId = item['clientPipelineRunId'];
        const extVal = item['externalId'];
        if (
          typeof clientPipelineRunId === 'string' &&
          typeof extVal === 'string'
        ) {
          out.push({ clientPipelineRunId, externalId: extVal });
        }
      }
      return out;
    };
    const parseSummaryRefs = (
      arr: unknown,
    ): NonNullable<
      TelemetryIngestResponse['workspace']['worktrees'][number]['summaries']
    > => {
      if (!Array.isArray(arr)) return [];
      const out: NonNullable<
        TelemetryIngestResponse['workspace']['worktrees'][number]['summaries']
      > = [];
      for (const item of arr) {
        if (!isPlainRecord(item)) continue;
        const clientSnapshotId = item['clientSnapshotId'];
        const extVal = item['externalId'];
        if (
          typeof clientSnapshotId === 'string' &&
          typeof extVal === 'string'
        ) {
          out.push({ clientSnapshotId, externalId: extVal });
        }
      }
      return out;
    };
    const parsePrRefs = (
      arr: unknown,
    ): TelemetryIngestResponse['workspace']['worktrees'][number]['pullRequests'] => {
      if (!Array.isArray(arr)) return [];
      const out: TelemetryIngestResponse['workspace']['worktrees'][number]['pullRequests'] =
        [];
      for (const item of arr) {
        if (!isPlainRecord(item)) continue;
        const repoId = item['repoId'];
        const prNumber = item['prNumber'];
        const extVal = item['externalId'];
        if (
          typeof repoId === 'string' &&
          typeof prNumber === 'number' &&
          typeof extVal === 'string'
        ) {
          out.push({ repoId, prNumber, externalId: extVal });
        }
      }
      return out;
    };
    worktrees.push({
      clientLocalId,
      externalId: wtExternalId,
      turns: parseTurnRefs(row['turns']),
      plans: parsePlanRefs(row['plans']),
      pullRequests: parsePrRefs(row['pullRequests']),
      pipelineRuns: parsePipelineRunRefs(row['pipelineRuns']),
      summaries: parseSummaryRefs(row['summaries']),
    });
  }
  return {
    workspace: {
      clientLocalId:
        typeof ws['clientLocalId'] === 'string' ? ws['clientLocalId'] : '',
      externalId,
      worktrees,
    },
  };
}

function extractCloudErrorFields(body: unknown): {
  readonly message?: string;
  readonly code?: string;
  readonly scope?: string;
} {
  if (!isPlainRecord(body)) return {};
  const errorField = body['error'];
  const nested = isPlainRecord(errorField) ? errorField : null;
  const message =
    typeof errorField === 'string'
      ? errorField
      : typeof nested?.['message'] === 'string'
        ? nested['message']
        : typeof body['message'] === 'string'
          ? body['message']
          : undefined;
  const code =
    typeof body['code'] === 'string'
      ? body['code']
      : typeof nested?.['code'] === 'string'
        ? nested['code']
        : undefined;
  const scope =
    typeof body['scope'] === 'string'
      ? body['scope']
      : typeof nested?.['scope'] === 'string'
        ? nested['scope']
        : undefined;
  return {
    ...(message !== undefined ? { message } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

function isPersistedPendingWorktree(
  value: unknown,
): value is PersistedPendingWorktree {
  return (
    isPlainRecord(value) &&
    typeof value['version'] === 'number' &&
    typeof value['projectId'] === 'string' &&
    typeof value['worktreeId'] === 'string'
  );
}

export interface DaemonTelemetrySyncServiceOptions {
  readonly dataRoot: string;
  readonly preferences: DaemonPreferences;
  readonly cloudAccount?: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint | null;
  /**
   * Build-profile gate for automatic telemetry uploads (ambient flushes,
   * startup hydration scheduling, deletion drains). Disabled in `self-host`
   * and `local-only` builds while keeping explicit Share Run available when a
   * Cloud endpoint exists. Defaults to `true` for unit tests.
   */
  readonly automaticUploadsAllowed?: boolean;
  readonly diagnostics?: DiagnosticsLog;
  readonly workspaceContext?: DaemonWorkspaceContextStore;
  readonly resolvePersonalOrgLink?: PersonalOrgLinkResolver;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly pauseConfirmationMs?: number;
  readonly pauseCheckIntervalMs?: number;
}

/** The signed-in session a 403 was answered for. */
type ServerProhibitedAccount = {
  readonly accountDigest: string | null;
  readonly credentialGeneration: number | null;
};

type ServerProhibitedEntry = ServerProhibitedAccount & {
  readonly seq: number;
  readonly probe: CloudAccountSessionProbe | null;
};

/** Whether a policy verified by `confirmed` was answered after `entry`'s 403. */
function probeFollowsDenial(
  confirmed: CloudAccountSessionProbe | undefined,
  entry: ServerProhibitedEntry,
): boolean {
  return (
    !confirmed ||
    !entry.probe ||
    confirmed.generation > entry.probe.generation ||
    (confirmed.generation === entry.probe.generation &&
      confirmed.sequence > entry.probe.sequence)
  );
}

/**
 * Core-daemon's single-writer telemetry sync engine (CAN-9905).
 *
 * Sole writer of `<dataRoot>/agent-observability/telemetry-sync/sync-map.json`
 * and `queue.jsonl`. Owns queue hydration, debouncing, retry backoff,
 * per-scope/per-org enforcement, Cloud uploads through `cloudAccount.requests`,
 * pause detection (`DaemonTelemetrySyncPauseMonitor`), and status streaming.
 */
export class DaemonTelemetrySyncService {
  private readonly dataRoot: string;
  private readonly preferences: DaemonPreferences;
  private readonly cloudAccount: DaemonCloudAccountServices | undefined;
  private readonly cloud: DaemonCloudEndpoint | null;
  private readonly automaticUploadsAllowed: boolean;
  private readonly diagnostics: DiagnosticsLog | undefined;
  private readonly workspaceContext: DaemonWorkspaceContextStore | undefined;
  private readonly resolvePersonalOrgLink: PersonalOrgLinkResolver | undefined;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly pauseMonitor: DaemonTelemetrySyncPauseMonitor;

  private readonly queueFilePath: string;
  private readonly syncMapFilePath: string;

  private started = false;
  private startPromise: Promise<void> | null = null;
  private resolveQueueReady: () => void = () => undefined;
  private readonly queueReady: Promise<void> = new Promise<void>((resolve) => {
    this.resolveQueueReady = resolve;
  });
  private syncMapHydrated = false;
  private queueHydrated = false;
  private acceptingWrites = true;
  private disposing = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly shutdownAbortController = new AbortController();
  private policyAbortController = new AbortController();
  private policyDirty = false;
  private policyRefreshGeneration = 0;
  private policyRefreshPromise: Promise<void> | null = null;
  /**
   * Target/scope denials returned by `403 TELEMETRY_SCOPE_PROHIBITED_CODE`.
   * Retained across failed/offline reprobes until a fresh server policy
   * refresh succeeds (or the account changes), so retries and deletion drains
   * never resend refused content against a stale cached policy.
   */
  private readonly serverProhibitedScopes = new Map<
    string,
    Map<TelemetryShareScope, ServerProhibitedEntry>
  >();
  private serverProhibitedSeq = 0;
  private serverProhibitedClearRevision = 0;
  private pendingAccountChangeRefreshes = 0;
  private lastEnforcementAccountDigest: string | null = null;
  private lastEnforcementCredentialGeneration: number | null = null;
  private lastEnforcementSnapshotKey: string | null = null;
  /** Counts account-change notices; only the newest one's job owns the snapshot key. */
  private accountChangeNoticeSeq = 0;
  /** Tail of the serialized policy refresh chain (see `enqueuePolicyRefresh`). */
  private policyRefreshChain: Promise<void> = Promise.resolve();
  private readonly activeMutations = new Set<Promise<unknown>>();
  private policyRevision = 0;
  private activeAmbientFlush: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly controller: AbortController;
  } | null = null;
  private settleResolve: () => void = () => undefined;
  private readonly settledPromise: Promise<void> = new Promise<void>(
    (resolve) => {
      this.settleResolve = resolve;
    },
  );
  private readonly deletedWorktrees = new Set<string>();
  /**
   * Worktree keys (every saved reference) with a deletion drain running. A
   * fenced ambient flush leaves their queue to the deletion, which owns the
   * final drain and cleanup.
   */
  private readonly deletionsInFlight = new Map<string, number>();
  /** Full deletion drains still running, by worktree key; a fence stops them. */
  private readonly activeFinalDrains = new Map<
    string,
    Set<{ readonly controller: AbortController }>
  >();

  private sharing: TelemetrySharingPreferences = DEFAULT_SHARING;
  private rawSharing: TelemetrySharingPreferences = DEFAULT_SHARING;
  private optInHistory: DataSharingOptInHistoryEntry[] = [];
  private enforcementByOrganization: StoredTelemetryEnforcementByOrganization =
    emptyTelemetryEnforcementByOrganization();
  private enforcementAvailable = false;
  private preferencesReadFailed = false;
  private preferencesLoadError = false;

  private relayDeviceId: string | null = null;
  private notificationProducerId: string | null = null;
  private readonly userActivity = new Map<string, string>();
  private readonly pending = new Map<string, PendingWorktree>();
  private readonly debounceTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private syncMap: TelemetrySyncMapFile = {
    version: SYNC_MAP_VERSION,
    workspaces: {},
  };

  private admissionChain: Promise<void> = Promise.resolve();
  private ioChain: Promise<void> = Promise.resolve();
  private flushChain: Promise<void> = Promise.resolve();
  private readonly claimedPullRequests = new Map<string, string>();
  private scrubbedQueueRewritePending = false;

  private isSyncing = false;
  private inFlightLapseConfirmation: Promise<boolean> | null = null;
  private lastSyncedAt: string | null = null;
  private lastErrorAt: string | null = null;
  private lastError: 'upload-failed' | null = null;

  private readonly rawStatusListeners = new Set<
    (status: CoreConfigTelemetrySyncStatus) => void
  >();
  private readonly snapshotListeners = new Set<
    (snapshot: CoreConfigTelemetrySyncStatusSnapshot) => void
  >();
  private lastEmittedRawStatus: CoreConfigTelemetrySyncStatus | null = null;
  private lastEmittedSnapshotKey: string | null = null;
  private unsubscribeAccountChanged: (() => void) | null = null;
  private unsubscribePauseMonitor: (() => void) | null = null;

  constructor(options: DaemonTelemetrySyncServiceOptions) {
    this.dataRoot = options.dataRoot;
    this.preferences = options.preferences;
    this.cloudAccount = options.cloudAccount;
    this.cloud = options.cloud;
    this.automaticUploadsAllowed = options.automaticUploadsAllowed ?? true;
    this.diagnostics = options.diagnostics;
    this.workspaceContext = options.workspaceContext;
    this.resolvePersonalOrgLink = options.resolvePersonalOrgLink;
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? TELEMETRY_SYNC_DEBOUNCE_MS;

    const syncDir = join(
      options.dataRoot,
      'agent-observability',
      'telemetry-sync',
    );
    this.queueFilePath = join(syncDir, 'queue.jsonl');
    this.syncMapFilePath = join(syncDir, 'sync-map.json');

    this.pauseMonitor = new DaemonTelemetrySyncPauseMonitor({
      service: {
        getHealthSnapshot: (): TelemetrySyncHealthSnapshot =>
          this.getHealthSnapshot(),
        getRawStatus: (): CoreConfigTelemetrySyncStatus =>
          this.buildRawStatus(),
        subscribeRawStatus: (listener): (() => void) =>
          this.subscribeRawStatus(listener),
      },
      recordDiagnostic: (record): void => {
        this.recordAppDiagnostic({
          version: record.version,
          timestamp: record.timestamp,
          kind: record.kind,
          reason: record.reason,
          ...(record.telemetrySyncPausedMs !== undefined
            ? { telemetrySyncPausedMs: record.telemetrySyncPausedMs }
            : {}),
          ...(record.telemetrySyncPendingCount !== undefined
            ? { telemetrySyncPendingCount: record.telemetrySyncPendingCount }
            : {}),
          ...(record.telemetrySyncOldestPendingAgeMs !== undefined
            ? {
                telemetrySyncOldestPendingAgeMs:
                  record.telemetrySyncOldestPendingAgeMs,
              }
            : {}),
          ...(record.telemetrySyncLastSyncedAt !== undefined
            ? { telemetrySyncLastSyncedAt: record.telemetrySyncLastSyncedAt }
            : {}),
        });
      },
      now: this.now,
      ...(options.pauseConfirmationMs !== undefined
        ? { confirmationMs: options.pauseConfirmationMs }
        : {}),
      ...(options.pauseCheckIntervalMs !== undefined
        ? { checkIntervalMs: options.pauseCheckIntervalMs }
        : {}),
    });
  }

  /**
   * Synchronously invalidate active upload policy revision and abort any
   * in-flight ambient send (including across cloud custody admission) when
   * preferences or account enforcement commit a change. Keeps the policy
   * controller aborted and `policyDirty` set until the latest policy refresh
   * completes so no ambient upload can run on stale consent or enforcement.
   */
  invalidatePolicy(): void {
    this.policyRevision += 1;
    this.policyRefreshGeneration += 1;
    this.policyDirty = true;
    if (!this.policyAbortController.signal.aborted) {
      this.policyAbortController.abort(
        new Error('Telemetry sync policy invalidated'),
      );
    }
  }

  private reopenPolicyIfLatest(generation: number): void {
    if (
      this.disposing ||
      this.disposed ||
      generation !== this.policyRefreshGeneration
    ) {
      return;
    }
    this.policyDirty = false;
    // Replace the controller only when an invalidation aborted it. A refresh
    // with no invalidation in between (lapse confirmation) must keep the live
    // controller, or a POST holding its signal would outlive a later
    // revocation that aborts only the replacement.
    if (this.policyAbortController.signal.aborted) {
      this.policyAbortController = new AbortController();
    }
  }

  /**
   * Synchronously close the active policy gate and schedule an async refresh
   * of account enforcement + preferences. Ambient flushes remain blocked until
   * the latest invalidation's refresh finishes.
   */
  triggerPolicyInvalidationAndRefresh(): void {
    this.invalidatePolicy();
    if (this.disposing || this.disposed) return;
    void this.enqueuePolicyRefresh(
      this.policyRefreshGeneration,
      'telemetry-sync-policy-invalidated',
    ).catch(() => undefined);
  }

  private bumpPolicy(changed: boolean): void {
    if (!changed) return;
    this.policyRevision += 1;
    if (this.queueHydrated && !this.policyAbortController.signal.aborted)
      this.policyAbortController.abort(new Error('Telemetry policy changed'));
  }

  /** Handle an `updatedAt`-only `events.onConfirm` account refresh. */
  triggerAccountPolicyConfirmed(probe?: CloudAccountSessionProbe): void {
    if (
      !this.started ||
      this.disposing ||
      this.disposed ||
      probe === undefined ||
      (this.serverProhibitedScopes.size === 0 && this.enforcementAvailable)
    )
      return;
    void this.enqueuePolicyRefresh(
      this.policyRefreshGeneration,
      'telemetry-sync-policy-confirmed',
      {
        serverPolicyRefreshedUpToSeq: this.serverProhibitedSeq,
        confirmedProbe: probe,
      },
    ).catch(() => undefined);
  }

  /**
   * Serialize every policy refresh on one chain. Each refresh reads account
   * enforcement and preferences only after the previous refresh has applied
   * its reads, so an older read that resolves late can never overwrite the
   * state a newer refresh installed. Only the refresh for the latest
   * invalidation generation reopens the policy gate; until then
   * `policyDirty` stays set and ambient uploads stay closed.
   */
  private enqueuePolicyRefresh(
    generation: number,
    reason: string,
    options: {
      readonly reprobeServerPolicy?: () => Promise<boolean>;
      readonly serverPolicyRefreshedUpToSeq?: number;
      readonly confirmedProbe?: CloudAccountSessionProbe;
      readonly clearUpToSeq?: number;
      readonly allowVerifiedSnapshotChangeClear?: boolean;
      readonly accountChangeNoticeSeq?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    const bail = (): boolean => {
      if (!this.disposing && !this.disposed && !options.signal?.aborted)
        return false;
      if (!this.policyDirty) this.reopenPolicyIfLatest(generation);
      return true;
    };
    const run = this.policyRefreshChain.then(async (): Promise<void> => {
      if (this.startPromise !== null) {
        await this.startPromise.catch(() => undefined);
      }
      if (this.disposing || this.disposed || options.signal?.aborted) return;
      const reprobeStartedSeq =
        options.serverPolicyRefreshedUpToSeq ??
        options.clearUpToSeq ??
        this.serverProhibitedSeq;
      let serverPolicyReprobed =
        options.serverPolicyRefreshedUpToSeq !== undefined;
      if (options.reprobeServerPolicy) {
        try {
          serverPolicyReprobed = (await options.reprobeServerPolicy()) === true;
        } catch {
          serverPolicyReprobed = false;
        }
      }
      if (this.disposing || this.disposed || options.signal?.aborted) return;
      // 403 clears and the snapshot key apply only once both reads finished,
      // so a refresh cancelled during the preferences read retires nothing.
      const commits: Array<() => void> = [];
      const verifiedPolicySnapshot = await this.refreshEnforcementFromAccount(
        reason,
        reprobeStartedSeq,
        {
          allowVerifiedSnapshotChangeClear:
            options.allowVerifiedSnapshotChangeClear === true,
          ...(options.confirmedProbe
            ? { confirmedProbe: options.confirmedProbe }
            : {}),
          ...(options.accountChangeNoticeSeq !== undefined
            ? { accountChangeNoticeSeq: options.accountChangeNoticeSeq }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          commits,
        },
      );
      if (bail()) return;
      if (
        this.enforcementAvailable &&
        verifiedPolicySnapshot &&
        serverPolicyReprobed
      ) {
        commits.push(() =>
          this.clearServerProhibitedScopes(
            (e) =>
              e.seq <= reprobeStartedSeq &&
              probeFollowsDenial(options.confirmedProbe, e),
          ),
        );
      }
      await this.refreshScopeFromPreferencesInternal(options.signal);
      if (bail()) return;
      for (const commit of commits) commit();
      this.reopenPolicyIfLatest(generation);
      if (this.policyDirty) return;
      if (!this.isOff() && this.allowsAutomaticUploads()) {
        this.schedulePendingFlushes();
      } else {
        // Same rule as startup: with all sharing off, queued items are
        // discarded, so a later mandate can never upload them.
        await this.discardQueueIfSharingOff();
      }
    });
    const settled = run
      .catch(() => undefined)
      .finally(() => {
        if (
          options.allowVerifiedSnapshotChangeClear &&
          this.pendingAccountChangeRefreshes > 0
        ) {
          this.pendingAccountChangeRefreshes -= 1;
        }
      });
    this.policyRefreshChain = settled;
    this.policyRefreshPromise = settled;
    const clearRun = (): void => {
      if (this.policyRefreshPromise === settled) {
        this.policyRefreshPromise = null;
      }
    };
    void settled.then(clearRun);
    return run;
  }

  /** Idempotent startup: hydrates enforcement, preferences, sync-map and queue. */
  ensureStarted(): Promise<void> {
    if (this.disposing || this.disposed) return Promise.resolve();
    if (this.startPromise !== null) return this.startPromise;
    const run = this.start().catch((error: unknown) => {
      if (this.startPromise === run) {
        this.startPromise = null;
        this.started = false;
      }
      throw error;
    });
    this.startPromise = run;
    return run;
  }

  private async start(): Promise<void> {
    if (this.started || this.disposing || this.disposed) return;
    this.started = true;
    // Subscribe before the first enforcement read: an account change that
    // lands while startup hydrates closes the policy gate at once, and its
    // refresh waits on this startup and then re-reads, so the snapshot read
    // below can never be the last word on a changed policy.
    if (this.cloudAccount && this.unsubscribeAccountChanged === null) {
      this.unsubscribeAccountChanged =
        this.cloudAccount.requests.onAccountChanged((notice) => {
          const changedUpToSeq = this.serverProhibitedSeq;
          const noticeSeq = ++this.accountChangeNoticeSeq;
          this.invalidatePolicy();
          if (this.disposing || this.disposed) return;
          this.pendingAccountChangeRefreshes += 1;
          void this.enqueuePolicyRefresh(
            this.policyRefreshGeneration,
            'telemetry-sync-account-changed',
            {
              allowVerifiedSnapshotChangeClear: true,
              clearUpToSeq: changedUpToSeq,
              accountChangeNoticeSeq: noticeSeq,
              // A save's notice cannot retire a 403 answered after its probe.
              ...(notice?.probe ? { confirmedProbe: notice.probe } : {}),
            },
          ).catch(() => undefined);
        });
    }
    try {
      await this.refreshEnforcementFromAccount('telemetry-sync-startup');
      if (this.disposing || this.disposed) return;
      await this.refreshScopeFromPreferencesInternal();
      if (this.disposing || this.disposed) return;
      await this.loadSyncMap();
      if (this.disposing || this.disposed) return;
      this.syncMapHydrated = true;
      this.rehydrateClaimsFromSyncMap();
      await this.loadQueue();
      if (this.disposing || this.disposed) return;
      const errorReleased = this.restoreUploadFailureQueued();
      this.queueHydrated = true;
      if (errorReleased && !this.disposing && !this.disposed) {
        await this.saveSyncMap().catch(() => undefined);
      }
    } finally {
      this.resolveQueueReady();
    }

    if (this.disposing || this.disposed) return;

    this.unsubscribePauseMonitor = this.pauseMonitor.subscribeStatus(() => {
      this.emitSnapshot();
    });
    this.pauseMonitor.start();

    if (this.disposing || this.disposed) return;

    if (this.policyDirty) {
      // An account change arrived during startup. Its queued refresh owns
      // scheduling flushes or discarding the queue on the fresh snapshot
      // (see `enqueuePolicyRefresh`).
    } else if (!this.isOff() && this.allowsAutomaticUploads()) {
      for (const key of Array.from(this.pending.keys())) {
        this.scheduleFlush(key);
      }
    } else {
      await this.discardQueueIfSharingOff();
    }
    if (!this.disposing && !this.disposed) {
      this.emitSnapshot();
    }
  }

  /**
   * Discard the queue while every sharing scope is off, once both the
   * enforcement and the preferences reads succeeded.
   */
  private async discardQueueIfSharingOff(): Promise<void> {
    if (
      !this.isOff() ||
      this.disposing ||
      this.disposed ||
      !this.enforcementAvailable ||
      this.preferencesReadFailed ||
      this.preferencesLoadError
    ) {
      return;
    }
    await this.enqueueAdmission(async () => {
      if (!this.isOff() || this.disposing || this.disposed) return;
      this.userActivity.clear();
      if (this.pending.size > 0) {
        this.pending.clear();
        if (this.releaseDiscardedUploadError()) {
          await this.saveSyncMap().catch(() => undefined);
        }
        await this.persistQueue().catch(() => undefined);
        this.emitRawStatus();
      }
    });
  }

  private allowsAutomaticUploads(): boolean {
    return this.automaticUploadsAllowed && this.cloud !== null;
  }

  private currentProhibitedAccount(): ServerProhibitedAccount {
    return {
      accountDigest: this.lastEnforcementAccountDigest,
      credentialGeneration: this.lastEnforcementCredentialGeneration,
    };
  }

  private recordServerProhibitedScope(
    targetKey: string,
    deliveryScope: TelemetryShareScope,
    account: ServerProhibitedAccount = this.currentProhibitedAccount(),
  ): void {
    const scopes =
      this.serverProhibitedScopes.get(targetKey) ??
      new Map<TelemetryShareScope, ServerProhibitedEntry>();
    scopes.set(deliveryScope, {
      seq: ++this.serverProhibitedSeq,
      accountDigest: account.accountDigest,
      credentialGeneration: account.credentialGeneration,
      probe: this.cloudAccount?.authority.beginProbe() ?? null,
    });
    this.serverProhibitedScopes.set(targetKey, scopes);
  }

  private clearServerProhibitedScopes(
    match: (entry: ServerProhibitedEntry) => boolean,
  ): void {
    let cleared = false;
    for (const [targetKey, scopes] of Array.from(this.serverProhibitedScopes)) {
      for (const [scope, entry] of Array.from(scopes)) {
        if (match(entry)) {
          scopes.delete(scope);
          cleared = true;
        }
      }
      if (scopes.size === 0) this.serverProhibitedScopes.delete(targetKey);
    }
    if (cleared) this.serverProhibitedClearRevision += 1;
  }

  private isServerProhibitedScope(
    targetKey: string,
    deliveryScope: TelemetryShareScope,
  ): boolean {
    return (
      this.serverProhibitedScopes.get(targetKey)?.has(deliveryScope) === true
    );
  }

  private recordAppDiagnostic(record: Record<string, unknown>): void {
    if (!this.diagnostics) return;
    void this.diagnostics
      .append([{ stream: 'app', record }])
      .catch(() => undefined);
  }

  private recordSessionDiagnostic(record: Record<string, unknown>): void {
    if (!this.diagnostics) return;
    void this.diagnostics
      .append([{ stream: 'session', record }])
      .catch(() => undefined);
  }

  private async refreshEnforcementFromAccount(
    reason: string,
    clearUpToSeq?: number,
    options: {
      readonly allowVerifiedSnapshotChangeClear?: boolean;
      /** Fences snapshot-change clears to 403s answered before this probe. */
      readonly confirmedProbe?: CloudAccountSessionProbe;
      /** The account-change notice this refresh answers. */
      readonly accountChangeNoticeSeq?: number;
      readonly signal?: AbortSignal;
      /** Receives the 403 clear and snapshot-key update instead of applying them. */
      readonly commits?: Array<() => void>;
    } = {},
  ): Promise<boolean> {
    if (!this.cloudAccount) {
      this.enforcementByOrganization =
        emptyTelemetryEnforcementByOrganization();
      this.enforcementAvailable = true;
      return true;
    }
    const seqLimit = clearUpToSeq ?? this.serverProhibitedSeq;
    const fp = (): string =>
      JSON.stringify([
        this.enforcementAvailable,
        this.lastEnforcementAccountDigest,
        Array.from(this.enforcementByOrganization.entries()).sort(([a], [b]) =>
          a.localeCompare(b),
        ),
      ]);
    const prevFp = fp();
    try {
      const read = await this.cloudAccount.authority.read();
      if (options.signal?.aborted) return false;
      if (read.kind !== 'ok') {
        throw new Error(`Cloud account custody unavailable (${read.kind})`);
      }
      if (!read.record) {
        if (
          this.lastEnforcementAccountDigest !== null ||
          this.lastEnforcementCredentialGeneration !== null
        ) {
          this.clearServerProhibitedScopes(() => true);
          this.lastEnforcementAccountDigest = null;
          this.lastEnforcementCredentialGeneration = null;
          this.lastEnforcementSnapshotKey = null;
        }
        this.enforcementByOrganization =
          emptyTelemetryEnforcementByOrganization();
        this.enforcementAvailable = true;
        return true;
      }
      const nextDigest = read.record.apiKey
        ? cloudAccountCredentialDigest(read.record.apiKey)
        : null;
      const nextGeneration = read.credentialGeneration;
      // A sign-out and same-key sign-in keeps the digest but advances the
      // credential generation: the old session's 403s end with it.
      if (
        (this.lastEnforcementAccountDigest !== null ||
          this.lastEnforcementCredentialGeneration !== null) &&
        (nextDigest !== this.lastEnforcementAccountDigest ||
          nextGeneration !== this.lastEnforcementCredentialGeneration)
      ) {
        this.clearServerProhibitedScopes(
          (e) =>
            e.accountDigest !== nextDigest ||
            e.credentialGeneration !== nextGeneration,
        );
        this.lastEnforcementSnapshotKey = null;
      }
      this.lastEnforcementAccountDigest = nextDigest;
      this.lastEnforcementCredentialGeneration = nextGeneration;
      if (
        read.policyUnavailable === true ||
        isTelemetryEnforcementUnavailable(read.record.entry)
      ) {
        throw new Error('Organization telemetry policy is unavailable.');
      }
      this.enforcementByOrganization =
        resolveTelemetryEnforcementByOrganizationFromAccount({
          enforcedSettings: read.record.enforcedSettings,
        });
      const hasVerifiedPolicySnapshot =
        read.credentialRefused !== true &&
        read.sessionExpired !== true &&
        read.provenance?.policy === true &&
        read.provenance.credentialGeneration === read.credentialGeneration;
      if (hasVerifiedPolicySnapshot) {
        const nextSnapshotKey = JSON.stringify([
          nextDigest,
          read.credentialGeneration,
          read.record.updatedAt,
          read.record.organizationIds,
          read.record.enforcedSettings,
        ]);
        const commitSnapshot = (): void => {
          if (
            options.allowVerifiedSnapshotChangeClear === true &&
            this.lastEnforcementSnapshotKey !== nextSnapshotKey
          ) {
            this.clearServerProhibitedScopes(
              (e) =>
                e.seq <= seqLimit &&
                probeFollowsDenial(options.confirmedProbe, e),
            );
          }
          // An older notice's job may read a newer notice's snapshot; its
          // narrower clear must leave that snapshot's key for the newer job.
          const ownsSnapshotKey =
            options.allowVerifiedSnapshotChangeClear === true
              ? options.accountChangeNoticeSeq === undefined ||
                options.accountChangeNoticeSeq === this.accountChangeNoticeSeq
              : this.pendingAccountChangeRefreshes === 0 &&
                this.serverProhibitedScopes.size === 0;
          if (ownsSnapshotKey)
            this.lastEnforcementSnapshotKey = nextSnapshotKey;
        };
        if (options.commits) options.commits.push(commitSnapshot);
        else commitSnapshot();
      }
      this.enforcementAvailable = true;
      return hasVerifiedPolicySnapshot;
    } catch (error) {
      if (options.signal?.aborted) return false;
      this.enforcementAvailable = false;
      this.recordAppDiagnostic({
        version: 1,
        timestamp: new Date(this.now()).toISOString(),
        kind: 'telemetry_enforcement_read_failed',
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      this.bumpPolicy(fp() !== prevFp);
    }
  }

  private async refreshScopeFromPreferencesInternal(
    signal?: AbortSignal,
  ): Promise<void> {
    const snap = (): string =>
      JSON.stringify([
        this.rawSharing,
        this.optInHistory,
        this.preferencesReadFailed,
        this.preferencesLoadError,
      ]);
    const prevKey = snap();
    try {
      const read = await this.preferences.repository.readAuthority();
      if (signal?.aborted) return;
      if (read.authority === 'unreadable') {
        this.rawSharing = DEFAULT_SHARING;
        this.preferencesReadFailed = true;
        this.preferencesLoadError = true;
      } else {
        this.rawSharing = parseSharingPreferences(
          read.preferences['telemetrySharing'],
        );
        this.optInHistory = parseOptInHistory(
          read.preferences['dataSharingOptInHistory'],
        );
        this.preferencesReadFailed = false;
        this.preferencesLoadError = false;
      }
    } catch {
      if (signal?.aborted) return;
      this.rawSharing = DEFAULT_SHARING;
      this.preferencesReadFailed = true;
      this.preferencesLoadError = true;
    }
    this.bumpPolicy(snap() !== prevKey);
    this.applyEffectiveSharing();
  }

  /** Re-read both preferences and org enforcement and return the new snapshot. */
  async refreshPreferencesAndEnforcement(): Promise<CoreConfigTelemetrySyncStatusSnapshot> {
    await this.ensureStarted();
    this.invalidatePolicy();
    await this.enqueuePolicyRefresh(
      this.policyRefreshGeneration,
      'telemetry-sync-refresh',
    );
    return this.getSnapshot();
  }

  private effectiveSharingFor(
    organizationId: string | null,
  ): TelemetrySharingPreferences {
    const enforcement = enforcementForOrganization(
      this.enforcementByOrganization,
      organizationId,
    );
    return resolveEffectiveTelemetrySharing(this.sharing, enforcement);
  }

  private async governingOrgFor(
    projectId: string,
    worktreeId: string,
    cache?: Map<string, Promise<WorkOwnerOrganization>>,
  ): Promise<WorkOwnerOrganization> {
    const key = JSON.stringify([projectId, worktreeId]);
    const resolve = (): Promise<WorkOwnerOrganization> =>
      resolveWorkOwnerOrganizationFromDataRoot(this.dataRoot, {
        projectId,
        worktreeId,
      });
    if (!cache) return resolve();
    const existing = cache.get(key);
    if (existing) return existing;
    const pending = resolve();
    cache.set(key, pending);
    return pending;
  }

  private async effectiveSharingForWork(
    projectId: string,
    worktreeId: string,
  ): Promise<TelemetrySharingPreferences | null> {
    const owner = await this.governingOrgFor(projectId, worktreeId);
    if (owner.kind === 'unknown') return null;
    if (owner.kind === 'organization' && !this.enforcementAvailable) {
      return null;
    }
    return this.effectiveSharingFor(
      owner.kind === 'organization' ? owner.organizationId : null,
    );
  }

  private applyEffectiveSharing(): void {
    const wasAllOff = this.allOff();
    const previousMetadata = this.sharing.metadata;
    const previousPlans = this.sharing.plans;
    this.sharing = this.rawSharing;
    const metadataNewlyOn =
      previousMetadata === 'off' && this.sharing.metadata !== 'off';
    const plansNewlyOn =
      previousPlans === 'off' && this.sharing.plans !== 'off';
    if (this.isOff()) {
      this.userActivity.clear();
    }
    if ((wasAllOff && !this.allOff()) || metadataNewlyOn || plansNewlyOn) {
      this.schedulePendingFlushes();
    }
    this.emitRawStatus();
    this.emitSnapshot();
  }

  getSummariesSharing(): CoreConfigTelemetrySummariesSharing {
    return {
      visibility: this.sharing.summaries,
      prohibited:
        !this.enforcementAvailable ||
        Array.from(this.enforcementByOrganization.values()).some(
          ({ enforcement }) => enforcement.prohibited.summaries,
        ),
    };
  }

  private allOff(): boolean {
    return TELEMETRY_SHARING_SCOPES.every(
      (scope) => this.sharing[scope] === 'off',
    );
  }

  private isOff(): boolean {
    return this.disposed || this.sharingDeclined();
  }

  private sharingDeclined(): boolean {
    const anyRequired = Array.from(
      this.enforcementByOrganization.values(),
    ).some(({ enforcement }) =>
      TELEMETRY_SHARING_SCOPES.some((scope) => enforcement.required[scope]),
    );
    return this.allOff() && !anyRequired;
  }

  getHealthSnapshot(): TelemetrySyncHealthSnapshot {
    const worktrees = Array.from(this.pending.values());
    return {
      sharingWanted: !this.disposed && !this.sharingDeclined(),
      pendingCount: this.buildRawStatus().pendingCount,
      oldestPendingAt: oldestQueuedTelemetryItemAt(worktrees),
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  getStatus(): CoreConfigTelemetrySyncStatus {
    return this.pauseMonitor.getStatus();
  }

  getSnapshot(): CoreConfigTelemetrySyncStatusSnapshot {
    return {
      status: this.getStatus(),
      summariesSharing: this.getSummariesSharing(),
    };
  }

  subscribeSnapshot(
    listener: (snapshot: CoreConfigTelemetrySyncStatusSnapshot) => void,
  ): () => void {
    this.snapshotListeners.add(listener);
    listener(this.getSnapshot());
    return (): void => {
      this.snapshotListeners.delete(listener);
    };
  }

  private subscribeRawStatus(
    listener: (status: CoreConfigTelemetrySyncStatus) => void,
  ): () => void {
    this.rawStatusListeners.add(listener);
    listener(this.buildRawStatus());
    return (): void => {
      this.rawStatusListeners.delete(listener);
    };
  }

  private buildRawStatus(): CoreConfigTelemetrySyncStatus {
    let pendingCount = 0;
    for (const entry of Array.from(this.pending.values())) {
      pendingCount +=
        entry.turns.size +
        entry.plans.size +
        entry.pullRequests.size +
        entry.pipelineRuns.size +
        entry.summarySnapshots.size +
        entry.summaries.size;
    }
    return {
      isSyncing: this.isSyncing,
      pendingCount,
      sharingActive: !this.isOff(),
      lastSyncedAt: this.lastSyncedAt,
      lastErrorAt: this.lastErrorAt,
      lastError: this.lastError,
    };
  }

  private failedUploadQueued(): boolean {
    return Array.from(this.pending.values()).some(
      (pending) => pending.uploadFailureQueued === true,
    );
  }

  private releaseDiscardedUploadError(): boolean {
    if (this.lastError === null || this.failedUploadQueued()) return false;
    this.lastError = null;
    return true;
  }

  private restoreUploadFailureQueued(): boolean {
    if (this.lastError === null) return false;
    for (const pending of Array.from(this.pending.values())) {
      pending.uploadFailureQueued = true;
    }
    return this.releaseDiscardedUploadError();
  }

  private setSyncing(value: boolean): void {
    if (this.isSyncing === value) return;
    this.isSyncing = value;
    this.emitRawStatus();
  }

  private emitRawStatus(): void {
    const status = this.buildRawStatus();
    if (
      this.lastEmittedRawStatus !== null &&
      this.lastEmittedRawStatus.isSyncing === status.isSyncing &&
      this.lastEmittedRawStatus.pendingCount === status.pendingCount &&
      this.lastEmittedRawStatus.sharingActive === status.sharingActive &&
      this.lastEmittedRawStatus.lastSyncedAt === status.lastSyncedAt &&
      this.lastEmittedRawStatus.lastErrorAt === status.lastErrorAt &&
      this.lastEmittedRawStatus.lastError === status.lastError
    ) {
      return;
    }
    this.lastEmittedRawStatus = status;
    for (const listener of Array.from(this.rawStatusListeners)) {
      listener(status);
    }
    this.emitSnapshot();
  }

  private emitSnapshot(): void {
    const snapshot = this.getSnapshot();
    const key = JSON.stringify(snapshot);
    if (key === this.lastEmittedSnapshotKey) return;
    this.lastEmittedSnapshotKey = key;
    for (const listener of Array.from(this.snapshotListeners)) {
      try {
        listener(snapshot);
      } catch {
        // A failing subscriber must not break sync state transitions.
      }
    }
  }

  private trackMutation<T>(fn: () => Promise<T>): Promise<T> {
    const task = fn();
    this.activeMutations.add(task);
    const remove = (): void => {
      this.activeMutations.delete(task);
    };
    // Attach both fulfillment and rejection handlers so cleanup never creates
    // a detached rejected promise when the caller handles `task`'s rejection.
    void task.then(remove, remove);
    return task;
  }

  private setUserActivity(key: string, timestamp: string): void {
    this.userActivity.delete(key);
    this.userActivity.set(key, timestamp);
    while (this.userActivity.size > MAX_USER_ACTIVITY_KEYS) {
      const oldest = this.userActivity.keys().next();
      if (oldest.done === true) break;
      this.userActivity.delete(oldest.value);
    }
  }

  private isWorktreeDeleted(projectId: string, worktreeId: string): boolean {
    for (const ref of worktreeSavedReferences(projectId, worktreeId)) {
      if (this.deletedWorktrees.has(worktreeKey(projectId, ref))) return true;
    }
    return this.deletedWorktrees.has(worktreeKey(projectId, worktreeId));
  }

  private markWorktreeDeleted(projectId: string, worktreeId: string): void {
    const deletedAt = new Date(this.now()).toISOString();
    const persisted = this.syncMap.deletedWorktrees ?? {};
    for (const ref of [
      worktreeId,
      ...worktreeSavedReferences(projectId, worktreeId),
    ]) {
      const key = worktreeKey(projectId, ref);
      this.deletedWorktrees.delete(key);
      this.deletedWorktrees.add(key);
      persisted[key] = deletedAt;
      this.userActivity.delete(key);
    }
    while (this.deletedWorktrees.size > MAX_DELETED_WORKTREES) {
      const oldest = this.deletedWorktrees.keys().next();
      if (oldest.done === true) break;
      this.deletedWorktrees.delete(oldest.value);
      delete persisted[oldest.value];
    }
    this.syncMap.deletedWorktrees = persisted;
    if (
      this.activeAmbientFlush !== null &&
      this.activeAmbientFlush.projectId === projectId &&
      this.isWorktreeDeleted(
        this.activeAmbientFlush.projectId,
        this.activeAmbientFlush.worktreeId,
      ) &&
      !this.activeAmbientFlush.controller.signal.aborted
    ) {
      this.activeAmbientFlush.controller.abort(
        new Error('Worktree deleted while ambient telemetry flush was active'),
      );
    }
  }

  private totalQueuedItemCount(): number {
    let total = 0;
    for (const entry of Array.from(this.pending.values())) {
      total += countPendingWorktreeItems(entry);
    }
    return total;
  }

  private reservedPendingQueueBytes(): number {
    let totalBytes = 0;
    for (const entry of Array.from(this.pending.values())) {
      totalBytes += reservedPendingWorktreeLineBytes(entry);
    }
    return totalBytes;
  }

  private enqueueAdmission<T>(task: () => Promise<T>): Promise<T> {
    const run = this.admissionChain.then(task, task);
    this.admissionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private syncedPrObservation(
    projectId: string,
    worktreeId: string,
    prKey: string,
    prUrl: string | undefined,
  ): PrObservation | undefined {
    const workspace = this.syncMap.workspaces[projectId];
    if (!workspace) return undefined;
    let best: PrObservation | undefined;
    const slotKey = this.syncMapWorktreeSlotKey(projectId, worktreeId);
    const worktree = workspace.worktrees[slotKey];
    if (worktree) {
      for (const target of Object.values(worktree.targets)) {
        const ref = target.pullRequests[prKey];
        if (ref?.state !== undefined && prUrlsCompatible(prUrl, ref.prUrl)) {
          best = newerPrObservation(best, ref);
        }
      }
    }
    if (prUrl && prUrl.length > 0) {
      for (const wt of Object.values(workspace.worktrees)) {
        for (const target of Object.values(wt.targets)) {
          for (const ref of Object.values(target.pullRequests)) {
            if (ref.prUrl === prUrl && ref.state !== undefined) {
              best = newerPrObservation(best, ref);
            }
          }
        }
      }
    }
    return best;
  }

  /**
   * Freshest already-acknowledged observation for a PR on `targetKey`,
   * matching `(repoId, prNumber)` in the current worktree slot (`syncTarget`)
   * and across slots in the same workspace (only when `prUrl` does not
   * conflict), plus exact `prUrl` across every workspace/worktree slot for the
   * same `targetKey`. Cloud adopts same-URL PR rows across worktrees within an
   * owner scope, so a synthetic reconciliation flush must not post an older
   * state than one already acknowledged under another worktree slot for
   * `targetKey`.
   */
  private syncedPrObservationForTarget(
    projectId: string,
    targetKey: string,
    syncTarget: SyncMapTarget | undefined,
    prKey: string,
    prUrl: string | undefined,
  ): PrObservation | undefined {
    let best: PrObservation | undefined;
    const sameSlot = syncTarget?.pullRequests?.[prKey];
    if (
      sameSlot?.state !== undefined &&
      prUrlsCompatible(prUrl, sameSlot.prUrl)
    ) {
      best = newerPrObservation(best, sameSlot);
    }
    const sameWorkspace = this.syncMap.workspaces[projectId];
    if (sameWorkspace) {
      for (const wt of Object.values(sameWorkspace.worktrees)) {
        const ref = wt.targets[targetKey]?.pullRequests[prKey];
        if (ref?.state !== undefined && prUrlsCompatible(prUrl, ref.prUrl)) {
          best = newerPrObservation(best, ref);
        }
      }
    }
    if (prUrl && prUrl.length > 0) {
      for (const workspace of Object.values(this.syncMap.workspaces)) {
        for (const wt of Object.values(workspace.worktrees)) {
          const target = wt.targets[targetKey];
          if (!target) continue;
          for (const ref of Object.values(target.pullRequests)) {
            if (ref.prUrl === prUrl && ref.state !== undefined) {
              best = newerPrObservation(best, ref);
            }
          }
        }
      }
    }
    return best;
  }

  /**
   * Stage a candidate mutation against a cloned `PendingWorktree` (or new
   * candidate) and verify the EXACT post-mutation serialized UTF-8 byte size
   * and distinct item count using the same encoder as `persistQueue()` BEFORE
   * committing to `this.pending`.
   */
  private tryAdmitPendingMutation(
    projectId: string,
    worktreeId: string,
    rawMeta: WorktreeMeta,
    targetOrganizationId: string | null,
    mutate: (candidate: PendingWorktree) => boolean,
    options: { readonly capturedPublishedWorktreeId?: string } = {},
  ): {
    readonly key: string;
    readonly candidate: PendingWorktree;
    readonly previous: PendingWorktree | undefined;
  } | null {
    if (!this.acceptingWrites || this.disposing || this.disposed) return null;
    if (this.isWorktreeDeleted(projectId, worktreeId)) return null;
    const existing = this.findPendingWorktree(projectId, worktreeId);
    if (!existing && this.pending.size >= MAX_PENDING_WORKTREES) {
      return null;
    }
    const meta = sanitizeWorktreeMeta(rawMeta);
    let candidate: PendingWorktree;
    if (existing) {
      candidate = clonePendingWorktree(existing);
      candidate.workspaceName = meta.workspaceName;
      candidate.workspaceType = meta.workspaceType;
      candidate.branchName = meta.branchName;
      candidate.status = meta.status;
      candidate.createdAt = meta.createdAt;
      const previous = candidate.metadata.get(
        pendingItemKey('metadata', targetOrganizationId),
      );
      queueItem(
        candidate.metadata,
        'metadata',
        { ...meta, dirty: previous?.value.dirty },
        targetOrganizationId,
        undefined,
        undefined,
        this.now,
      );
    } else {
      candidate = {
        projectId,
        worktreeId,
        publishedWorktreeId:
          options.capturedPublishedWorktreeId ??
          worktreePublishedId(projectId, worktreeId),
        turns: new Map(),
        plans: new Map(),
        pullRequests: new Map(),
        pipelineRuns: new Map(),
        summarySnapshots: new Map(),
        attention: new Map(),
        summaries: new Map(),
        metadata: new Map(),
        ...meta,
      };
      queueItem(
        candidate.metadata,
        'metadata',
        meta,
        targetOrganizationId,
        undefined,
        undefined,
        this.now,
      );
    }
    if (!mutate(candidate)) return null;

    const oldItems = existing ? countPendingWorktreeItems(existing) : 0;
    const newItems = countPendingWorktreeItems(candidate);
    if (
      this.totalQueuedItemCount() - oldItems + newItems >
      MAX_TOTAL_QUEUED_ITEMS
    ) {
      return null;
    }
    const oldBytes = existing ? reservedPendingWorktreeLineBytes(existing) : 0;
    const newBytes = reservedPendingWorktreeLineBytes(candidate);
    if (
      this.reservedPendingQueueBytes() - oldBytes + newBytes >
      MAX_QUEUE_BYTES
    ) {
      return null;
    }
    const key = existing
      ? pendingWorktreeKey(existing)
      : worktreeKey(projectId, worktreeId);
    this.pending.set(key, candidate);
    return { key, candidate, previous: existing };
  }

  private rollbackAdmittedPending(
    key: string,
    candidate: PendingWorktree,
    previous: PendingWorktree | undefined,
  ): void {
    if (this.pending.get(key) !== candidate) return;
    if (previous !== undefined) {
      this.pending.set(key, previous);
    } else {
      this.pending.delete(key);
    }
  }

  private async persistAdmittedOrRollback(admitted: {
    readonly key: string;
    readonly candidate: PendingWorktree;
    readonly previous: PendingWorktree | undefined;
  }): Promise<void> {
    try {
      await this.persistQueue();
    } catch (error) {
      this.rollbackAdmittedPending(
        admitted.key,
        admitted.candidate,
        admitted.previous,
      );
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Public operations (called by the daemon module handlers)
  // -------------------------------------------------------------------------

  private async admitWorktreeMetadataRefreshLocked(
    projectId: string,
    worktreeId: string,
    sanitizedMeta: WorktreeMeta,
    organizationId: string | null,
  ): Promise<string | null> {
    const admitted = this.tryAdmitPendingMutation(
      projectId,
      worktreeId,
      sanitizedMeta,
      organizationId,
      (candidate) => {
        queueItem(
          candidate.metadata,
          'metadata',
          { ...sanitizedMeta, dirty: true },
          organizationId,
          undefined,
          undefined,
          this.now,
        );
        return true;
      },
    );
    if (!admitted) return null;
    await this.persistAdmittedOrRollback(admitted);
    return admitted.key;
  }

  recordUserActivity(
    projectId: string,
    worktreeId: string,
    at?: string,
  ): Promise<boolean> {
    return this.trackMutation(async () => {
      await this.ensureStarted();
      if (
        !this.acceptingWrites ||
        this.disposing ||
        this.disposed ||
        projectId.length === 0 ||
        worktreeId.length === 0 ||
        this.isWorktreeDeleted(projectId, worktreeId)
      ) {
        return false;
      }
      await this.queueReady;
      if (!this.queueHydrated || !this.acceptingWrites || this.disposing) {
        return false;
      }
      if (
        !(await worktreeExistsInDataRoot(this.dataRoot, projectId, worktreeId))
      ) {
        return false;
      }
      const timestamp = at ?? new Date(this.now()).toISOString();
      const sharing = await this.effectiveSharingForWork(projectId, worktreeId);
      if (!sharing || sharing.metadata === 'off') return false;
      const meta = await this.resolveWorktreeMeta(projectId, worktreeId);
      if (!meta) return false;
      const sanitizedMeta = sanitizeWorktreeMeta(meta);
      const key = worktreeKey(projectId, worktreeId);
      return this.enqueueAdmission(async () => {
        if (
          !this.acceptingWrites ||
          this.disposing ||
          this.disposed ||
          this.isWorktreeDeleted(projectId, worktreeId)
        ) {
          return false;
        }
        const existing = this.userActivity.get(key);
        if (existing !== undefined && existing >= timestamp) return false;
        const admittedKey = await this.admitWorktreeMetadataRefreshLocked(
          projectId,
          worktreeId,
          sanitizedMeta,
          OWNER_ROUTED,
        ).catch(() => null);
        if (admittedKey === null) return false;
        this.setUserActivity(key, timestamp);
        this.scheduleFlush(admittedKey);
        return true;
      });
    });
  }

  refreshWorktreeMetadata(
    projectId: string,
    worktreeId: string,
    targetOrganizationId?: string | null,
  ): Promise<boolean> {
    return this.trackMutation(async () => {
      await this.ensureStarted();
      const organizationId = targetOrganizationId ?? OWNER_ROUTED;
      if (
        !this.acceptingWrites ||
        this.disposing ||
        this.disposed ||
        this.isWorktreeDeleted(projectId, worktreeId)
      ) {
        return false;
      }
      await this.queueReady;
      if (!this.queueHydrated || !this.acceptingWrites || this.disposing) {
        return false;
      }
      if (
        !(await worktreeExistsInDataRoot(this.dataRoot, projectId, worktreeId))
      ) {
        return false;
      }
      const sharing = await this.effectiveSharingForWork(projectId, worktreeId);
      if (!sharing || sharing.metadata === 'off') return false;
      const meta = await this.resolveWorktreeMeta(projectId, worktreeId);
      if (!meta) return false;
      const sanitizedMeta = sanitizeWorktreeMeta(meta);
      return this.enqueueAdmission(async () => {
        const admittedKey = await this.admitWorktreeMetadataRefreshLocked(
          projectId,
          worktreeId,
          sanitizedMeta,
          organizationId,
        );
        if (admittedKey === null) return false;
        this.scheduleFlush(admittedKey);
        return true;
      });
    });
  }

  recordAttention(input: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly state: TelemetryAttentionState;
    readonly reason: TelemetryAttentionReason;
    readonly since?: string;
    readonly detail?: string;
  }): Promise<boolean> {
    return this.trackMutation(async () => {
      await this.ensureStarted();
      if (
        !this.acceptingWrites ||
        this.disposing ||
        this.disposed ||
        this.isWorktreeDeleted(input.projectId, input.worktreeId)
      ) {
        return false;
      }
      await this.queueReady;
      if (
        !this.queueHydrated ||
        !this.acceptingWrites ||
        this.disposing ||
        input.chatId.length === 0
      ) {
        return false;
      }
      if (
        !(await worktreeExistsInDataRoot(
          this.dataRoot,
          input.projectId,
          input.worktreeId,
        ))
      ) {
        return false;
      }
      const sharing = await this.effectiveSharingForWork(
        input.projectId,
        input.worktreeId,
      );
      if (!sharing || sharing.metadata === 'off') return false;
      const meta = await this.resolveWorktreeMeta(
        input.projectId,
        input.worktreeId,
      );
      if (!meta) return false;
      const clampedChatId = clampId(
        input.chatId,
        MAX_TELEMETRY_CLIENT_ID_LENGTH,
      );
      const detail =
        input.state === 'clear'
          ? undefined
          : buildTelemetryAttentionDetail(input.detail);
      const attentionValue: PendingAttention = {
        clientChatId: clampedChatId,
        state: input.state,
        reason: input.reason,
        since: input.since ?? new Date(this.now()).toISOString(),
        ...(detail !== undefined ? { detail } : {}),
      };
      return this.enqueueAdmission(async () => {
        const admitted = this.tryAdmitPendingMutation(
          input.projectId,
          input.worktreeId,
          meta,
          OWNER_ROUTED,
          (candidate) => {
            queueItem(
              candidate.attention,
              clampedChatId,
              attentionValue,
              OWNER_ROUTED,
              undefined,
              undefined,
              this.now,
            );
            return true;
          },
        );
        if (!admitted) return false;
        await this.persistAdmittedOrRollback(admitted);
        this.scheduleFlush(admitted.key);
        return true;
      });
    });
  }

  ingestEvent(
    params: CoreConfigTelemetrySyncIngestEventParams,
  ): Promise<boolean> {
    if (params.kind === 'hostContext') {
      if (!this.acceptingWrites || this.disposing || this.disposed) {
        return Promise.resolve(false);
      }
      if (params.relayDeviceId !== undefined) {
        this.relayDeviceId = params.relayDeviceId;
      }
      if (params.notificationProducerId !== undefined) {
        this.notificationProducerId = params.notificationProducerId;
      }
      return Promise.resolve(true);
    }
    return this.trackMutation(async () => {
      await this.ensureStarted();
      if (!this.acceptingWrites || this.disposing || this.disposed) {
        return false;
      }
      await this.queueReady;
      if (!this.queueHydrated || !this.acceptingWrites || this.disposing) {
        return false;
      }
      if (this.isWorktreeDeleted(params.projectId, params.worktreeId)) {
        return false;
      }

      if (params.kind === 'turn') {
        if (
          !(await worktreeExistsInDataRoot(
            this.dataRoot,
            params.projectId,
            params.worktreeId,
          ))
        ) {
          return false;
        }
        const sharing = await this.effectiveSharingForWork(
          params.projectId,
          params.worktreeId,
        );
        if (!sharing || sharing.metadata === 'off') return false;
        const meta = await this.resolveWorktreeMeta(
          params.projectId,
          params.worktreeId,
        );
        if (!meta) return false;
        const isWorkflow =
          params.isWorkflowTranscript === true ||
          isWorkflowAuditTranscriptLike({
            eventType: params.turn.eventType,
            projectId: params.projectId,
            id: params.turn.clientTurnId,
          });
        const sanitizedTurn = sanitizeTurnPayload(
          params.turn,
          params.projectId,
        );
        const payload: TelemetryTurnPayload =
          isWorkflow || sharing.transcripts === 'off'
            ? stripTurnBody(sanitizedTurn)
            : sanitizedTurn;
        const memoryPolicy = await resolveLocalMemoryPolicyFromDataRoot(
          this.dataRoot,
          { projectId: params.projectId, worktreeId: params.worktreeId },
        );
        const memoryExcluded =
          params.memoryExcluded === true ||
          memoryPolicy.kind === 'blocked' ||
          (memoryPolicy.kind === 'scoped' && memoryPolicy.privateMemory);
        return this.enqueueAdmission(async () => {
          const admitted = this.tryAdmitPendingMutation(
            params.projectId,
            params.worktreeId,
            meta,
            OWNER_ROUTED,
            (candidate) => {
              queueItem(
                candidate.turns,
                payload.clientTurnId,
                payload,
                OWNER_ROUTED,
                memoryExcluded,
                params.capturedAt,
                this.now,
              );
              return true;
            },
          );
          if (!admitted) return false;
          await this.persistAdmittedOrRollback(admitted);
          this.scheduleFlush(admitted.key);
          return true;
        });
      }

      if (params.kind === 'plan') {
        const currentWorktreeId = worktreeIdForSavedReference(
          params.projectId,
          params.worktreeId,
        );
        if (
          !(await worktreeExistsInDataRoot(
            this.dataRoot,
            params.projectId,
            currentWorktreeId,
          ))
        ) {
          return false;
        }
        const sharing = await this.effectiveSharingForWork(
          params.projectId,
          currentWorktreeId,
        );
        if (!sharing || sharing.plans === 'off') return false;
        const meta = await this.resolveWorktreeMeta(
          params.projectId,
          currentWorktreeId,
        );
        if (!meta) return false;
        const payload = sanitizePlanPayload(params.plan, params.projectId);
        return this.enqueueAdmission(async () => {
          const admitted = this.tryAdmitPendingMutation(
            params.projectId,
            currentWorktreeId,
            meta,
            OWNER_ROUTED,
            (candidate) => {
              queueItem(
                candidate.plans,
                payload.clientPlanId,
                payload,
                OWNER_ROUTED,
                undefined,
                params.capturedAt,
                this.now,
              );
              return true;
            },
          );
          if (!admitted) return false;
          await this.persistAdmittedOrRollback(admitted);
          this.scheduleFlush(admitted.key);
          return true;
        });
      }

      if (params.kind === 'summary') {
        if (
          !(await worktreeExistsInDataRoot(
            this.dataRoot,
            params.projectId,
            params.worktreeId,
          ))
        ) {
          return false;
        }
        const sharing = await this.effectiveSharingForWork(
          params.projectId,
          params.worktreeId,
        );
        if (!sharing || sharing.summaries === 'off') return false;
        const meta = await this.resolveWorktreeMeta(
          params.projectId,
          params.worktreeId,
        );
        if (!meta) return false;
        const scrubbedSummary = sanitizeSummaryText(
          params.summary,
          params.projectId,
        );
        const scrubbedSnapshot = params.snapshot
          ? {
              ...params.snapshot,
              summary: sanitizeSummaryText(
                params.snapshot.summary,
                params.projectId,
              ),
              clientSnapshotId: clampId(
                params.snapshot.clientSnapshotId,
                MAX_TELEMETRY_CLIENT_ID_LENGTH,
              ),
            }
          : undefined;
        return this.enqueueAdmission(async () => {
          const incomingSummaryTime =
            params.capturedAt ?? params.snapshot?.generatedAt;
          const admitted = this.tryAdmitPendingMutation(
            params.projectId,
            params.worktreeId,
            meta,
            OWNER_ROUTED,
            (candidate) => {
              const existingSummary = candidate.summaries.get(
                pendingItemKey('summary', OWNER_ROUTED),
              );
              const skipCurrentSummary = isIsoOlder(
                incomingSummaryTime,
                existingSummary?.capturedAt,
              );
              if (!skipCurrentSummary) {
                queueItem(
                  candidate.summaries,
                  'summary',
                  scrubbedSummary,
                  OWNER_ROUTED,
                  undefined,
                  incomingSummaryTime,
                  this.now,
                  true,
                );
              }
              if (scrubbedSnapshot) {
                queueItem(
                  candidate.summarySnapshots,
                  scrubbedSnapshot.clientSnapshotId,
                  scrubbedSnapshot,
                  OWNER_ROUTED,
                  undefined,
                  scrubbedSnapshot.generatedAt,
                  this.now,
                );
              }
              return !skipCurrentSummary || scrubbedSnapshot !== undefined;
            },
          );
          if (!admitted) return false;
          await this.persistAdmittedOrRollback(admitted);
          this.scheduleFlush(admitted.key);
          return true;
        });
      }

      if (params.kind === 'pullRequests') {
        if (
          !(await worktreeExistsInDataRoot(
            this.dataRoot,
            params.projectId,
            params.worktreeId,
          ))
        ) {
          return false;
        }
        const sharing = await this.effectiveSharingForWork(
          params.projectId,
          params.worktreeId,
        );
        if (!sharing || sharing.metadata === 'off') return false;
        if (params.pullRequests.length === 0) return false;
        const meta = await this.resolveWorktreeMeta(
          params.projectId,
          params.worktreeId,
        );
        if (!meta) return false;
        const sanitizedPayloads = params.pullRequests.map(
          sanitizePullRequestPayload,
        );
        const ownerKeys = worktreeSavedReferences(
          params.projectId,
          params.worktreeId,
        ).map((savedWorktreeId) =>
          worktreeKey(params.projectId, savedWorktreeId),
        );
        return this.enqueueAdmission(async () => {
          const existingPending = this.findPendingWorktree(
            params.projectId,
            params.worktreeId,
          );
          const claimable = sanitizedPayloads.filter((payload) => {
            if (payload.prUrl && payload.prUrl.length > 0) {
              const existingOwner = this.claimedPullRequests.get(payload.prUrl);
              if (
                existingOwner !== undefined &&
                !ownerKeys.includes(existingOwner)
              ) {
                return false;
              }
            }
            const prKey = pullRequestKey(payload.repoId, payload.prNumber);
            const existingQueued = existingPending?.pullRequests.get(
              pendingItemKey(prKey, OWNER_ROUTED),
            )?.value;
            const synced = this.syncedPrObservation(
              params.projectId,
              params.worktreeId,
              prKey,
              payload.prUrl,
            );
            return !isPullRequestObservationStale(
              payload,
              existingQueued,
              synced,
            );
          });
          if (claimable.length === 0) return false;
          const admitted = this.tryAdmitPendingMutation(
            params.projectId,
            params.worktreeId,
            meta,
            OWNER_ROUTED,
            (candidate) => {
              for (const payload of claimable) {
                queueItem(
                  candidate.pullRequests,
                  pullRequestKey(payload.repoId, payload.prNumber),
                  payload,
                  OWNER_ROUTED,
                  undefined,
                  payload.openedAt ?? '1970-01-01T00:00:00.000Z',
                  this.now,
                );
              }
              return true;
            },
          );
          if (!admitted) return false;
          await this.persistAdmittedOrRollback(admitted);
          // Mutate claimedPullRequests ONLY after durable persistence succeeds.
          for (const payload of claimable) {
            if (
              payload.prUrl &&
              payload.prUrl.length > 0 &&
              !this.claimedPullRequests.has(payload.prUrl)
            ) {
              this.claimPullRequest(payload.prUrl, ownerKeys);
            }
          }
          this.scheduleFlush(admitted.key);
          return true;
        });
      }

      // kind === 'pipelineRun'
      if (
        !(await worktreeExistsInDataRoot(
          this.dataRoot,
          params.projectId,
          params.worktreeId,
        ))
      ) {
        return false;
      }
      const sharing = await this.effectiveSharingForWork(
        params.projectId,
        params.worktreeId,
      );
      if (!sharing || sharing.metadata === 'off') return false;
      const meta = await this.resolveWorktreeMeta(
        params.projectId,
        params.worktreeId,
      );
      if (!meta) return false;
      const payload = sanitizePipelineRunPayload(params.pipelineRun);
      return this.enqueueAdmission(async () => {
        const admitted = this.tryAdmitPendingMutation(
          params.projectId,
          params.worktreeId,
          meta,
          OWNER_ROUTED,
          (candidate) => {
            queueItem(
              candidate.pipelineRuns,
              payload.clientPipelineRunId,
              payload,
              OWNER_ROUTED,
              undefined,
              params.capturedAt,
              this.now,
            );
            return true;
          },
        );
        if (!admitted) return false;
        await this.persistAdmittedOrRollback(admitted);
        this.scheduleFlush(admitted.key);
        return true;
      });
    });
  }

  // -------------------------------------------------------------------------
  // PR Reconciliation support (daemon stays sole writer of sync-map/queue)
  // -------------------------------------------------------------------------

  async getReconcileState(projectId?: string): Promise<{
    syncedKeysByProject: Record<string, string[]>;
    syncedUrls: string[];
    syncedStates: Array<{ url: string; state: PrStateValue | null }>;
  }> {
    await this.ensureStarted();
    await this.queueReady;
    const syncedKeysByProject: Record<string, string[]> = {};
    const projectIds = projectId
      ? [projectId]
      : Array.from(
          new Set([
            ...Object.keys(this.syncMap.workspaces),
            ...Array.from(this.pending.values()).map((e) => e.projectId),
          ]),
        );
    for (const id of projectIds) {
      syncedKeysByProject[id] = Array.from(this.getSyncedPullRequestKeys(id));
    }
    const statesMap = await this.getSyncedPullRequestStates();
    const syncedStates: Array<{ url: string; state: PrStateValue | null }> = [];
    for (const [url, state] of Array.from(statesMap)) {
      syncedStates.push({ url, state });
    }
    return {
      syncedKeysByProject,
      syncedUrls: Array.from(this.claimedPullRequests.keys()),
      syncedStates,
    };
  }

  getSyncedPullRequestKeys(projectId: string): ReadonlySet<string> {
    const keys = new Set<string>();
    const workspace = this.syncMap.workspaces[projectId];
    if (workspace) {
      for (const worktree of Object.values(workspace.worktrees)) {
        for (const target of Object.values(worktree.targets)) {
          for (const key of Object.keys(target.pullRequests)) {
            keys.add(key);
          }
        }
      }
    }
    for (const entry of Array.from(this.pending.values())) {
      if (entry.projectId !== projectId) continue;
      for (const item of Array.from(entry.pullRequests.values())) {
        keys.add(item.id);
      }
    }
    return keys;
  }

  private async ownerRouteTargets(
    projectId: string,
    worktreeId: string,
    ownerCache: Map<string, Promise<WorkOwnerOrganization>>,
  ): Promise<{
    reaches: (targetKey: string) => boolean;
    pendingKeys: string[];
  } | null> {
    const owner = await this.governingOrgFor(projectId, worktreeId, ownerCache);
    if (owner.kind === 'unknown') return null;
    const governingOrg =
      owner.kind === 'organization' ? owner.organizationId : null;
    if (governingOrg !== null && !this.enforcementAvailable) return null;
    const enforcement = enforcementForOrganization(
      this.enforcementByOrganization,
      governingOrg,
    );
    if (enforcement.prohibited.metadata) return null;
    const scope = mapVisibilityToShareScope(
      this.effectiveSharingFor(governingOrg).metadata,
    );
    if (scope === null) return null;
    const target = resolveTelemetryDeliveryTarget({
      preferredScope: scope,
      ownerOrganizationId: governingOrg,
      explicitOrganizationId: null,
    });
    if (target.scope === 'private') {
      return { reaches: (key) => key === 'private', pendingKeys: ['private'] };
    }
    if (target.scope === 'organization') {
      const key = `org:${target.organizationId ?? ''}`;
      return { reaches: (candidate) => candidate === key, pendingKeys: [key] };
    }
    const resolution = await this.resolveScopeTargets(
      'team',
      target.organizationId,
    );
    if (resolution.kind !== 'targets') return null;
    const keys = resolution.targets.map((candidate) =>
      scopeTargetKey(candidate),
    );
    const reachable = new Set(keys);
    return { reaches: (key) => reachable.has(key), pendingKeys: keys };
  }

  private async recordedPullRequestTargets(
    ownerCache: Map<string, Promise<WorkOwnerOrganization>>,
  ): Promise<Map<string, Map<string, PrObservation | undefined>>> {
    const byUrl = new Map<string, Map<string, PrObservation | undefined>>();
    const note = (
      prUrl: string | undefined,
      targetKey: string,
      observation: PrObservation,
    ): void => {
      if (!prUrl) return;
      const targets =
        byUrl.get(prUrl) ?? new Map<string, PrObservation | undefined>();
      const current = targets.get(targetKey);
      targets.set(
        targetKey,
        observation.state === undefined
          ? current
          : newerPrObservation(current, observation),
      );
      byUrl.set(prUrl, targets);
    };
    for (const [projectId, workspace] of Object.entries(
      this.syncMap.workspaces,
    )) {
      for (const [worktreeId, worktree] of Object.entries(
        workspace.worktrees,
      )) {
        const route = await this.ownerRouteTargets(
          projectId,
          worktreeId,
          ownerCache,
        );
        if (!route) continue;
        for (const [targetKey, target] of Object.entries(worktree.targets)) {
          if (!route.reaches(targetKey)) continue;
          for (const ref of Object.values(target.pullRequests)) {
            note(ref.prUrl, targetKey, ref);
          }
        }
      }
    }
    for (const entry of Array.from(this.pending.values())) {
      if (entry.pullRequests.size === 0) continue;
      const route = await this.ownerRouteTargets(
        entry.projectId,
        worktreeIdForSavedReference(entry.projectId, entry.worktreeId),
        ownerCache,
      );
      if (!route) continue;
      for (const item of Array.from(entry.pullRequests.values())) {
        if (item.targetOrganizationId !== OWNER_ROUTED) continue;
        for (const key of route.pendingKeys) {
          note(item.value.prUrl, key, item.value);
        }
      }
    }
    return byUrl;
  }

  private async getSyncedPullRequestStates(): Promise<
    ReadonlyMap<string, PrStateValue>
  > {
    const states = new Map<string, PrStateValue>();
    const recorded = await this.recordedPullRequestTargets(new Map());
    for (const [prUrl, targets] of Array.from(recorded)) {
      // Report a state only when every reachable target holds the same one.
      // Targets that disagree are reported unknown, so the sweep offers
      // GitHub's current state and `enqueueReconciledPullRequests` decides
      // per target by freshness; picking one target's state by rank would hide
      // the targets that are behind it.
      let agreed: PrStateValue | undefined;
      let unknown = false;
      for (const observation of Array.from(targets.values())) {
        const state = observation?.state;
        if (state === undefined || (agreed !== undefined && state !== agreed)) {
          unknown = true;
          break;
        }
        agreed = state;
      }
      if (!unknown && agreed !== undefined) {
        states.set(prUrl, agreed);
      }
    }
    for (const prUrl of Array.from(this.claimedPullRequests.keys())) {
      if (!recorded.has(prUrl)) states.set(prUrl, 'merged');
    }
    return states;
  }

  enqueueReconciledPullRequests(
    projectId: string,
    payloads: TelemetryPullRequestPayload[],
    options: { readonly stateUpdate?: boolean } = {},
  ): Promise<{ enqueued: number; acceptedUrls: string[] }> {
    return this.trackMutation(async () => {
      await this.ensureStarted();
      if (
        !this.acceptingWrites ||
        this.disposing ||
        this.disposed ||
        payloads.length === 0
      ) {
        return { enqueued: 0, acceptedUrls: [] };
      }
      await this.queueReady;
      if (!this.queueHydrated || !this.acceptingWrites || this.disposing) {
        return { enqueued: 0, acceptedUrls: [] };
      }
      const sharing = await this.effectiveSharingForWork(
        projectId,
        PR_RECONCILIATION_WORKTREE_ID,
      );
      if (!sharing || sharing.metadata === 'off') {
        return { enqueued: 0, acceptedUrls: [] };
      }
      const accepted = payloads
        .map(sanitizePullRequestPayload)
        .filter((payload) => payload.prUrl.length > 0);
      if (accepted.length === 0) return { enqueued: 0, acceptedUrls: [] };
      const meta = await this.resolveWorktreeMeta(
        projectId,
        PR_RECONCILIATION_WORKTREE_ID,
      );
      if (!meta) return { enqueued: 0, acceptedUrls: [] };
      const ownerKey = worktreeKey(projectId, PR_RECONCILIATION_WORKTREE_ID);
      return this.enqueueAdmission(async () => {
        let payloadsToAdmit = accepted;
        if (options.stateUpdate === true) {
          const ownerCache = new Map<string, Promise<WorkOwnerOrganization>>();
          const route = await this.ownerRouteTargets(
            projectId,
            PR_RECONCILIATION_WORKTREE_ID,
            ownerCache,
          );
          if (!route) return { enqueued: 0, acceptedUrls: [] };
          const recorded = await this.recordedPullRequestTargets(ownerCache);
          payloadsToAdmit = accepted.filter((payload) =>
            Array.from(recorded.get(payload.prUrl) ?? []).some(
              ([targetKey, recordedObservation]) =>
                route.reaches(targetKey) &&
                prObservationAdvances(payload, recordedObservation),
            ),
          );
          if (payloadsToAdmit.length === 0) {
            return { enqueued: 0, acceptedUrls: [] };
          }
        }
        const initialPrevious = this.findPendingWorktree(
          projectId,
          PR_RECONCILIATION_WORKTREE_ID,
        );
        const acceptedUrls: string[] = [];
        const urlsToClaim: string[] = [];
        let lastCommitted: {
          readonly key: string;
          readonly candidate: PendingWorktree;
        } | null = null;
        for (const payload of payloadsToAdmit) {
          if (options.stateUpdate !== true) {
            const existingOwner = this.claimedPullRequests.get(payload.prUrl);
            if (existingOwner !== undefined && existingOwner !== ownerKey) {
              continue;
            }
          }
          const admitted = this.tryAdmitPendingMutation(
            projectId,
            PR_RECONCILIATION_WORKTREE_ID,
            meta,
            OWNER_ROUTED,
            (candidate) => {
              const prKey = pullRequestKey(payload.repoId, payload.prNumber);
              const existingQueued = candidate.pullRequests.get(
                pendingItemKey(prKey, OWNER_ROUTED),
              )?.value;
              if (
                existingQueued !== undefined &&
                isPrObservationOlder(payload, existingQueued, false)
              ) {
                return false;
              }
              queueItem(
                candidate.pullRequests,
                prKey,
                payload,
                OWNER_ROUTED,
                undefined,
                payload.openedAt ?? '1970-01-01T00:00:00.000Z',
                this.now,
              );
              return true;
            },
          );
          if (!admitted) continue;
          lastCommitted = { key: admitted.key, candidate: admitted.candidate };
          if (
            options.stateUpdate !== true &&
            !this.claimedPullRequests.has(payload.prUrl)
          ) {
            urlsToClaim.push(payload.prUrl);
          }
          acceptedUrls.push(payload.prUrl);
        }
        if (!lastCommitted || acceptedUrls.length === 0) {
          return { enqueued: 0, acceptedUrls: [] };
        }
        try {
          await this.persistQueue();
        } catch (error) {
          this.rollbackAdmittedPending(
            lastCommitted.key,
            lastCommitted.candidate,
            initialPrevious,
          );
          throw error;
        }
        for (const url of urlsToClaim) {
          this.claimPullRequest(url, [ownerKey]);
        }
        this.scheduleFlush(lastCommitted.key);
        return { enqueued: acceptedUrls.length, acceptedUrls };
      });
    });
  }

  private rehydrateClaimsFromSyncMap(): void {
    for (const [projectId, workspace] of Object.entries(
      this.syncMap.workspaces,
    )) {
      for (const [worktreeId, worktree] of Object.entries(
        workspace.worktrees,
      )) {
        const ownerKey = worktreeKey(projectId, worktreeId);
        for (const target of Object.values(worktree.targets)) {
          for (const ref of Object.values(target.pullRequests)) {
            if (ref.prUrl && !this.claimedPullRequests.has(ref.prUrl)) {
              this.claimedPullRequests.set(ref.prUrl, ownerKey);
            }
          }
        }
      }
    }
  }

  private claimPullRequest(
    prUrl: string | undefined,
    ownerKeys: readonly string[],
  ): boolean {
    if (!prUrl || prUrl.length === 0) return true;
    const existing = this.claimedPullRequests.get(prUrl);
    if (existing !== undefined) return ownerKeys.includes(existing);
    const ownerKey = ownerKeys[0];
    if (ownerKey === undefined) return false;
    this.claimedPullRequests.set(prUrl, ownerKey);
    return true;
  }

  // -------------------------------------------------------------------------
  // Flush / upload
  // -------------------------------------------------------------------------

  private retryDelayMs(key: string): number {
    const rejections = this.pending.get(key)?.consecutiveServerRejections ?? 0;
    if (rejections <= 0) return this.debounceMs;
    const index = Math.min(
      rejections - 1,
      TELEMETRY_SYNC_RETRY_DELAYS_MS.length - 1,
    );
    return TELEMETRY_SYNC_RETRY_DELAYS_MS[index] ?? this.debounceMs;
  }

  private scheduleFlush(key: string): void {
    this.emitRawStatus();
    if (!this.allowsAutomaticUploads()) return;
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      void this.flushWorktreeByKey(key).catch(() => undefined);
    }, this.retryDelayMs(key));
    timer.unref?.();
    this.debounceTimers.set(key, timer);
  }

  private schedulePendingFlushes(): void {
    if (!this.allowsAutomaticUploads()) return;
    for (const key of Array.from(this.pending.keys())) {
      this.scheduleFlush(key);
    }
  }

  async flushAll(
    options: {
      readonly userInitiated?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    await this.ensureStarted();
    await this.queueReady;
    const userInitiated = options.userInitiated === true;
    if (
      userInitiated &&
      this.serverProhibitedScopes.size > 0 &&
      this.cloudAccount &&
      !options.signal?.aborted &&
      !this.disposing &&
      !this.disposed
    ) {
      const refresher = this.cloudAccount.refresher;
      const signal = options.signal;
      const reprobe = this.enqueuePolicyRefresh(
        this.policyRefreshGeneration,
        'telemetry-sync-policy-reprobe',
        {
          ...(signal ? { signal } : {}),
          reprobeServerPolicy: () =>
            signal?.aborted
              ? Promise.resolve(false)
              : refresher
                  .refresh(signal)
                  .then((result) => result.outcome === 'applied'),
        },
      ).catch(() => undefined);
      if (signal) {
        await new Promise<void>((resolve) => {
          const onAbort = (): void => resolve();
          signal.addEventListener('abort', onAbort, { once: true });
          void reprobe.finally(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      } else {
        await reprobe;
      }
    }
    const keys = Array.from(this.pending.keys());
    const rejections: unknown[] = [];
    for (const key of keys) {
      if (options.signal?.aborted || this.disposing || this.disposed) break;
      const timer = this.debounceTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        this.debounceTimers.delete(key);
      }
      try {
        await this.flushWorktreeByKey(key, userInitiated, options.signal);
      } catch (error) {
        rejections.push(error);
      }
      if (
        !this.disposing &&
        !this.disposed &&
        this.pending.has(key) &&
        !this.debounceTimers.has(key)
      ) {
        this.scheduleFlush(key);
      }
    }
    if (rejections.length > 0) throw rejections[0];
  }

  async flushWorktreeNow(
    projectId: string,
    worktreeId: string,
    signal?: AbortSignal,
    allowDeletedFinalDrain = false,
  ): Promise<void> {
    await this.ensureStarted();
    await this.queueReady;
    const savedWorktreeIds = new Set(
      worktreeSavedReferences(projectId, worktreeId),
    );
    for (const [key, entry] of Array.from(this.pending.entries())) {
      if (signal?.aborted) break;
      if (
        entry.projectId !== projectId ||
        !savedWorktreeIds.has(entry.worktreeId)
      ) {
        continue;
      }
      const timer = this.debounceTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        this.debounceTimers.delete(key);
      }
      await this.flushWorktreeByKey(key, false, signal, allowDeletedFinalDrain);
    }
  }

  private syncMapWorktreeSlotKey(
    projectId: string,
    currentWorktreeId: string,
  ): string {
    const worktrees = this.syncMap.workspaces[projectId]?.worktrees;
    const savedReferences = worktreeSavedReferences(
      projectId,
      currentWorktreeId,
    );
    return (
      savedReferences.find(
        (savedWorktreeId) => worktrees?.[savedWorktreeId] !== undefined,
      ) ?? currentWorktreeId
    );
  }

  drainWorktreeForDeletion(
    projectId: string,
    worktreeId: string,
    optionsOrSignal?:
      | AbortSignal
      | { readonly signal?: AbortSignal; readonly fenceOnly?: boolean },
  ): Promise<void> {
    const signal =
      optionsOrSignal && 'aborted' in optionsOrSignal
        ? optionsOrSignal
        : optionsOrSignal?.signal;
    const fenceOnly =
      optionsOrSignal && !('aborted' in optionsOrSignal)
        ? optionsOrSignal.fenceOnly === true
        : false;
    return this.trackMutation(async () => {
      await this.ensureStarted();
      await this.queueReady;
      if (
        !this.syncMapHydrated ||
        !this.queueHydrated ||
        !this.acceptingWrites ||
        this.disposing ||
        this.disposed
      ) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.config.invalidState',
          message: 'Telemetry sync is not hydrated or is shutting down.',
          retry: { kind: 'never' },
        });
      }
      const savedWorktreeIds = new Set(
        worktreeSavedReferences(projectId, worktreeId),
      );
      const drainKeys = Array.from(
        new Set([worktreeId, ...Array.from(savedWorktreeIds)]),
        (ref) => worktreeKey(projectId, ref),
      );
      for (const drainKey of drainKeys) {
        this.deletionsInFlight.set(
          drainKey,
          (this.deletionsInFlight.get(drainKey) ?? 0) + 1,
        );
      }
      try {
        await this.drainWorktreeForDeletionLocked(
          projectId,
          worktreeId,
          savedWorktreeIds,
          drainKeys,
          signal,
          fenceOnly,
        );
      } finally {
        for (const drainKey of drainKeys) {
          const count = (this.deletionsInFlight.get(drainKey) ?? 1) - 1;
          if (count > 0) {
            this.deletionsInFlight.set(drainKey, count);
          } else {
            this.deletionsInFlight.delete(drainKey);
          }
        }
      }
    });
  }

  private hasPendingForWorktree(
    projectId: string,
    savedWorktreeIds: ReadonlySet<string>,
  ): boolean {
    for (const entry of Array.from(this.pending.values())) {
      if (
        entry.projectId === projectId &&
        savedWorktreeIds.has(entry.worktreeId)
      ) {
        return true;
      }
    }
    return false;
  }

  private isDeletionInFlight(projectId: string, worktreeId: string): boolean {
    for (const ref of [
      worktreeId,
      ...worktreeSavedReferences(projectId, worktreeId),
    ]) {
      if (this.deletionsInFlight.has(worktreeKey(projectId, ref))) return true;
    }
    return false;
  }

  private async drainWorktreeForDeletionLocked(
    projectId: string,
    worktreeId: string,
    savedWorktreeIds: ReadonlySet<string>,
    drainKeys: readonly string[],
    signal: AbortSignal | undefined,
    fenceOnly: boolean,
  ): Promise<void> {
    // Fence immediately in memory (aborting any in-flight ambient flush for
    // this worktree) AND persist the deletion tombstone to sync-map.json
    // BEFORE any network drain so a crash or failure can never upload an
    // unfenced worktree.
    this.markWorktreeDeleted(projectId, worktreeId);
    for (const [key, entry] of Array.from(this.pending.entries())) {
      if (
        entry.projectId === projectId &&
        savedWorktreeIds.has(entry.worktreeId)
      ) {
        const timer = this.debounceTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          this.debounceTimers.delete(key);
        }
      }
    }
    // Durable: the tombstone must survive a power loss before the final
    // drain POSTs, or a restart could resume uploading the worktree.
    await this.saveSyncMap({ durable: true });
    const failures: unknown[] = [];
    if (!fenceOnly) {
      const controller = new AbortController();
      const drainSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const record = { controller };
      for (const drainKey of drainKeys) {
        const records = this.activeFinalDrains.get(drainKey) ?? new Set();
        records.add(record);
        this.activeFinalDrains.set(drainKey, records);
      }
      try {
        for (
          let attempt = 0;
          attempt < MAX_DELETION_DRAIN_ATTEMPTS;
          attempt += 1
        ) {
          const revisionBefore = this.policyRevision;
          const clearRevisionBefore = this.serverProhibitedClearRevision;
          await attemptStep(failures, () =>
            this.flushWorktreeNow(projectId, worktreeId, drainSignal, true),
          );
          if (drainSignal.aborted || this.disposing || this.disposed) break;
          // A policy change (a 403 reprobe, an account change) interrupts the
          // drain before its remaining groups. Retry once the refresh lands
          // (each flush waits for it) so data the new policy still allows is
          // sent instead of being discarded by the cleanup below.
          if (
            !this.policyDirty &&
            this.policyRevision === revisionBefore &&
            this.serverProhibitedClearRevision === clearRevisionBefore
          ) {
            break;
          }
          if (!this.hasPendingForWorktree(projectId, savedWorktreeIds)) break;
        }
      } finally {
        for (const drainKey of drainKeys) {
          const records = this.activeFinalDrains.get(drainKey);
          records?.delete(record);
          if (records?.size === 0) this.activeFinalDrains.delete(drainKey);
        }
      }
    } else {
      // A fence supersedes every full drain still running for this worktree.
      // Aborting stops each before its next POST and keeps it from recording
      // a late response (see `doFlushWorktree`), so the fence need not wait
      // on the shared flush chain, where an unrelated slow POST could hold it
      // past the teardown budget.
      for (const drainKey of drainKeys) {
        for (const record of Array.from(
          this.activeFinalDrains.get(drainKey) ?? [],
        )) {
          if (!record.controller.signal.aborted) {
            record.controller.abort(
              new Error('Worktree deletion fenced while its drain was running'),
            );
          }
        }
      }
    }
    let removedPending = false;
    await this.enqueueAdmission(async () => {
      for (const [key, entry] of Array.from(this.pending.entries())) {
        if (
          entry.projectId !== projectId ||
          !savedWorktreeIds.has(entry.worktreeId)
        ) {
          continue;
        }
        removedPending = this.pending.delete(key) || removedPending;
        const timer = this.debounceTimers.get(key);
        if (timer) clearTimeout(timer);
        this.debounceTimers.delete(key);
        this.userActivity.delete(key);
      }
      if (removedPending) {
        this.releaseDiscardedUploadError();
        await attemptStep(failures, () => this.persistQueue());
        this.emitRawStatus();
      }
    });
    const workspace = this.syncMap.workspaces[projectId];
    const slotKey = this.syncMapWorktreeSlotKey(projectId, worktreeId);
    if (workspace && workspace.worktrees[slotKey]) {
      delete workspace.worktrees[slotKey];
    }
    await attemptStep(failures, () => this.saveSyncMap());
    throwStepFailures(failures);
  }

  private flushWorktreeByKey(
    key: string,
    userInitiated = false,
    signal?: AbortSignal,
    allowDeletedFinalDrain = false,
  ): Promise<void> {
    const run = this.flushChain.then(() =>
      this.doFlushWorktree(key, userInitiated, signal, allowDeletedFinalDrain),
    );
    this.flushChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async postTelemetryIngest(
    request: TelemetryIngestRequest,
    audienceKey: string,
    callerSignal?: AbortSignal,
    policySignal?: AbortSignal,
    deletionSignal?: AbortSignal,
  ): Promise<TelemetryIngestResponse> {
    if (!this.cloudAccount || !this.cloud) {
      throw new CloudUploadError('Cloud account custody unavailable');
    }
    const path = `/api/v1/${this.cloud.apiNamespace}/telemetry/ingest`;
    const signals: AbortSignal[] = [this.shutdownAbortController.signal];
    if (policySignal) signals.push(policySignal);
    if (deletionSignal) signals.push(deletionSignal);
    if (callerSignal) signals.push(callerSignal);
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const result = await this.cloudAccount.requests.request({
      audience: {
        operation: 'core.config.telemetrySync.syncNow',
        key: audienceKey,
      },
      method: 'POST',
      path,
      body: request,
      requireValidated401: true,
      signal,
    });
    if (result.kind === 'refused') {
      if (result.reason === 'rejected') {
        const fields = extractCloudErrorFields(result.body);
        throw new CloudUploadError(
          fields.message ?? 'Cloud session rejected (401)',
          { status: 401, serverCode: fields.code, serverScope: fields.scope },
        );
      }
      throw new CloudUploadError(
        `Cloud telemetry upload refused (${result.reason})`,
      );
    }
    if (result.status < 200 || result.status >= 300) {
      const fields = extractCloudErrorFields(result.body);
      throw new CloudUploadError(
        fields.message ?? `Cloud telemetry upload failed (${result.status})`,
        {
          status: result.status,
          serverCode: fields.code,
          serverScope: fields.scope,
        },
      );
    }
    return parseIngestResponse(result.body);
  }

  private async doFlushWorktree(
    key: string,
    userInitiated: boolean,
    callerSignal?: AbortSignal,
    allowDeletedFinalDrain = false,
  ): Promise<void> {
    const lapseConfirmation: LapseConfirmationCache = { confirmed: false };
    if (callerSignal?.aborted) {
      // `flushWorktreeNow` cleared this key's debounce timer before queueing
      // the flush. A superseded deletion drain leaves cleanup to the fence;
      // any other flush must reschedule so its queue is not stranded.
      if (
        !allowDeletedFinalDrain &&
        !this.disposing &&
        !this.disposed &&
        this.pending.has(key) &&
        !this.debounceTimers.has(key)
      ) {
        this.scheduleFlush(key);
      }
      return;
    }
    if (this.scrubbedQueueRewritePending) {
      // Serialize with admissions: `persistQueue` snapshots `pending` when its
      // write runs, so an unserialized rewrite could put a candidate on disk
      // that its own admission later rolls back.
      await this.enqueueAdmission(async () => {
        if (this.scrubbedQueueRewritePending) await this.rewriteScrubbedQueue();
      });
    }
    if (this.policyRefreshPromise !== null) {
      await this.policyRefreshPromise.catch(() => undefined);
    }
    if (
      this.policyDirty ||
      this.policyAbortController.signal.aborted ||
      this.disposing ||
      this.disposed ||
      this.isOff() ||
      !this.allowsAutomaticUploads()
    ) {
      return;
    }
    // Work on a shallow snapshot of the worktree's collections so concurrent
    // admissions that replace `this.pending.get(key)` are never overwritten or
    // erased when this flush completes. Take it on the admission chain: an
    // admission publishes its candidate before its queue write settles, and a
    // failed write rolls it back, so only a settled queue may be uploaded.
    const snapshot = await this.enqueueAdmission(
      (): Promise<PendingWorktree | null> => {
        const live = this.pending.get(key);
        return Promise.resolve(live ? clonePendingWorktree(live) : null);
      },
    );
    if (!snapshot) return;
    const entry = snapshot;
    const batchPolicyRevision = this.policyRevision;
    const batchAccount = this.currentProhibitedAccount();
    const batchPolicySignal = this.policyAbortController.signal;
    const currentWorktreeId = worktreeIdForSavedReference(
      entry.projectId,
      entry.worktreeId,
    );
    const deletionController = allowDeletedFinalDrain
      ? null
      : new AbortController();
    const ambientFlushRecord =
      deletionController !== null
        ? {
            projectId: entry.projectId,
            worktreeId: currentWorktreeId,
            controller: deletionController,
          }
        : null;
    if (ambientFlushRecord !== null) {
      this.activeAmbientFlush = ambientFlushRecord;
    }
    try {
      if (!allowDeletedFinalDrain) {
        const fenced = this.isWorktreeDeleted(
          entry.projectId,
          currentWorktreeId,
        );
        const presence = fenced
          ? 'missing'
          : currentWorktreeId === PR_RECONCILIATION_WORKTREE_ID
            ? 'exists'
            : await checkWorktreePresenceInDataRoot(
                this.dataRoot,
                entry.projectId,
                currentWorktreeId,
              );
        if (
          fenced &&
          this.isDeletionInFlight(entry.projectId, currentWorktreeId)
        ) {
          // The running deletion owns this worktree's final drain and queue
          // cleanup; erasing the entry here would drop the data it still has
          // to send.
          return;
        }
        if (!fenced && presence === 'unknown') {
          // Unreadable or oversized registry: keep the queued work intact
          // instead of mistaking a transient read failure for deletion.
          return;
        }
        if (fenced || presence === 'missing') {
          await this.enqueueAdmission(async () => {
            this.pending.delete(key);
            this.userActivity.delete(key);
            this.userActivity.delete(
              worktreeKey(entry.projectId, currentWorktreeId),
            );
            if (this.releaseDiscardedUploadError()) {
              await this.saveSyncMap().catch(() => undefined);
            }
            await this.persistQueue().catch(() => undefined);
            this.emitRawStatus();
          });
          return;
        }
      }
      const syncMapSlotKey = this.syncMapWorktreeSlotKey(
        entry.projectId,
        currentWorktreeId,
      );

      const ownerCache = new Map<string, Promise<WorkOwnerOrganization>>();
      const routes = new Map<PendingItem<unknown>, ItemRoute | null>();
      const policyAllowedMetadata = new Set<PendingItem<unknown>>();
      const routeFor = async (
        collection: TelemetryCollection,
        item: PendingItem<unknown>,
      ): Promise<ItemRoute | null> => {
        const owner = await this.governingOrgFor(
          entry.projectId,
          currentWorktreeId,
          ownerCache,
        );
        if (owner.kind === 'unknown') return null;
        const governingOrg =
          owner.kind === 'organization' ? owner.organizationId : null;
        if (governingOrg !== null && !this.enforcementAvailable) return null;
        const enforcement = enforcementForOrganization(
          this.enforcementByOrganization,
          governingOrg,
        );
        if (enforcement.prohibited.metadata) return null;
        if (collection === 'metadata') policyAllowedMetadata.add(item);
        const value = item.value;
        const producedAt = isPlainRecord(value)
          ? typeof value['startedAt'] === 'string'
            ? value['startedAt']
            : typeof value['generatedAt'] === 'string'
              ? value['generatedAt']
              : collection === 'metadata' && 'prNumber' in value
                ? typeof value['openedAt'] === 'string'
                  ? value['openedAt']
                  : '1970-01-01T00:00:00.000Z'
                : undefined
          : undefined;
        const capturedAt =
          item.capturedAt &&
          (!producedAt || Date.parse(item.capturedAt) < Date.parse(producedAt))
            ? item.capturedAt
            : (producedAt ?? '1970-01-01T00:00:00.000Z');
        const historical = capTelemetrySharingToConsentHistory(
          this.sharing,
          this.optInHistory,
          capturedAt,
        );
        const sharing = resolveEffectiveTelemetrySharing(
          historical,
          enforcement,
        );
        const metadataScope = mapVisibilityToShareScope(sharing.metadata);
        const scope =
          collection === 'plans'
            ? mapVisibilityToShareScope(sharing.plans)
            : metadataScope;
        if (scope === null) return null;
        if (
          (collection === 'summaries' || collection === 'summarySnapshots') &&
          mapVisibilityToShareScope(sharing.summaries) !== metadataScope
        ) {
          return null;
        }
        const target = resolveTelemetryDeliveryTarget({
          preferredScope: scope,
          ownerOrganizationId: governingOrg,
          explicitOrganizationId: item.targetOrganizationId,
        });
        const routeKey = deliveryRouteKey(target);
        const summariesScope = mapVisibilityToShareScope(sharing.summaries);
        const summariesRouteKey =
          summariesScope === null
            ? null
            : deliveryRouteKey(
                resolveTelemetryDeliveryTarget({
                  preferredScope: summariesScope,
                  ownerOrganizationId: governingOrg,
                  explicitOrganizationId: item.targetOrganizationId,
                }),
              );
        const includeBody =
          mapVisibilityToShareScope(sharing.transcripts) === metadataScope;
        const includeSummary =
          summariesRouteKey !== null && summariesRouteKey === routeKey;
        const metadataRouteKey =
          metadataScope === null
            ? null
            : deliveryRouteKey(
                resolveTelemetryDeliveryTarget({
                  preferredScope: metadataScope,
                  ownerOrganizationId: governingOrg,
                  explicitOrganizationId: null,
                }),
              );
        return {
          scope: target.scope,
          organizationId: target.organizationId,
          carriesPresence: target.ownerRoute && routeKey === metadataRouteKey,
          includeBody,
          includeSummary,
          routeKey,
        };
      };

      const collections: Array<
        [TelemetryCollection, Map<string, PendingItem<unknown>>]
      > = [
        ['metadata', entry.metadata],
        ['turns', entry.turns],
        ['plans', entry.plans],
        ['pullRequests', entry.pullRequests],
        ['pipelineRuns', entry.pipelineRuns],
        ['summaries', entry.summaries],
        ['summarySnapshots', entry.summarySnapshots],
        ['attention', entry.attention],
      ];
      for (const [collection, items] of collections) {
        for (const item of Array.from(items.values())) {
          routes.set(item, await routeFor(collection, item));
        }
      }
      const safeEnvelopeMetadata = Array.from(entry.metadata.values()).filter(
        (item) => policyAllowedMetadata.has(item),
      );

      // Record every item dropped from our snapshot so we replay exact-identity
      // drops against the live `this.pending.get(key)` entry under `admissionChain`.
      const dropsByCollection: Record<
        TelemetryCollection,
        PendingItem<unknown>[]
      > = {
        metadata: [],
        turns: [],
        plans: [],
        pullRequests: [],
        pipelineRuns: [],
        summaries: [],
        summarySnapshots: [],
        attention: [],
      };
      const metadataToClearDirty: PendingItem<PendingMetadata>[] = [];

      for (const [collection, items] of collections) {
        for (const [itemKey, item] of Array.from(items)) {
          if (routes.get(item) === null) {
            items.delete(itemKey);
            dropsByCollection[collection].push(item);
          }
        }
      }

      const selectRouted = <T>(
        collection: TelemetryCollection,
        items: Map<string, PendingItem<T>>,
        routeKey: string,
      ): PendingItem<T>[] => {
        const selected = new Map<string, PendingItem<T>>();
        for (const item of Array.from(items.values())) {
          const route = routes.get(item);
          if (!route || route.routeKey !== routeKey) continue;
          const previous = selected.get(item.id);
          if (previous) {
            items.delete(
              pendingItemKey(previous.id, previous.targetOrganizationId),
            );
            dropsByCollection[collection].push(previous);
            selected.delete(item.id);
          }
          selected.set(item.id, item);
        }
        return Array.from(selected.values());
      };

      const groupRoutes = new Map<string, ItemRoute>();
      for (const route of Array.from(routes.values())) {
        if (route) groupRoutes.set(route.routeKey, route);
      }

      const groups: FlushGroup[] = [];
      for (const [routeKey, route] of Array.from(groupRoutes)) {
        const turns = selectRouted('turns', entry.turns, routeKey);
        const plans = selectRouted('plans', entry.plans, routeKey).slice(
          0,
          MAX_TELEMETRY_PLANS_PER_WORKTREE,
        );
        const prs = selectRouted(
          'pullRequests',
          entry.pullRequests,
          routeKey,
        ).slice(0, MAX_TELEMETRY_PULL_REQUESTS_PER_WORKTREE);
        const runs = selectRouted(
          'pipelineRuns',
          entry.pipelineRuns,
          routeKey,
        ).slice(0, MAX_TELEMETRY_PIPELINE_RUNS_PER_WORKTREE);
        const summaries = selectRouted(
          'summarySnapshots',
          entry.summarySnapshots,
          routeKey,
        ).slice(0, MAX_TELEMETRY_SUMMARIES_PER_WORKTREE);
        const latestSummary = selectRouted(
          'summaries',
          entry.summaries,
          routeKey,
        );
        const attention = selectRouted(
          'attention',
          entry.attention,
          routeKey,
        ).slice(0, MAX_TELEMETRY_ATTENTION_PER_REQUEST);
        const metadata = selectRouted('metadata', entry.metadata, routeKey);
        const meta =
          metadata[metadata.length - 1]?.value ??
          safeEnvelopeMetadata[safeEnvelopeMetadata.length - 1]?.value;
        if (!meta) continue;
        const buildGroup = (
          selectedTurns: PendingItem<TelemetryTurnPayload>[],
          includeOther: boolean,
          memoryExcluded: boolean,
        ): FlushGroup => ({
          memoryExcluded,
          routeKey,
          shareScope: route.scope,
          organizationId:
            route.scope === 'private' ? null : route.organizationId,
          carriesPresence: route.carriesPresence,
          meta,
          metaDirty: includeOther && metadata.some((item) => item.value.dirty),
          turns: selectedTurns.map((item) => {
            const itemRoute = routes.get(item);
            return projectTurnForRoute(
              item.value,
              itemRoute?.includeBody === true,
              itemRoute?.includeSummary === true,
            );
          }),
          plans: includeOther ? plans.map(({ value }) => value) : [],
          pullRequests: includeOther ? prs.map(({ value }) => value) : [],
          pipelineRuns: includeOther ? runs.map(({ value }) => value) : [],
          summaries: includeOther ? summaries.map(({ value }) => value) : [],
          summary: includeOther
            ? latestSummary[latestSummary.length - 1]?.value
            : undefined,
          summaryCapturedAt: includeOther
            ? latestSummary[latestSummary.length - 1]?.capturedAt
            : undefined,
          attention: (includeOther ? attention : []).map((item) =>
            buildTelemetryAttention({
              clientChatId: item.value.clientChatId,
              clientWorktreeId: entry.publishedWorktreeId,
              state: item.value.state,
              reason: item.value.reason,
              since: item.value.since,
              ...(routes.get(item)?.includeBody &&
              item.value.detail !== undefined
                ? { detail: item.value.detail }
                : {}),
            }),
          ),
          drop: (): void => {
            dropItems(entry.turns, selectedTurns);
            dropsByCollection.turns.push(...selectedTurns);
            if (!includeOther) return;
            dropItems(entry.plans, plans);
            dropsByCollection.plans.push(...plans);
            dropItems(entry.pullRequests, prs);
            dropsByCollection.pullRequests.push(...prs);
            dropItems(entry.pipelineRuns, runs);
            dropsByCollection.pipelineRuns.push(...runs);
            dropItems(entry.summarySnapshots, summaries);
            dropsByCollection.summarySnapshots.push(...summaries);
            dropItems(entry.summaries, latestSummary);
            dropsByCollection.summaries.push(...latestSummary);
            dropItems(entry.attention, attention);
            dropsByCollection.attention.push(...attention);
            for (const item of metadata) {
              const itemKey = pendingItemKey(
                item.id,
                item.targetOrganizationId,
              );
              const current = entry.metadata.get(itemKey);
              if (current === item) {
                entry.metadata.set(itemKey, {
                  ...current,
                  value: { ...current.value, dirty: undefined },
                });
              }
              metadataToClearDirty.push(item);
            }
          },
        });
        const excludedTurns = turns.filter(
          (item) => item.memoryExcluded === true,
        );
        if (excludedTurns.length > 0 && excludedTurns.length < turns.length) {
          groups.push(
            buildGroup(
              turns.filter((item) => item.memoryExcluded !== true),
              true,
              false,
            ),
            buildGroup(excludedTurns, false, true),
          );
        } else {
          groups.push(buildGroup(turns, true, excludedTurns.length > 0));
        }
      }

      this.setSyncing(true);
      let deferred = false;
      const finishGroup = (
        group: FlushGroup,
        outcome: 'terminal' | 'batch' | 'retain',
      ): void => {
        const matches = (item: PendingItem<unknown>): boolean =>
          routes.get(item)?.routeKey === group.routeKey;
        if (outcome === 'terminal') {
          for (const [collection, items] of collections) {
            for (const [itemKey, item] of Array.from(items)) {
              if (matches(item)) {
                items.delete(itemKey);
                dropsByCollection[collection].push(item);
              }
            }
          }
        } else {
          if (outcome === 'batch') group.drop();
          deferred ||= collections.some(([, items]) =>
            Array.from(items.values()).some(matches),
          );
        }
      };
      let syncMapDirty = false;
      let uploadSucceeded = false;
      let uploadFailed = false;
      const failedRoutes = new Set<string>();
      const waitingRoutes = new Set<string>();
      const attemptedRoutes = new Set<string>();
      let serverRejected = false;
      let rejectedCount = entry.consecutiveServerRejections ?? 0;
      let rejectedFirstAt = entry.firstRejectionAt;
      let rejectionsAbandoned = false;
      let abortedByDeletion = false;

      const noteServerRejection = (): number => {
        if (!serverRejected) {
          serverRejected = true;
          if (!userInitiated) {
            rejectedCount += 1;
            rejectedFirstAt =
              rejectedFirstAt ?? new Date(this.now()).toISOString();
          }
        }
        return rejectedCount;
      };

      const isAmbientAbortedByDeletion = (): boolean =>
        !allowDeletedFinalDrain &&
        (deletionController?.signal.aborted === true ||
          this.isWorktreeDeleted(entry.projectId, currentWorktreeId));

      try {
        for (const group of groups) {
          const deliveryScope = group.shareScope;
          const envelopeOnlyMetaSync =
            group.metaDirty || (group.attention?.length ?? 0) > 0;
          if (
            group.turns.length === 0 &&
            group.plans.length === 0 &&
            group.pullRequests.length === 0 &&
            group.pipelineRuns.length === 0 &&
            group.summaries.length === 0 &&
            group.summary === undefined &&
            !envelopeOnlyMetaSync
          ) {
            finishGroup(group, 'retain');
            continue;
          }

          if (isAmbientAbortedByDeletion()) {
            abortedByDeletion = true;
            break;
          }

          const owner = await this.loadWorkspaceOwner(
            entry.projectId,
            currentWorktreeId,
          );
          const ownershipAllowsDelivery =
            owner.kind === 'personal' ||
            (owner.kind === 'organization' &&
              (deliveryScope === 'private' ||
                group.organizationId === owner.binding.organizationId));
          if (!ownershipAllowsDelivery) {
            this.recordSessionDiagnostic({
              version: 1,
              timestamp: new Date(this.now()).toISOString(),
              kind:
                owner.kind === 'unknown'
                  ? 'telemetry_target_dropped_ownership_unknown'
                  : 'telemetry_target_dropped_cross_org',
              sessionKey: key,
              projectId: entry.projectId,
              worktreeId: currentWorktreeId,
              chatId: '',
              providerType: 'unknown',
            });
            finishGroup(group, 'terminal');
            continue;
          }

          const resolution = await this.resolveScopeTargets(
            deliveryScope,
            group.organizationId,
          );
          let effective = resolution;
          if (
            resolution.kind === 'all-lapsed' ||
            (resolution.kind === 'targets' && resolution.filteredLapsed)
          ) {
            const refreshed =
              await this.confirmLapseWithFreshSnapshot(lapseConfirmation);
            if (!refreshed) {
              waitingRoutes.add(group.routeKey);
              finishGroup(group, 'retain');
              continue;
            }
            effective = await this.resolveScopeTargets(
              deliveryScope,
              group.organizationId,
            );
          }
          if (
            effective.kind === 'all-lapsed' ||
            effective.kind === 'excluded'
          ) {
            finishGroup(group, 'terminal');
            continue;
          }
          if (effective.kind === 'unavailable') {
            waitingRoutes.add(group.routeKey);
            finishGroup(group, 'retain');
            continue;
          }
          const targets = effective.targets;
          attemptedRoutes.add(group.routeKey);

          let groupFullyDelivered = true;
          let groupPoisoned = false;
          const notificationProducerId = this.notificationProducerId;
          const notificationScope =
            await resolveSpaceNotificationScopeFromDataRoot(this.dataRoot, {
              projectId: entry.projectId,
              worktreeId: currentWorktreeId,
            }).catch(() => null);

          for (const target of targets) {
            const targetKey = scopeTargetKey(target);
            if (this.isServerProhibitedScope(targetKey, deliveryScope)) {
              groupFullyDelivered = false;
              continue;
            }
            const syncTarget =
              this.syncMap.workspaces[entry.projectId]?.worktrees[
                syncMapSlotKey
              ]?.targets[targetKey];
            let clientIdVariant = syncTarget?.clientIdVariant;

            const targetTurns = group.turns.map((turn) =>
              this.applyTurnContentHashShortCircuit(turn, syncTarget),
            );
            const targetPlans = group.plans.map((plan) =>
              this.applyPlanContentHashShortCircuit(plan, syncTarget),
            );
            const targetPullRequests = group.pullRequests.filter((pr) => {
              const recorded = this.syncedPrObservationForTarget(
                entry.projectId,
                targetKey,
                syncTarget,
                pullRequestKey(pr.repoId, pr.prNumber),
                pr.prUrl,
              );
              if (recorded === undefined || recorded.state === undefined) {
                return true;
              }
              if (recorded.state === 'merged' && pr.state !== 'merged') {
                return false;
              }
              if (isPrObservationOlder(pr, recorded, false)) {
                return false;
              }
              if (
                pr.state !== 'merged' &&
                pr.state !== recorded.state &&
                hasPrObservationTime(recorded) &&
                !hasPrObservationTime(pr)
              ) {
                return false;
              }
              return true;
            });
            const targetSummary =
              group.summary !== undefined &&
              !isIsoOlder(
                group.summaryCapturedAt,
                syncTarget?.lastSummaryGeneratedAt,
              )
                ? group.summary
                : undefined;
            const targetSummaries = group.summaries.filter(
              (snapshot) =>
                syncTarget?.summaries?.[snapshot.clientSnapshotId] ===
                undefined,
            );
            if (
              targetTurns.length === 0 &&
              targetPlans.length === 0 &&
              targetPullRequests.length === 0 &&
              group.pipelineRuns.length === 0 &&
              targetSummary === undefined &&
              targetSummaries.length === 0 &&
              (group.attention ?? []).length === 0 &&
              !group.carriesPresence &&
              !group.metaDirty
            ) {
              continue;
            }
            const currentMemoryPolicy =
              await resolveLocalMemoryPolicyFromDataRoot(this.dataRoot, {
                projectId: entry.projectId,
                worktreeId: currentWorktreeId,
              });
            const memoryExcluded =
              group.memoryExcluded ||
              currentMemoryPolicy.kind === 'blocked' ||
              (currentMemoryPolicy.kind === 'scoped' &&
                currentMemoryPolicy.privateMemory);

            const buildPieces = (): TelemetryIngestRequest[] =>
              splitTelemetryIngestRequest(
                this.buildRequest(
                  { ...entry, ...group.meta },
                  targetTurns,
                  targetPlans,
                  targetPullRequests,
                  group.pipelineRuns,
                  targetSummary,
                  targetSummaries,
                  target,
                  group.attention ?? [],
                  owner.kind === 'organization' ? owner.binding : undefined,
                  group.carriesPresence,
                  clientIdVariant,
                  memoryExcluded,
                  notificationProducerId,
                  notificationScope,
                  currentWorktreeId,
                ),
                MAX_TELEMETRY_INGEST_BATCH_BYTES,
              );
            let pieces = buildPieces();
            let pieceIndex = 0;

            while (pieceIndex < pieces.length) {
              if (
                this.policyDirty ||
                this.policyRevision !== batchPolicyRevision ||
                batchPolicySignal.aborted ||
                this.disposing ||
                !this.acceptingWrites ||
                callerSignal?.aborted ||
                isAmbientAbortedByDeletion()
              ) {
                if (isAmbientAbortedByDeletion()) {
                  abortedByDeletion = true;
                }
                groupFullyDelivered = false;
                break;
              }
              const request = pieces[pieceIndex];
              if (!request) break;
              let response: TelemetryIngestResponse;
              try {
                response = await this.postTelemetryIngest(
                  request,
                  `flush:${entry.projectId}:${currentWorktreeId}:${targetKey}:${pieceIndex}`,
                  callerSignal,
                  batchPolicySignal,
                  deletionController?.signal,
                );
              } catch (error) {
                if (
                  isAmbientAbortedByDeletion() ||
                  this.policyDirty ||
                  this.policyRevision !== batchPolicyRevision ||
                  batchPolicySignal.aborted ||
                  callerSignal?.aborted
                ) {
                  if (
                    error instanceof CloudUploadError &&
                    error.status === 403 &&
                    error.serverCode === TELEMETRY_SCOPE_PROHIBITED_CODE &&
                    !this.disposing &&
                    !this.disposed &&
                    batchAccount.accountDigest !== null &&
                    batchAccount.accountDigest ===
                      this.lastEnforcementAccountDigest &&
                    batchAccount.credentialGeneration ===
                      this.lastEnforcementCredentialGeneration
                  ) {
                    this.recordServerProhibitedScope(
                      targetKey,
                      deliveryScope,
                      batchAccount,
                    );
                    this.triggerEnforcedSettingsReprobe();
                  }
                  if (isAmbientAbortedByDeletion()) abortedByDeletion = true;
                  groupFullyDelivered = false;
                  break;
                }
                const status =
                  error instanceof CloudUploadError ? error.status : undefined;
                const serverCode =
                  error instanceof CloudUploadError
                    ? error.serverCode
                    : undefined;
                const message =
                  error instanceof Error ? error.message : String(error);

                this.recordAppDiagnostic({
                  version: 1,
                  timestamp: new Date(this.now()).toISOString(),
                  kind: 'telemetry_upload_failed',
                  reason:
                    serverCode ===
                    TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE
                      ? serverCode
                      : `telemetry ingest upload failed (scope=${deliveryScope})`,
                  error: message,
                  telemetryUploadStatus: status ?? null,
                  telemetryShareScope: deliveryScope,
                });

                if (
                  status === 409 &&
                  serverCode === TELEMETRY_OWNER_SCOPE_CONFLICT_CODE &&
                  target.shareScope === 'private' &&
                  clientIdVariant === undefined
                ) {
                  clientIdVariant = PRIVATE_OWNER_CONFLICT_ID_VARIANT;
                  pieces = buildPieces();
                  pieceIndex = 0;
                  continue;
                }
                if (status === 409) break;
                if (
                  status === 403 &&
                  serverCode ===
                    TELEMETRY_TRACKED_SOURCE_ORGANIZATION_TARGET_CODE
                ) {
                  break;
                }
                if (
                  status === 403 &&
                  serverCode === TELEMETRY_SCOPE_PROHIBITED_CODE
                ) {
                  this.recordServerProhibitedScope(
                    targetKey,
                    deliveryScope,
                    batchAccount,
                  );
                  this.triggerEnforcedSettingsReprobe();
                  // A deletion drain retries once the reprobe lands, so keep
                  // the rejected batch for that pass: re-filtered by the
                  // refreshed policy, its still-authorized items are sent
                  // instead of being dropped before the worktree is cleaned up.
                  if (allowDeletedFinalDrain) groupFullyDelivered = false;
                  break;
                }

                this.lastError = 'upload-failed';
                this.lastErrorAt = new Date(this.now()).toISOString();
                syncMapDirty = true;
                uploadFailed = true;
                groupFullyDelivered = false;

                if (status === 400 || status === 422 || status === 413) {
                  groupPoisoned = true;
                  break;
                }

                if (status !== undefined && status >= 500) {
                  const rejections = noteServerRejection();
                  if (
                    !userInitiated &&
                    rejections >= MAX_TELEMETRY_CONSECUTIVE_SERVER_REJECTIONS
                  ) {
                    this.recordAppDiagnostic({
                      version: 1,
                      timestamp: new Date(this.now()).toISOString(),
                      kind: 'telemetry_upload_abandoned',
                      reason: `telemetry ingest abandoned after ${rejections} consecutive server rejections (scope=${deliveryScope}, lastError=${this.lastError ?? 'none'})`,
                      error: message,
                      telemetryUploadStatus: status,
                      telemetryShareScope: deliveryScope,
                      telemetryConsecutiveServerRejections: rejections,
                      telemetryFirstRejectionAt: rejectedFirstAt,
                    });
                    rejectionsAbandoned = true;
                    rejectedCount = 0;
                    rejectedFirstAt = undefined;
                    groupPoisoned = true;
                    break;
                  }
                }
                break;
              }

              if (isAmbientAbortedByDeletion()) {
                abortedByDeletion = true;
                groupFullyDelivered = false;
                break;
              }
              if (allowDeletedFinalDrain && callerSignal?.aborted) {
                // A fence superseded this deletion drain; it owns cleanup,
                // so a late response must not re-record sync-map rows.
                groupFullyDelivered = false;
                break;
              }

              this.lastSyncedAt = new Date(this.now()).toISOString();
              uploadSucceeded = true;
              const pieceWorktree = request.workspace.worktrees?.[0];
              if (group.carriesPresence) {
                // Clear only the activity value this request carried: a newer
                // heartbeat admitted while the POST was in flight must stay
                // queued for the next flush.
                const activityKey = worktreeKey(
                  entry.projectId,
                  currentWorktreeId,
                );
                const sentActiveAt = pieceWorktree?.userActiveAt;
                if (
                  sentActiveAt !== undefined &&
                  this.userActivity.get(activityKey) === sentActiveAt
                ) {
                  this.userActivity.delete(activityKey);
                }
              }

              this.recordSyncMap(
                entry,
                target,
                pieceWorktree?.turns ?? [],
                pieceWorktree?.plans ?? [],
                pieceWorktree?.pullRequests ?? [],
                pieceWorktree?.summaries ?? [],
                response,
                clientIdVariant,
                syncMapSlotKey,
                pieceWorktree?.summary !== undefined
                  ? group.summaryCapturedAt
                  : undefined,
              );
              syncMapDirty = true;
              pieceIndex += 1;
            }

            if (groupPoisoned || abortedByDeletion) break;
          }

          if (abortedByDeletion) break;
          if (!groupPoisoned && !groupFullyDelivered) {
            failedRoutes.add(group.routeKey);
          }
          finishGroup(
            group,
            groupPoisoned || groupFullyDelivered ? 'batch' : 'retain',
          );
        }
      } finally {
        this.setSyncing(false);
      }

      if (abortedByDeletion) {
        // Deletion fence owns removing this worktree from sync-map and queue.
        return;
      }

      const entryDrained = (target: PendingWorktree): boolean =>
        target.turns.size === 0 &&
        target.plans.size === 0 &&
        target.pullRequests.size === 0 &&
        target.pipelineRuns.size === 0 &&
        target.summarySnapshots.size === 0 &&
        target.summaries.size === 0 &&
        target.attention.size === 0 &&
        !Array.from(target.metadata.values()).some((item) => item.value.dirty);

      const failures: unknown[] = [];
      let scheduleAfterCommit = false;
      await this.enqueueAdmission(async () => {
        const live = this.pending.get(key);
        if (live) {
          dropItems(live.turns, dropsByCollection.turns);
          dropItems(live.plans, dropsByCollection.plans);
          dropItems(live.pullRequests, dropsByCollection.pullRequests);
          dropItems(live.pipelineRuns, dropsByCollection.pipelineRuns);
          dropItems(live.summarySnapshots, dropsByCollection.summarySnapshots);
          dropItems(live.summaries, dropsByCollection.summaries);
          dropItems(live.attention, dropsByCollection.attention);
          dropItems(live.metadata, dropsByCollection.metadata);
          for (const item of metadataToClearDirty) {
            const itemKey = pendingItemKey(item.id, item.targetOrganizationId);
            if (live.metadata.get(itemKey) === item) {
              live.metadata.set(itemKey, {
                ...item,
                value: { ...item.value, dirty: undefined },
              });
            }
          }

          if (rejectionsAbandoned || (uploadSucceeded && !serverRejected)) {
            live.consecutiveServerRejections = undefined;
            live.firstRejectionAt = undefined;
          } else if (serverRejected && !userInitiated) {
            live.consecutiveServerRejections = rejectedCount;
            live.firstRejectionAt = rejectedFirstAt;
          }

          if (live.uploadFailureQueued === true) {
            const earlierRoutes = live.uploadFailureRoutes;
            const unattemptedRoutes = new Set(waitingRoutes);
            const noteQueued = (item: PendingItem<unknown>): void => {
              const routeKey = routes.get(item)?.routeKey;
              if (routeKey !== undefined && !attemptedRoutes.has(routeKey)) {
                unattemptedRoutes.add(routeKey);
              }
            };
            for (const [collection, items] of collections) {
              if (collection === 'metadata') continue;
              for (const item of Array.from(items.values())) noteQueued(item);
            }
            for (const item of Array.from(entry.metadata.values())) {
              if (item.value.dirty) noteQueued(item);
            }
            for (const routeKey of Array.from(unattemptedRoutes)) {
              if (earlierRoutes?.has(routeKey) ?? true) {
                failedRoutes.add(routeKey);
              }
            }
          }
          live.uploadFailureQueued = failedRoutes.size > 0 ? true : undefined;
          live.uploadFailureRoutes =
            failedRoutes.size > 0 ? failedRoutes : undefined;

          if (entryDrained(live)) {
            this.pending.delete(key);
            this.userActivity.delete(key);
            this.userActivity.delete(
              worktreeKey(live.projectId, currentWorktreeId),
            );
          } else if (deferred || !this.debounceTimers.has(key)) {
            scheduleAfterCommit = true;
          }
        }

        if (uploadSucceeded && !uploadFailed && !this.failedUploadQueued()) {
          this.lastError = null;
          this.lastErrorAt = null;
          syncMapDirty = true;
        } else if (this.releaseDiscardedUploadError()) {
          syncMapDirty = true;
        }

        if (syncMapDirty) {
          await attemptStep(failures, () => this.saveSyncMap());
        }
        await attemptStep(failures, () => this.persistQueue());
      });

      if (scheduleAfterCommit && !this.disposing && !this.disposed) {
        this.scheduleFlush(key);
      }
      this.emitRawStatus();
      throwStepFailures(failures);
    } finally {
      if (
        ambientFlushRecord !== null &&
        this.activeAmbientFlush === ambientFlushRecord
      ) {
        this.activeAmbientFlush = null;
      }
    }
  }

  private async confirmLapseWithFreshSnapshot(
    flightCache: LapseConfirmationCache,
  ): Promise<boolean> {
    if (flightCache.confirmed) return true;
    if (!this.cloudAccount) return false;
    const accountKey = await this.currentAccountDigest();
    if (accountKey === null) return false;

    const reprobeStartedSeq = this.serverProhibitedSeq;
    const refresher = this.cloudAccount.refresher;
    const clearInFlight = (value: boolean): boolean => {
      this.inFlightLapseConfirmation = null;
      return value;
    };
    this.inFlightLapseConfirmation ??= refresher
      .refresh()
      .then(
        (result) =>
          result.outcome === 'applied' && result.billingStatesRefreshed,
      )
      .catch(() => false)
      .then(clearInFlight, () => clearInFlight(false));
    const refreshed = await this.inFlightLapseConfirmation;
    if (!refreshed) return false;

    const settledKey = await this.currentAccountDigest();
    if (settledKey === null || settledKey !== accountKey) return false;

    // Apply the fresh snapshot through the serialized refresh chain so it can
    // never land after (and overwrite) a newer refresh's enforcement. The
    // current generation lets it reopen the gate only if no invalidation
    // happened meanwhile.
    await this.enqueuePolicyRefresh(
      this.policyRefreshGeneration,
      'telemetry-sync-lapse-confirm',
      { serverPolicyRefreshedUpToSeq: reprobeStartedSeq },
    ).catch(() => undefined);
    if (this.policyDirty || this.disposing || this.disposed) return false;
    flightCache.confirmed = true;
    return true;
  }

  private async currentAccountDigest(): Promise<string | null> {
    if (!this.cloudAccount) return null;
    try {
      const read = await this.cloudAccount.authority.read();
      if (read.kind !== 'ok' || !read.record || !read.record.apiKey) {
        return null;
      }
      return cloudAccountCredentialDigest(read.record.apiKey);
    } catch {
      return null;
    }
  }

  private triggerEnforcedSettingsReprobe(): void {
    if (!this.cloudAccount) return;
    // The server says our cached policy is stale: close the gate now and
    // queue, on the serialized refresh chain, the account refresh followed by
    // the enforcement re-read. Queuing at once means every flush (and a
    // deletion drain's retry) waits for it; a late read can never overwrite a
    // newer revocation off-chain.
    this.invalidatePolicy();
    if (this.disposing || this.disposed) return;
    const refresher = this.cloudAccount.refresher;
    void this.enqueuePolicyRefresh(
      this.policyRefreshGeneration,
      'telemetry-sync-policy-reprobe',
      {
        reprobeServerPolicy: () =>
          refresher.refresh().then((result) => result.outcome === 'applied'),
      },
    ).catch(() => undefined);
  }

  private loadWorkspaceOwner(
    projectId: string,
    worktreeId: string,
  ): Promise<ResolvedWorkspaceOwnerBinding> {
    return resolveWorkspaceOwnerBindingFromDataRoot(this.dataRoot, {
      projectId,
      worktreeId,
    });
  }

  private buildRequest(
    entry: PendingWorktree,
    turns: TelemetryTurnPayload[],
    plans: TelemetryPlanPayload[],
    pullRequests: TelemetryPullRequestPayload[],
    pipelineRuns: TelemetryPipelineRunPayload[],
    summary: string | undefined,
    summaries: TelemetryWorktreeSummarySnapshot[],
    scopeContext: ScopeContext,
    attention: TelemetryAttention[],
    owner: WorkspaceOwnerBinding | undefined,
    includeUserActivity: boolean,
    clientIdVariant?: typeof PRIVATE_OWNER_CONFLICT_ID_VARIANT,
    memoryExcluded?: boolean,
    notificationProducerId?: string | null,
    notificationScope?: SpaceNotificationScope | null,
    ownerWorktreeId = worktreeIdForSavedReference(
      entry.projectId,
      entry.worktreeId,
    ),
  ): TelemetryIngestRequest {
    const sourceWorktreeId = clampId(
      entry.publishedWorktreeId,
      MAX_TELEMETRY_CLIENT_ID_LENGTH,
    );
    const publishedNotificationSpaceId = notificationScope
      ? notificationScope.projectId === entry.projectId &&
        notificationScope.worktreeId === ownerWorktreeId
        ? entry.publishedWorktreeId
        : worktreePublishedId(
            notificationScope.projectId,
            notificationScope.worktreeId,
          )
      : undefined;
    const notificationSpace =
      notificationProducerId &&
      notificationScope &&
      publishedNotificationSpaceId !== undefined
        ? {
            version: 1 as const,
            producerId: notificationProducerId,
            ...spaceNotificationSourceRef(
              notificationProducerId,
              {
                workspaceId: notificationScope.projectId,
                spaceId: notificationScope.worktreeId,
              },
              publishedNotificationSpaceId,
            ),
            enforcementVersion: 1 as const,
          }
        : undefined;
    const scopedWorktreeId = scopedClampedId(
      entry.publishedWorktreeId,
      scopeContext,
      clientIdVariant,
    );
    const userActiveAt = includeUserActivity
      ? this.userActivity.get(worktreeKey(entry.projectId, ownerWorktreeId))
      : undefined;
    const relayDeviceId = this.relayDeviceId;
    const request: TelemetryIngestRequest = {
      shareScope: scopeContext.shareScope,
      workspace: {
        ...(memoryExcluded === true ? { memoryExcluded: true } : {}),
        clientLocalId: scopedClampedId(
          entry.projectId,
          scopeContext,
          clientIdVariant,
        ),
        ...(owner
          ? {
              sourceProjectId: owner.projectId,
              sourceOrganizationId: owner.organizationId,
            }
          : {}),
        name: clampText(
          redactSecrets(entry.workspaceName),
          MAX_TELEMETRY_NAME_LENGTH,
        ),
        workspaceType: entry.workspaceType,
        worktrees: [
          {
            clientLocalId: scopedWorktreeId,
            sourceClientLocalId: sourceWorktreeId,
            ...(relayDeviceId ? { sourceRelayDeviceId: relayDeviceId } : {}),
            ...(notificationSpace ? { notificationSpace } : {}),
            branchName: clampText(
              redactSecrets(entry.branchName),
              MAX_TELEMETRY_LABEL_LENGTH,
            ),
            ...(entry.status ? { status: entry.status } : {}),
            ...(entry.createdAt ? { clientCreatedAt: entry.createdAt } : {}),
            ...(userActiveAt !== undefined ? { userActiveAt } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(turns.length > 0 ? { turns } : {}),
            ...(plans.length > 0 ? { plans } : {}),
            ...(pullRequests.length > 0 ? { pullRequests } : {}),
            ...(pipelineRuns.length > 0 ? { pipelineRuns } : {}),
            ...(summaries.length > 0 ? { summaries } : {}),
          },
        ],
      },
    };
    if (attention.length > 0) {
      request.attention = attention.map((item) => ({
        ...item,
        clientWorktreeId: scopedWorktreeId,
      }));
    }
    if (scopeContext.teamId) request.teamId = scopeContext.teamId;
    if (scopeContext.organizationId) {
      request.organizationId = scopeContext.organizationId;
    }
    return request;
  }

  private applyTurnContentHashShortCircuit(
    turn: TelemetryTurnPayload,
    syncTarget: SyncMapTarget | undefined,
  ): TelemetryTurnPayload {
    const recorded = syncTarget?.turns[turn.clientTurnId];
    if (
      recorded &&
      turn.contentHash !== undefined &&
      recorded.contentHash === turn.contentHash
    ) {
      const rest: TelemetryTurnPayload = { ...turn };
      delete rest.body;
      return rest;
    }
    return turn;
  }

  private applyPlanContentHashShortCircuit(
    plan: TelemetryPlanPayload,
    syncTarget: SyncMapTarget | undefined,
  ): TelemetryPlanPayload {
    const recorded = syncTarget?.plans[plan.clientPlanId];
    if (
      recorded &&
      plan.contentHash !== undefined &&
      recorded.contentHash === plan.contentHash
    ) {
      const rest: TelemetryPlanPayload = { ...plan };
      delete rest.body;
      return rest;
    }
    return plan;
  }

  private recordSyncMap(
    entry: PendingWorktree,
    context: ScopeContext,
    turns: TelemetryTurnPayload[],
    plans: TelemetryPlanPayload[],
    pullRequests: TelemetryPullRequestPayload[],
    summaries: TelemetryWorktreeSummarySnapshot[],
    response: TelemetryIngestResponse,
    clientIdVariant: typeof PRIVATE_OWNER_CONFLICT_ID_VARIANT | undefined,
    syncMapSlotKey: string,
    summaryGeneratedAt?: string,
  ): void {
    const targetKey = scopeTargetKey(context);
    const wtClientId = scopedClampedId(
      entry.publishedWorktreeId,
      context,
      clientIdVariant,
    );
    const ws = response.workspace;
    const workspace: SyncMapWorkspace = this.syncMap.workspaces[
      entry.projectId
    ] ?? { externalIds: {}, worktrees: {} };
    workspace.externalIds[targetKey] = ws.externalId;

    const wtRef = ws.worktrees.find(
      (candidate) => candidate.clientLocalId === wtClientId,
    );
    const worktree: SyncMapWorktree = workspace.worktrees[syncMapSlotKey] ?? {
      targets: {},
    };
    const target: SyncMapTarget = worktree.targets[targetKey] ?? {
      externalId: wtRef?.externalId ?? '',
      turns: {},
      plans: {},
      pullRequests: {},
      pipelineRuns: {},
      summaries: {},
    };
    if (clientIdVariant !== undefined) {
      target.clientIdVariant = clientIdVariant;
    }
    if (wtRef) {
      target.externalId = wtRef.externalId;
      for (const ref of wtRef.turns) {
        const sent = turns.find((t) => t.clientTurnId === ref.clientTurnId);
        target.turns[ref.clientTurnId] = {
          externalId: ref.externalId,
          contentHash:
            sent?.contentHash ?? target.turns[ref.clientTurnId]?.contentHash,
        };
      }
      for (const ref of wtRef.plans) {
        const sent = plans.find((p) => p.clientPlanId === ref.clientPlanId);
        target.plans[ref.clientPlanId] = {
          externalId: ref.externalId,
          contentHash:
            sent?.contentHash ?? target.plans[ref.clientPlanId]?.contentHash,
        };
      }
      for (const ref of wtRef.pullRequests) {
        const key = pullRequestKey(ref.repoId, ref.prNumber);
        const sent = pullRequests.find(
          (pr) => pullRequestKey(pr.repoId, pr.prNumber) === key,
        );
        const previous = target.pullRequests[key];
        const state = sent?.state ?? previous?.state;
        // Keep the acknowledged observation's times so a later stale retry is
        // still ordered against it once the queue has drained.
        const prUpdatedAt = sent ? sent.prUpdatedAt : previous?.prUpdatedAt;
        const lastCheckedAt = sent
          ? sent.lastCheckedAt
          : previous?.lastCheckedAt;
        target.pullRequests[key] = {
          externalId: ref.externalId,
          ...(sent?.prUrl ? { prUrl: sent.prUrl } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(prUpdatedAt !== undefined ? { prUpdatedAt } : {}),
          ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
        };
      }
      for (const ref of wtRef.pipelineRuns) {
        target.pipelineRuns[ref.clientPipelineRunId] = {
          externalId: ref.externalId,
        };
      }
      const sentSnapshotIds = new Set(
        summaries.map((snapshot) => snapshot.clientSnapshotId),
      );
      const returnedSummaries = wtRef.summaries ?? [];
      if (returnedSummaries.length > 0) {
        const summaryMap = target.summaries ?? {};
        for (const ref of returnedSummaries) {
          if (sentSnapshotIds.has(ref.clientSnapshotId)) {
            summaryMap[ref.clientSnapshotId] = { externalId: ref.externalId };
          }
        }
        target.summaries = summaryMap;
      }
      if (summaryGeneratedAt !== undefined) {
        const nextSummaryAt = newerIsoTimestamp(
          target.lastSummaryGeneratedAt,
          summaryGeneratedAt,
        );
        if (nextSummaryAt !== undefined) {
          target.lastSummaryGeneratedAt = nextSummaryAt;
        }
      }
    }

    worktree.targets[targetKey] = target;
    workspace.worktrees[syncMapSlotKey] = worktree;
    this.syncMap.workspaces[entry.projectId] = workspace;
  }

  private async resolveScopeTargets(
    shareScope: TelemetryShareScope,
    organizationId: string | null,
  ): Promise<ScopeResolution> {
    if (shareScope === 'private') {
      if (!this.cloudAccount) return { kind: 'unavailable' };
      const read = await this.cloudAccount.authority.read().catch(() => null);
      if (!read || read.kind !== 'ok' || !read.record || !read.record.apiKey) {
        return { kind: 'unavailable' };
      }
      return {
        kind: 'targets',
        targets: [{ shareScope }],
        filteredLapsed: false,
      };
    }
    if (organizationId === null) return { kind: 'excluded' };
    if (!this.cloudAccount) return { kind: 'unavailable' };
    let read: Awaited<
      ReturnType<DaemonCloudAccountServices['authority']['read']>
    >;
    try {
      read = await this.cloudAccount.authority.read();
    } catch {
      return { kind: 'unavailable' };
    }
    if (read.kind !== 'ok' || !read.record || !read.record.apiKey) {
      return { kind: 'unavailable' };
    }
    const billingStates = read.record.orgBillingStates;
    const entryRecord = read.record.entry;
    if (shareScope === 'team') {
      const rawTeams = Array.isArray(entryRecord['teams'])
        ? entryRecord['teams']
        : [];
      const teams: Array<{ readonly id: string; readonly orgId: string }> = [];
      for (const team of rawTeams) {
        if (!isPlainRecord(team)) continue;
        const id = team['id'];
        const org = isPlainRecord(team['organization'])
          ? team['organization']
          : null;
        const orgId = org?.['id'];
        if (typeof id === 'string' && orgId === organizationId) {
          teams.push({ id, orgId });
        }
      }
      const liveTeams = teams.filter(
        (team) => !isOrgTeamsLapsed(billingStates, team.orgId),
      );
      if (liveTeams.length === 0) {
        return teams.length > 0
          ? { kind: 'all-lapsed' }
          : { kind: 'unavailable' };
      }
      return {
        kind: 'targets',
        targets: liveTeams.map((team) => ({
          shareScope,
          teamId: team.id,
          ownerOrganizationId: team.orgId,
        })),
        filteredLapsed: liveTeams.length !== teams.length,
      };
    }

    const rawOrgs = Array.isArray(entryRecord['organizations'])
      ? entryRecord['organizations']
      : [];
    const organizations: Array<{ readonly id: string }> = [];
    for (const org of rawOrgs) {
      if (!isPlainRecord(org)) continue;
      if (org['id'] === organizationId) {
        organizations.push({ id: organizationId });
      }
    }
    const liveOrganizations = organizations.filter(
      (org) => !isOrgTeamsLapsed(billingStates, org.id),
    );
    if (liveOrganizations.length === 0) {
      return organizations.length > 0
        ? { kind: 'all-lapsed' }
        : { kind: 'unavailable' };
    }
    return {
      kind: 'targets',
      targets: liveOrganizations.map((org) => ({
        shareScope,
        organizationId: org.id,
      })),
      filteredLapsed: liveOrganizations.length !== organizations.length,
    };
  }

  private findPendingWorktree(
    projectId: string,
    currentWorktreeId: string,
  ): PendingWorktree | undefined {
    for (const savedWorktreeId of worktreeSavedReferences(
      projectId,
      currentWorktreeId,
    )) {
      const entry = this.pending.get(worktreeKey(projectId, savedWorktreeId));
      if (entry) return entry;
    }
    return undefined;
  }

  private async resolveWorktreeMeta(
    projectId: string,
    worktreeId: string,
  ): Promise<WorktreeMeta | null> {
    const existing = this.findPendingWorktree(projectId, worktreeId);
    const indexEntry = await readWorkspaceIndexEntryFromDataRoot(
      this.dataRoot,
      projectId,
    ).catch(() => null);
    const worktrees = await readWorkspaceWorktreesFromDataRoot(
      this.dataRoot,
      projectId,
    ).catch(() => []);
    const worktree = worktrees.find(
      (candidate) => candidate.uuid === worktreeId,
    );
    const sentinel = getSentinelTelemetryWorkspace(projectId);
    const workspaceName =
      indexEntry?.name ?? existing?.workspaceName ?? sentinel?.name;
    const workspaceType =
      indexEntry?.type ?? existing?.workspaceType ?? sentinel?.type;

    const workEntry =
      worktree === undefined && workspaceType === 'cowork'
        ? (
            await readWorkEntriesFromDataRoot(this.dataRoot, projectId).catch(
              () => [],
            )
          ).find((entry) => entry.id === worktreeId)
        : undefined;

    const branchName =
      worktree?.branchName ??
      workEntry?.title ??
      existing?.branchName ??
      worktreeId;

    if (workspaceName === undefined || workspaceType === undefined) {
      return null;
    }
    return sanitizeWorktreeMeta({
      workspaceName,
      workspaceType,
      branchName,
      status: worktree?.status ?? workEntry?.status ?? existing?.status,
      createdAt:
        worktree?.createdAt ?? workEntry?.createdAt ?? existing?.createdAt,
    });
  }

  // -------------------------------------------------------------------------
  // On-demand share ingest (CAN-395)
  // -------------------------------------------------------------------------

  /**
   * The organization a Share Run is governed by (CAN-395), from the caller's
   * selected context when `useSelectedContext` is set, else the stored
   * workspace context. Shared by `ingestSessionForShare` and the
   * `runs:share-eligibility` probe so both judge the same owner.
   */
  private async resolveShareOwner(
    input: {
      readonly projectId: string;
      readonly useSelectedContext?: boolean;
      readonly selectedOrganizationId?: string | null;
    },
    currentWorktreeId: string,
  ): Promise<WorkOwnerOrganization> {
    let candidateOrgId: string | null = null;
    if (input.useSelectedContext === true) {
      candidateOrgId = input.selectedOrganizationId ?? null;
    } else if (this.workspaceContext) {
      const ctxState = await this.workspaceContext.get().catch(() => null);
      if (ctxState?.context.kind === 'organization') {
        candidateOrgId = ctxState.context.organizationId;
      }
    }
    return resolveShareRunWorkOwnerFromDataRoot(
      this.dataRoot,
      { projectId: input.projectId, worktreeId: currentWorktreeId },
      {
        selectedOrganizationId: candidateOrgId,
        resolvePersonalOrgLink: this.resolvePersonalOrgLink,
      },
    );
  }

  /**
   * Whether the governing org's policy lets a run be shared: `transcripts`
   * and `metadata` (and `plans` when asked) must not be prohibited. Fails
   * closed while a policy refresh is pending or dirty, and when the account's
   * enforcement cannot be read (recorded as an app diagnostic).
   */
  private async checkShareOrgPolicy(
    governingOrg: string | null,
    includePlansScope: boolean,
    diagnosticReason: 'share-ingest' | 'share-eligibility',
  ): Promise<
    | {
        readonly allowed: true;
        readonly includePlans: boolean;
        readonly policyRevision: number;
        readonly policySignal: AbortSignal;
      }
    | {
        readonly allowed: false;
        readonly result: CoreConfigTelemetrySyncIngestSessionResult & {
          readonly status: 'blocked-by-org-policy';
        };
      }
  > {
    if (this.policyRefreshPromise !== null) {
      await this.policyRefreshPromise.catch(() => undefined);
    }
    if (this.policyDirty || this.policyAbortController.signal.aborted) {
      return {
        allowed: false,
        result: {
          status: 'blocked-by-org-policy',
          scope: 'metadata',
          organizationNames: [],
        },
      };
    }
    const revisionAtCheck = this.policyRevision;
    const signalAtCheck = this.policyAbortController.signal;
    let byOrg: StoredTelemetryEnforcementByOrganization =
      emptyTelemetryEnforcementByOrganization();
    if (governingOrg !== null) {
      if (!this.cloudAccount) {
        return {
          allowed: false,
          result: {
            status: 'blocked-by-org-policy',
            scope: 'metadata',
            organizationNames: [],
          },
        };
      }
      try {
        const read = await this.cloudAccount.authority.read();
        if (read.kind !== 'ok') {
          throw new Error('Cloud account storage unavailable');
        }
        if (
          read.record &&
          isTelemetryEnforcementUnavailable(read.record.entry)
        ) {
          throw new Error('Organization telemetry policy is unavailable.');
        }
        byOrg = read.record
          ? resolveTelemetryEnforcementByOrganizationFromAccount({
              enforcedSettings: read.record.enforcedSettings,
            })
          : emptyTelemetryEnforcementByOrganization();
      } catch (error) {
        this.recordAppDiagnostic({
          version: 1,
          timestamp: new Date(this.now()).toISOString(),
          kind: 'telemetry_enforcement_read_failed',
          reason: diagnosticReason,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          allowed: false,
          result: {
            status: 'blocked-by-org-policy',
            scope: 'metadata',
            organizationNames: [],
          },
        };
      }
    }
    const normalizedGoverningOrg = governingOrg
      ? normalizeUuid(governingOrg)
      : null;
    const orgPolicy = normalizedGoverningOrg
      ? byOrg.get(normalizedGoverningOrg)
      : undefined;
    const enforcement = enforcementForOrganization(byOrg, governingOrg);
    const requiredScopes: readonly TelemetryScopeKey[] = includePlansScope
      ? ['transcripts', 'metadata', 'plans']
      : ['transcripts', 'metadata'];
    for (const scope of requiredScopes) {
      if (enforcement.prohibited[scope]) {
        return {
          allowed: false,
          result: {
            status: 'blocked-by-org-policy',
            scope,
            organizationNames: orgPolicy ? [orgPolicy.organizationName] : [],
          },
        };
      }
    }
    return {
      allowed: true,
      includePlans: !enforcement.prohibited.plans,
      policyRevision: revisionAtCheck,
      policySignal: signalAtCheck,
    };
  }

  /**
   * Desktop's `runs:share-eligibility` probe (CAN-9910): whether a chat's run
   * can be shared at all, without any of the share work and without sending
   * anything to the hosted service.
   *
   * Org policy is judged first, exactly as `ingestSessionForShare` judges it
   * (an unresolvable owner or an unreadable policy blocks), and is reported
   * ahead of `no-activity` because it is the more actionable explanation. The
   * share target's lapsed-billing reason is not judged here: the probe runs
   * before an audience is chosen, and the share reports it.
   *
   * Then the chat needs a finished audit entry inside the saved retention
   * window, which is what a run is built from. An audit history the scan
   * cannot read is not proof of absence, so it answers shareable and the
   * share itself reports the real outcome.
   */
  async getShareEligibility(
    input: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly useSelectedContext?: boolean;
      readonly selectedOrganizationId?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<CoreConfigTelemetrySyncShareEligibilityResult> {
    await this.ensureStarted();
    const auditRetentionDays = await readAuditRetentionDaysFromDataRoot(
      this.dataRoot,
    );
    const currentWorktreeId = worktreeIdForSavedReference(
      input.projectId,
      input.worktreeId,
    );
    const owner = await this.resolveShareOwner(input, currentWorktreeId);
    if (owner.kind === 'unknown') {
      return {
        shareable: false,
        reason: 'blocked-by-org-policy',
        auditRetentionDays,
        blockedByOrganizationNames: [],
      };
    }
    const policy = await this.checkShareOrgPolicy(
      owner.kind === 'organization' ? owner.organizationId : null,
      false,
      'share-eligibility',
    );
    if (!policy.allowed) {
      return {
        shareable: false,
        reason: 'blocked-by-org-policy',
        auditRetentionDays,
        blockedByOrganizationNames: policy.result.organizationNames,
      };
    }
    signal?.throwIfAborted();
    const scan = await loadFinishedChatEntriesFromDataRoot(
      this.dataRoot,
      input.projectId,
      input.worktreeId,
      input.chatId,
      { stopAtFirstFinished: true, ...(signal ? { signal } : {}) },
    );
    return scan.truncated || scan.entries.length > 0
      ? { shareable: true, auditRetentionDays }
      : { shareable: false, reason: 'no-activity', auditRetentionDays };
  }

  async ingestSessionForShare(
    input: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly useSelectedContext?: boolean;
      readonly selectedOrganizationId?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<CoreConfigTelemetrySyncIngestSessionResult> {
    await this.ensureStarted();
    const currentWorktreeId = worktreeIdForSavedReference(
      input.projectId,
      input.worktreeId,
    );
    const owner = await this.resolveShareOwner(input, currentWorktreeId);
    if (owner.kind === 'unknown') {
      return {
        status: 'blocked-by-org-policy',
        scope: 'metadata',
        organizationNames: [],
      };
    }
    const governingOrg: string | null =
      owner.kind === 'organization' ? owner.organizationId : null;

    const initialPolicy = await this.checkShareOrgPolicy(
      governingOrg,
      false,
      'share-ingest',
    );
    if (!initialPolicy.allowed) {
      return initialPolicy.result;
    }
    const includePlans = initialPolicy.includePlans;

    // Include tracked-source provenance on private Share Run pieces so the
    // server's source-organization policy check protects org-owned workspaces.
    const workspaceOwner = await this.loadWorkspaceOwner(
      input.projectId,
      currentWorktreeId,
    );
    if (workspaceOwner.kind === 'unknown') {
      return {
        status: 'blocked-by-org-policy',
        scope: 'metadata',
        organizationNames: [],
      };
    }
    const ownerBinding =
      workspaceOwner.kind === 'organization'
        ? workspaceOwner.binding
        : undefined;

    const meta = await this.resolveWorktreeMeta(
      input.projectId,
      currentWorktreeId,
    );
    if (!meta) return { status: 'no-activity' };

    const auditScan = await loadFinishedChatEntriesFromDataRoot(
      this.dataRoot,
      input.projectId,
      input.worktreeId,
      input.chatId,
      { signal },
    );
    if (auditScan.truncated) {
      return {
        status: 'incomplete',
        reason:
          auditScan.reason ??
          'Session audit history exceeded the safe share scan limit.',
      };
    }
    const entries = auditScan.entries;
    if (entries.length === 0) return { status: 'no-activity' };

    const workspaceLocalId = runShareClientLocalId(input.projectId);
    const pending = this.findPendingWorktree(
      input.projectId,
      currentWorktreeId,
    );
    const worktreeLocalId = runShareClientLocalId(
      pending?.publishedWorktreeId ??
        worktreePublishedId(input.projectId, input.worktreeId),
    );
    const workspaceName = clampText(
      redactSecrets(meta.workspaceName),
      MAX_TELEMETRY_NAME_LENGTH,
    );
    const branchName = clampText(
      redactSecrets(meta.branchName),
      MAX_TELEMETRY_LABEL_LENGTH,
    );

    const buildShareRequest = (
      batchTurns: TelemetryTurnPayload[],
      batchPlans: TelemetryPlanPayload[],
    ): TelemetryIngestRequest => ({
      shareScope: 'private',
      fullSession: true,
      workspace: {
        clientLocalId: workspaceLocalId,
        name: workspaceName,
        workspaceType: meta.workspaceType,
        ...(ownerBinding !== undefined
          ? {
              sourceOrganizationId: ownerBinding.organizationId,
              sourceProjectId: ownerBinding.projectId,
            }
          : {}),
        worktrees: [
          {
            clientLocalId: worktreeLocalId,
            branchName,
            ...(meta.status ? { status: meta.status } : {}),
            ...(meta.createdAt ? { clientCreatedAt: meta.createdAt } : {}),
            ...(batchTurns.length > 0 ? { turns: batchTurns } : {}),
            ...(batchPlans.length > 0 ? { plans: batchPlans } : {}),
          },
        ],
      },
    });

    // Preflight and validate ALL selected turns (and their transcript sidecars)
    // AND tracked plans BEFORE the first upload piece so a late unreadable or
    // truncated sidecar can never partially overwrite an existing share.
    const preparedTurns: Array<{
      readonly payload: TelemetryTurnPayload;
      readonly bytes: number;
    }> = [];
    let totalPreparedBytes = 0;
    for (const entry of entries) {
      signal?.throwIfAborted();
      const transcriptResult = await loadTranscriptBodyDetailedFromDataRoot(
        this.dataRoot,
        entry,
      );
      if (transcriptResult.kind === 'incomplete') {
        return {
          status: 'incomplete',
          reason: transcriptResult.reason,
        };
      }
      const transcriptBody =
        transcriptResult.kind === 'ok' ? transcriptResult.body : undefined;
      const clip = { body: false };
      const payload = mapAuditEntryToTurnPayload(entry, {
        transcriptBody,
        maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES,
        onBodyClipped: () => {
          clip.body = true;
        },
      });
      if (!payload) {
        // Non-turn audit events are skipped. A real turn (any provider) or a
        // transcript that cannot be shared as a turn would be lost, so the
        // share is incomplete.
        if (transcriptBody !== undefined || isTelemetryTurnAuditEntry(entry)) {
          return {
            status: 'incomplete',
            reason: 'A turn in this session cannot be shared by this version.',
          };
        }
        continue;
      }
      if (clip.body) {
        return {
          status: 'incomplete',
          reason:
            'A turn transcript in this session exceeds the share size limit.',
        };
      }
      const turnBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      totalPreparedBytes += turnBytes;
      if (totalPreparedBytes > MAX_SHARE_STAGED_BYTES) {
        return {
          status: 'incomplete',
          reason: 'Session content exceeded the safe share size limit.',
        };
      }
      preparedTurns.push({ payload, bytes: turnBytes });
    }

    if (preparedTurns.length === 0) return { status: 'no-activity' };

    const trackedPlansResult = includePlans
      ? await listTrackedPlansDetailedFromDataRoot(
          this.dataRoot,
          input.projectId,
          currentWorktreeId,
        )
      : { plans: [], truncated: false };
    if (trackedPlansResult.truncated) {
      return {
        status: 'incomplete',
        reason:
          trackedPlansResult.reason ??
          'Tracked plans could not be read for sharing.',
      };
    }
    const scrubBotPlans =
      botMemoryOriginForProject(input.projectId) !== 'other';
    // Only this chat's plans (and unattributed ones) are shared: every plan is
    // stamped with the shared chat's id, so a plan another chat owns would be
    // exposed to this run's audience. Eligible plans all go to the request
    // splitter, which batches past the per-request plan cap; a plan body that
    // would be clipped, or more plans than the viewer shows, makes the share
    // incomplete instead of uploading part of it.
    const eligiblePlans = trackedPlansResult.plans.filter(
      (plan) => plan.chatId === undefined || plan.chatId === input.chatId,
    );
    if (eligiblePlans.length > MAX_SHARE_RUN_PLANS) {
      return {
        status: 'incomplete',
        reason: 'This session has more plans than a shared run can show.',
      };
    }
    const planClip = { body: false };
    const plans: TelemetryPlanPayload[] = eligiblePlans.map((plan) =>
      mapTrackedPlanToPlanPayload(plan, {
        clientChatId: input.chatId,
        maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES,
        scrubBotMemory: scrubBotPlans,
        onBodyClipped: () => {
          planClip.body = true;
        },
      }),
    );
    if (planClip.body) {
      return {
        status: 'incomplete',
        reason: 'A plan in this session exceeds the share size limit.',
      };
    }
    for (const plan of plans) {
      totalPreparedBytes += Buffer.byteLength(JSON.stringify(plan), 'utf8');
    }
    if (totalPreparedBytes > MAX_SHARE_STAGED_BYTES) {
      return {
        status: 'incomplete',
        reason: 'Session content exceeded the safe share size limit.',
      };
    }

    let pieceCounter = 0;
    let batchTurns: TelemetryTurnPayload[] = [];
    let batchBytes = 0;
    let blockedMidShare: CoreConfigTelemetrySyncIngestSessionResult | null =
      null;

    const flushShareBatch = async (
      turnsToSend: TelemetryTurnPayload[],
      plansToSend: TelemetryPlanPayload[],
    ): Promise<boolean> => {
      if (turnsToSend.length === 0 && plansToSend.length === 0) return true;
      const pieces = splitTelemetryIngestRequest(
        buildShareRequest(turnsToSend, plansToSend),
        MAX_TELEMETRY_INGEST_BATCH_BYTES,
      );
      for (const piece of pieces) {
        signal?.throwIfAborted();
        const pieceHasPlans =
          (piece.workspace.worktrees?.[0]?.plans?.length ?? 0) > 0;
        const piecePolicy = await this.checkShareOrgPolicy(
          governingOrg,
          pieceHasPlans,
          'share-ingest',
        );
        if (!piecePolicy.allowed) {
          blockedMidShare = piecePolicy.result;
          return false;
        }
        const index = pieceCounter;
        pieceCounter += 1;
        await this.postTelemetryIngest(
          piece,
          `share:${input.projectId}:${currentWorktreeId}:${input.chatId}:${index}`,
          signal,
          piecePolicy.policySignal,
        );
      }
      return true;
    };

    try {
      for (const { payload, bytes: turnBytes } of preparedTurns) {
        signal?.throwIfAborted();
        if (
          batchTurns.length > 0 &&
          (batchBytes + turnBytes > MAX_TELEMETRY_INGEST_BATCH_BYTES ||
            batchTurns.length >= MAX_TELEMETRY_TURNS_PER_WORKTREE)
        ) {
          const ok = await flushShareBatch(batchTurns, []);
          if (!ok && blockedMidShare !== null) return blockedMidShare;
          batchTurns = [];
          batchBytes = 0;
        }
        batchTurns.push(payload);
        batchBytes += turnBytes;
      }

      const ok = await flushShareBatch(batchTurns, plans);
      if (!ok && blockedMidShare !== null) return blockedMidShare;
    } catch (error) {
      if (
        error instanceof CloudUploadError &&
        error.status === 403 &&
        error.serverCode === TELEMETRY_SCOPE_PROHIBITED_CODE
      ) {
        this.triggerEnforcedSettingsReprobe();
        const scopeKeys: readonly TelemetryScopeKey[] = [
          'transcripts',
          'plans',
          'metadata',
          'summaries',
        ];
        const rejectedScope = scopeKeys.find(
          (candidate) => candidate === error.serverScope,
        );
        return {
          status: 'blocked-by-org-policy',
          scope: rejectedScope ?? 'transcripts',
          organizationNames: [],
        };
      }
      throw error;
    }
    return { status: 'ok', workspaceLocalId, worktreeLocalId };
  }

  // -------------------------------------------------------------------------
  // Persistence (SOLE WRITER of sync-map.json and queue.jsonl)
  // -------------------------------------------------------------------------

  private enqueueIo<T>(task: () => Promise<T>): Promise<T> {
    const run = this.ioChain.then(task, task);
    this.ioChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private persistQueue(): Promise<void> {
    return this.enqueueIo(async () => {
      const lines: string[] = [];
      let totalBytes = 0;
      for (const entry of Array.from(this.pending.values())) {
        const serialized = serializePendingWorktreeLine(entry);
        const lineBytes = Buffer.byteLength(serialized, 'utf8') + 1;
        if (totalBytes + lineBytes > MAX_QUEUE_BYTES) {
          throw new Error(
            `Telemetry sync queue exceeded ${MAX_QUEUE_BYTES} byte persistence invariant`,
          );
        }
        lines.push(serialized);
        totalBytes += lineBytes;
      }
      await atomicWriteFile(
        this.queueFilePath,
        lines.length > 0 ? `${lines.join('\n')}\n` : '',
        { mode: 0o600, dataRoot: this.dataRoot },
      );
    });
  }

  private async readConfinedAndNormalizeMode(
    filePath: string,
    maxBytes: number,
  ): Promise<string> {
    const { handle, mode } = await openConfinedRegularFile(
      this.dataRoot,
      filePath,
      maxBytes,
      { rejectHardLinks: true },
    );
    try {
      if (process.platform !== 'win32' && (mode & 0o777) !== 0o600) {
        await handle.chmod(0o600).catch(() => undefined);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(
          chunkBuf,
          0,
          chunkBuf.length,
          null,
        );
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) {
          throw new Error(`File exceeded ${maxBytes} bytes during read`);
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async quarantineCorruptFile(
    filePath: string,
    reason: string,
  ): Promise<void> {
    if (this.disposing || this.disposed) return;
    try {
      const confined = await assertConfinedNoSymlinkPath(
        this.dataRoot,
        filePath,
      );
      const damagedPath = `${confined}.damaged-${this.now()}`;
      await assertConfinedNoSymlinkPath(this.dataRoot, damagedPath, {
        allowMissing: true,
      });
      await rename(confined, damagedPath).catch(() => undefined);
    } catch {
      // Refuse to touch symlinked or out-of-root targets during quarantine.
      return;
    }
    this.recordAppDiagnostic({
      version: 1,
      timestamp: new Date(this.now()).toISOString(),
      kind: 'telemetry_sync_file_quarantined',
      reason,
    });
  }

  private async loadQueue(): Promise<void> {
    if (this.disposing || this.disposed) return;
    let raw: string;
    try {
      raw = await this.readConfinedAndNormalizeMode(
        this.queueFilePath,
        MAX_QUEUE_RECOVERY_BYTES,
      );
    } catch (error) {
      if (this.disposing || this.disposed) return;
      const code: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'code')
          : undefined;
      if (code === 'ENOENT') return;
      await this.quarantineCorruptFile(
        this.queueFilePath,
        `queue.jsonl could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (this.disposing || this.disposed) return;
    let needsRewrite = Buffer.byteLength(raw, 'utf8') > MAX_QUEUE_BYTES;
    let sawCorruption = false;
    for (const line of raw.split('\n')) {
      if (this.disposing || this.disposed) return;
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        let parsedUnknown: unknown;
        try {
          parsedUnknown = JSON.parse(trimmed);
        } catch {
          sawCorruption = true;
          continue;
        }
        if (!isPersistedPendingWorktree(parsedUnknown)) {
          sawCorruption = true;
          continue;
        }
        const parsed = parsedUnknown;
        if (
          parsed.version !== QUEUE_LINE_VERSION ||
          !parsed.projectId ||
          !parsed.worktreeId ||
          typeof parsed.workspaceName !== 'string' ||
          typeof parsed.branchName !== 'string' ||
          (parsed.workspaceType !== 'single-repo' &&
            parsed.workspaceType !== 'multi-repo' &&
            parsed.workspaceType !== 'cowork')
        ) {
          sawCorruption = true;
          continue;
        }
        if (this.isWorktreeDeleted(parsed.projectId, parsed.worktreeId)) {
          needsRewrite = true;
          continue;
        }
        const collections: unknown[] = [
          parsed.turns,
          parsed.plans,
          parsed.pullRequests,
          parsed.pipelineRuns,
          parsed.summarySnapshots,
          ...Object.values(parsed.items ?? {}),
        ];
        if (
          collections.some(
            (items) => items !== undefined && !Array.isArray(items),
          )
        ) {
          sawCorruption = true;
          continue;
        }
        const sanitizedMeta = sanitizeWorktreeMeta({
          workspaceName: parsed.workspaceName,
          workspaceType: parsed.workspaceType,
          branchName: parsed.branchName,
          status:
            parsed.status === 'active' || parsed.status === 'done'
              ? parsed.status
              : undefined,
          createdAt:
            typeof parsed.createdAt === 'string' ? parsed.createdAt : undefined,
        });
        if (
          sanitizedMeta.workspaceName !== parsed.workspaceName ||
          sanitizedMeta.branchName !== parsed.branchName
        ) {
          needsRewrite = true;
        }
        const publishedWorktreeId =
          typeof parsed.publishedWorktreeId === 'string' &&
          parsed.publishedWorktreeId.length > 0
            ? parsed.publishedWorktreeId
            : worktreePublishedId(parsed.projectId, parsed.worktreeId);
        const existingPending = this.findPendingWorktree(
          parsed.projectId,
          parsed.worktreeId,
        );
        if (!existingPending && this.pending.size >= MAX_PENDING_WORKTREES) {
          needsRewrite = true;
          continue;
        }
        const projectId = parsed.projectId;
        const scrubTurn = (
          turn: TelemetryTurnPayload,
        ): TelemetryTurnPayload => {
          const sanitized = sanitizeTurnPayload(turn, projectId);
          if (
            (sanitized.body === undefined &&
              sanitized.contentHash === undefined) ||
            !isWorkflowAuditTranscriptLike({
              eventType: sanitized.eventType,
              projectId,
              id: sanitized.clientTurnId,
            })
          ) {
            return sanitized;
          }
          return stripTurnBody(sanitized);
        };

        // Stage the entire line on a single candidate worktree so hydration is
        // O(N), preserves explicit metadata targets, and never creates a ghost
        // metadata-only entry when every item on the line is corrupt.
        const candidate: PendingWorktree = existingPending
          ? clonePendingWorktree(existingPending)
          : {
              projectId: parsed.projectId,
              worktreeId: parsed.worktreeId,
              publishedWorktreeId,
              turns: new Map(),
              plans: new Map(),
              pullRequests: new Map(),
              pipelineRuns: new Map(),
              summarySnapshots: new Map(),
              attention: new Map(),
              summaries: new Map(),
              metadata: new Map(),
              ...sanitizedMeta,
            };
        candidate.workspaceName = sanitizedMeta.workspaceName;
        candidate.workspaceType = sanitizedMeta.workspaceType;
        candidate.branchName = sanitizedMeta.branchName;
        candidate.status = sanitizedMeta.status;
        candidate.createdAt = sanitizedMeta.createdAt;
        candidate.consecutiveServerRejections =
          typeof parsed.consecutiveServerRejections === 'number' &&
          Number.isFinite(parsed.consecutiveServerRejections) &&
          parsed.consecutiveServerRejections > 0
            ? Math.floor(parsed.consecutiveServerRejections)
            : undefined;
        candidate.firstRejectionAt =
          typeof parsed.firstRejectionAt === 'string'
            ? parsed.firstRejectionAt
            : undefined;

        const oldItems = existingPending
          ? countPendingWorktreeItems(existingPending)
          : 0;
        const otherItems = this.totalQueuedItemCount() - oldItems;
        const oldBytes = existingPending
          ? reservedPendingWorktreeLineBytes(existingPending)
          : 0;
        const otherBytes = this.reservedPendingQueueBytes() - oldBytes;
        let restoredAnyValidItem = false;

        const fitsBudget = (): boolean => {
          if (
            otherItems + countPendingWorktreeItems(candidate) >
            MAX_TOTAL_QUEUED_ITEMS
          ) {
            return false;
          }
          const nextBytes = reservedPendingWorktreeLineBytes(candidate);
          return otherBytes + nextBytes <= MAX_QUEUE_BYTES;
        };

        const restore = <T>(
          selectMap: (entry: PendingWorktree) => Map<string, PendingItem<T>>,
          items: readonly unknown[] | undefined,
          legacy: readonly unknown[],
          isValid: (value: unknown) => value is T,
          id: (value: T) => string,
          sanitize: (value: T) => T,
          countsAsData = true,
        ): void => {
          const targetMap = selectMap(candidate);
          if (items) {
            for (const rawItem of items) {
              if (
                !isPlainRecord(rawItem) ||
                typeof rawItem['id'] !== 'string' ||
                rawItem['id'].length === 0 ||
                !isValid(rawItem['value'])
              ) {
                sawCorruption = true;
                continue;
              }
              const itemId = rawItem['id'];
              let cleaned: T;
              try {
                const beforeJson = JSON.stringify(rawItem['value']);
                cleaned = sanitize(rawItem['value']);
                const afterJson = JSON.stringify(cleaned);
                if (beforeJson !== afterJson) needsRewrite = true;
              } catch {
                sawCorruption = true;
                continue;
              }
              const rawOrg = rawItem['targetOrganizationId'];
              const rawCaptured = rawItem['capturedAt'];
              const orgTarget =
                typeof rawOrg === 'string' && rawOrg.length > 0
                  ? rawOrg
                  : OWNER_ROUTED;
              const itemKey = pendingItemKey(itemId, orgTarget);
              const previousItem = targetMap.get(itemKey);
              queueItem(
                targetMap,
                itemId,
                cleaned,
                orgTarget,
                rawItem['memoryExcluded'] === true,
                typeof rawCaptured === 'string'
                  ? rawCaptured
                  : '1970-01-01T00:00:00.000Z',
                this.now,
              );
              if (!fitsBudget()) {
                if (previousItem !== undefined) {
                  targetMap.set(itemKey, previousItem);
                } else {
                  targetMap.delete(itemKey);
                }
                needsRewrite = true;
                break;
              }
              if (countsAsData) restoredAnyValidItem = true;
            }
          } else {
            for (const rawValue of legacy) {
              if (!isValid(rawValue)) {
                sawCorruption = true;
                continue;
              }
              let cleaned: T;
              try {
                const beforeJson = JSON.stringify(rawValue);
                cleaned = sanitize(rawValue);
                const afterJson = JSON.stringify(cleaned);
                if (beforeJson !== afterJson) needsRewrite = true;
              } catch {
                sawCorruption = true;
                continue;
              }
              const itemId = id(cleaned);
              const itemKey = pendingItemKey(itemId, OWNER_ROUTED);
              const previousItem = targetMap.get(itemKey);
              queueItem(
                targetMap,
                itemId,
                cleaned,
                OWNER_ROUTED,
                undefined,
                '1970-01-01T00:00:00.000Z',
                this.now,
              );
              if (!fitsBudget()) {
                if (previousItem !== undefined) {
                  targetMap.set(itemKey, previousItem);
                } else {
                  targetMap.delete(itemKey);
                }
                needsRewrite = true;
                break;
              }
              if (countsAsData) restoredAnyValidItem = true;
            }
          }
        };

        restore(
          (entry) => entry.turns,
          parsed.items?.turns,
          parsed.turns ?? [],
          isValidStoredTurn,
          (turn) => turn.clientTurnId,
          scrubTurn,
        );
        restore(
          (entry) => entry.plans,
          parsed.items?.plans,
          parsed.plans ?? [],
          isValidStoredPlan,
          (plan) => plan.clientPlanId,
          (plan) => sanitizePlanPayload(plan, projectId),
        );
        restore(
          (entry) => entry.pullRequests,
          parsed.items?.pullRequests,
          parsed.pullRequests ?? [],
          isValidStoredPullRequest,
          (pr) => pullRequestKey(pr.repoId, pr.prNumber),
          sanitizePullRequestPayload,
        );
        restore(
          (entry) => entry.pipelineRuns,
          parsed.items?.pipelineRuns,
          parsed.pipelineRuns ?? [],
          isValidStoredPipelineRun,
          (run) => run.clientPipelineRunId,
          sanitizePipelineRunPayload,
        );
        restore(
          (entry) => entry.summaries,
          parsed.items?.summaries,
          parsed.summary === undefined ? [] : [parsed.summary],
          (value): value is string => typeof value === 'string',
          () => 'summary',
          (summary) => sanitizeSummaryText(summary, projectId),
        );
        restore(
          (entry) => entry.summarySnapshots,
          parsed.items?.summarySnapshots,
          parsed.summarySnapshots ?? [],
          isValidStoredSummarySnapshot,
          (snapshot) => snapshot.clientSnapshotId,
          (snapshot) => ({
            ...snapshot,
            summary: sanitizeSummaryText(snapshot.summary, projectId),
          }),
        );
        const hasExplicitDirtyMetadata =
          parsed.metaDirty === true ||
          (parsed.items?.metadata?.some(
            (item) =>
              isPlainRecord(item) &&
              isPlainRecord(item['value']) &&
              item['value']['dirty'] === true,
          ) ??
            false);
        restore(
          (entry) => entry.metadata,
          parsed.items?.metadata,
          [
            {
              ...sanitizedMeta,
              dirty: parsed.metaDirty,
            },
          ],
          isValidStoredMetadata,
          () => 'metadata',
          (meta) => ({ ...sanitizeWorktreeMeta(meta), dirty: meta.dirty }),
          hasExplicitDirtyMetadata,
        );
        if (!restoredAnyValidItem && !existingPending) {
          needsRewrite = true;
          continue;
        }
        if (candidate.metadata.size === 0) {
          queueItem(
            candidate.metadata,
            'metadata',
            sanitizedMeta,
            OWNER_ROUTED,
            undefined,
            undefined,
            this.now,
          );
          if (!fitsBudget()) {
            needsRewrite = true;
            continue;
          }
        }
        const key = existingPending
          ? pendingWorktreeKey(existingPending)
          : worktreeKey(parsed.projectId, parsed.worktreeId);
        this.pending.set(key, candidate);
        for (const { value: pr } of Array.from(
          candidate.pullRequests.values(),
        )) {
          if (pr.prUrl && pr.prUrl.length > 0) {
            this.claimedPullRequests.set(pr.prUrl, key);
          }
        }
      } catch {
        sawCorruption = true;
      }
    }
    if (this.disposing || this.disposed) return;
    if (sawCorruption) {
      if (this.pending.size === 0) {
        await this.quarantineCorruptFile(
          this.queueFilePath,
          'queue.jsonl contained corrupt records',
        );
      } else {
        await this.rewriteScrubbedQueue();
      }
    } else if (needsRewrite) {
      await this.rewriteScrubbedQueue();
    }
  }

  private async rewriteScrubbedQueue(): Promise<void> {
    if (this.disposing || this.disposed) return;
    try {
      await this.persistQueue();
      this.scrubbedQueueRewritePending = false;
    } catch {
      this.scrubbedQueueRewritePending = true;
    }
  }

  /**
   * Ensure `sync-map.json` never exceeds `MAX_SYNC_MAP_BYTES` on write so the
   * service can never write a map that `loadSyncMap()` later rejects. Evicts
   * oldest non-tombstone workspace/worktree deduplication state first while
   * preserving `deletedWorktrees` tombstones.
   */
  private serializeBoundedSyncMap(): string {
    let serialized = JSON.stringify(this.syncMap, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_SYNC_MAP_BYTES) {
      return serialized;
    }
    for (const [projectId, workspace] of Object.entries(
      this.syncMap.workspaces,
    )) {
      for (const wtId of Object.keys(workspace.worktrees)) {
        delete workspace.worktrees[wtId];
        if (Object.keys(workspace.worktrees).length === 0) {
          delete this.syncMap.workspaces[projectId];
        }
        serialized = JSON.stringify(this.syncMap, null, 2);
        if (Buffer.byteLength(serialized, 'utf8') <= MAX_SYNC_MAP_BYTES) {
          return serialized;
        }
      }
      delete this.syncMap.workspaces[projectId];
      serialized = JSON.stringify(this.syncMap, null, 2);
      if (Buffer.byteLength(serialized, 'utf8') <= MAX_SYNC_MAP_BYTES) {
        return serialized;
      }
    }
    serialized = JSON.stringify(this.syncMap, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SYNC_MAP_BYTES) {
      throw new Error(
        `Telemetry sync map exceeded ${MAX_SYNC_MAP_BYTES} byte persistence bound`,
      );
    }
    return serialized;
  }

  private saveSyncMap(
    options: { readonly durable?: boolean } = {},
  ): Promise<void> {
    if (this.lastSyncedAt !== null) {
      this.syncMap.lastSyncedAt = this.lastSyncedAt;
    } else {
      delete this.syncMap.lastSyncedAt;
    }
    if (this.lastErrorAt !== null) {
      this.syncMap.lastErrorAt = this.lastErrorAt;
    } else {
      delete this.syncMap.lastErrorAt;
    }
    if (this.lastError !== null) {
      this.syncMap.lastError = this.lastError;
    } else {
      delete this.syncMap.lastError;
    }
    return this.enqueueIo(async () => {
      const serialized = this.serializeBoundedSyncMap();
      await atomicWriteFile(this.syncMapFilePath, serialized, {
        mode: 0o600,
        dataRoot: this.dataRoot,
        ...(options.durable === true ? { durable: true } : {}),
      });
    });
  }

  private async loadSyncMap(): Promise<void> {
    if (this.disposing || this.disposed) return;
    try {
      const raw = await this.readConfinedAndNormalizeMode(
        this.syncMapFilePath,
        MAX_SYNC_MAP_BYTES,
      );
      if (this.disposing || this.disposed) return;
      const parsed: unknown = JSON.parse(raw);
      const sanitized = sanitizeSyncMapFile(parsed);
      if (sanitized !== null) {
        this.syncMap = sanitized.map;
        this.lastSyncedAt = sanitized.map.lastSyncedAt ?? null;
        this.lastError = sanitized.map.lastError ?? null;
        this.lastErrorAt = sanitized.map.lastErrorAt ?? null;
        if (sanitized.map.deletedWorktrees) {
          for (const key of Object.keys(sanitized.map.deletedWorktrees)) {
            this.deletedWorktrees.add(key);
          }
        }
        if (sanitized.changed && !this.disposing && !this.disposed) {
          await this.saveSyncMap().catch(() => undefined);
        }
      } else {
        await this.quarantineCorruptFile(
          this.syncMapFilePath,
          'sync-map.json had invalid schema',
        );
      }
    } catch (error) {
      if (this.disposing || this.disposed) return;
      const code: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'code')
          : undefined;
      if (code === 'ENOENT') return;
      await this.quarantineCorruptFile(
        this.syncMapFilePath,
        `sync-map.json could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Resolves only once write admission is closed, startup hydration and
   * admitted mutations have finished, in-flight uploads have been aborted, and
   * every queued disk write (`ioChain`) has completed. Daemon shutdown holds
   * its published endpoint until this settles (CAN-9905).
   */
  settle(): Promise<void> {
    if (!this.disposePromise && !this.disposing && !this.disposed) {
      void this.dispose().catch(() => undefined);
    }
    return this.settledPromise;
  }

  async dispose(signal?: AbortSignal): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.runDispose();
    }
    if (!signal) {
      await this.disposePromise;
      return;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = (): void => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      const done = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      void this.disposePromise?.then(done, done);
    });
  }

  private async runDispose(): Promise<void> {
    if (this.disposed) {
      this.settleResolve();
      return;
    }
    this.acceptingWrites = false;
    this.disposing = true;
    try {
      this.resolveQueueReady();
      for (const timer of Array.from(this.debounceTimers.values())) {
        clearTimeout(timer);
      }
      this.debounceTimers.clear();
      try {
        this.unsubscribeAccountChanged?.();
      } catch {
        // Ignore teardown listener failures so shutdown settles cleanly.
      }
      this.unsubscribeAccountChanged = null;
      try {
        this.unsubscribePauseMonitor?.();
      } catch {
        // Ignore teardown listener failures so shutdown settles cleanly.
      }
      this.unsubscribePauseMonitor = null;
      try {
        this.pauseMonitor.dispose();
      } catch {
        // Ignore teardown listener failures so shutdown settles cleanly.
      }
      if (!this.shutdownAbortController.signal.aborted) {
        this.shutdownAbortController.abort(
          new Error('Telemetry sync shutting down'),
        );
      }
      if (!this.policyAbortController.signal.aborted) {
        this.policyAbortController.abort(
          new Error('Telemetry sync shutting down'),
        );
      }
      // Wait for any in-flight startup hydration and policy refresh to exit
      // before draining admitted mutations, flushes, and disk writes so
      // shutdown cannot release the published endpoint while work is still
      // reading or rewriting disk.
      if (this.startPromise !== null) {
        await this.startPromise.catch(() => undefined);
      }
      if (this.policyRefreshPromise !== null) {
        await this.policyRefreshPromise.catch(() => undefined);
      }
      // Wait for every already-admitted mutation to reach its exit/write before
      // draining admissionChain, flushChain, and ioChain so no late write can
      // land after settle().
      while (this.activeMutations.size > 0) {
        await Promise.allSettled(Array.from(this.activeMutations));
      }
      await this.flushChain.catch(() => undefined);
      await this.admissionChain.catch(() => undefined);
      await this.ioChain.catch(() => undefined);
    } finally {
      this.disposed = true;
      this.rawStatusListeners.clear();
      this.snapshotListeners.clear();
      this.settleResolve();
    }
  }
}
