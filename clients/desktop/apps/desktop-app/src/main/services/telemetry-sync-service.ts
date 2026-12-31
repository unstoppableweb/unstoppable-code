import { createHash } from 'node:crypto';
import {
  MAX_TELEMETRY_CLIENT_ID_LENGTH,
  MAX_TELEMETRY_LABEL_LENGTH,
  TELEMETRY_SCOPE_PROHIBITED_CODE,
  type PrStateValue,
  type TelemetryAttentionReason,
  type TelemetryAttentionState,
  type TelemetryPullRequestPayload,
} from '@canopy/protocol';
import type { CoreConfigTelemetrySyncIngestEventParams } from '@canopy/protocol/canopy-core';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import {
  clampId,
  mapAuditEntryToTurnPayload,
  mapPipelineRunUsageEventToPayload,
  mapTrackedPlanToPlanPayload,
  mapWorktreePrStatusToPayloads,
  mapWorktreeSummaryToText,
} from '@canopy/desktop-shared/lib/telemetry-mapping';
import type { OrgTelemetryEnforcement } from '@canopy/desktop-shared/lib/telemetry-enforcement';
import type {
  TelemetryScopeKey,
  TelemetrySharingVisibility,
  TelemetrySyncStatus,
  TrackedPlanData,
  WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import type {
  AgentAuditEntry,
  AgentAuditTranscriptInjectedPromptRecord,
  AgentObservabilityUpdateEvent,
} from '@canopy/execution-engine/types/observability';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  clearTelemetryHostContextProvider,
  drainTelemetryWorktreeForDeletionInDaemon,
  enqueueReconciledPullRequestsInDaemon,
  ensureTelemetryHostContextInDaemon,
  flushTelemetryWorktreeNowInDaemon,
  getTelemetryReconcileStateInDaemon,
  ingestTelemetryEventInDaemon,
  ingestTelemetrySessionForShareInDaemon,
  recordTelemetryAttentionInDaemon,
  recordTelemetryUserActivityInDaemon,
  refreshTelemetryPreferencesInDaemon,
  refreshTelemetryWorktreeMetadataInDaemon,
  registerTelemetrySyncBeforeTeardownFlush,
  setTelemetryHostContextProvider,
  subscribeDaemonTelemetrySyncReconnected,
  subscribeTelemetrySyncSnapshotsInDaemon,
  syncTelemetryNowInDaemon,
  type TelemetryHostContextPayload,
} from '../lib/daemon-telemetry-sync-route';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  addPipelineRunCompletionListener,
  removePipelineRunCompletionListener,
  type PipelineRunCompletionEvent,
} from '../lib/pipeline-run-completion-emitter';
import {
  addPlanContentChangeListener,
  addPlanShareChangeListener,
  removePlanContentChangeListener,
  removePlanShareChangeListener,
} from '../lib/plan-persistence';
import {
  addWorktreePrStatusChangeListener,
  removeWorktreePrStatusChangeListener,
} from '../lib/pr-status-change-emitter';
import { spaceNotificationProducerId } from '../lib/space-notification-ref';
import {
  addWorktreeSummaryChangeListener,
  removeWorktreeSummaryChangeListener,
} from '../lib/worktree-summary-persistence';
import { allowsAutomaticCall } from '../local-only/policy';
import {
  botMemoryOriginForAuditEntry,
  redactBotMemoryTranscript,
} from '../memory/local/bot-memory-remote';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import { getObservabilityService } from '../observability';
import { projectWorkflowAuditEntry } from '../observability/workflow-audit-projection';
import { isWorkflowAuditTranscript } from '../observability/workflow-transcripts';
import {
  PR_RECONCILIATION_INTERVAL_MS,
  PR_RECONCILIATION_STARTUP_DELAY_MS,
  reconcilePullRequests,
  type PrReconciliationResult,
} from './pr-telemetry-reconciler';
import type { TelemetrySyncHealthSnapshot } from './telemetry-sync-pause';

export const TELEMETRY_SYNC_DEBOUNCE_MS = 60_000;
export const TELEMETRY_SYNC_RETRY_DELAYS_MS: readonly number[] = [
  60_000, 120_000, 240_000, 480_000, 900_000,
];
export const MAX_TELEMETRY_CONSECUTIVE_SERVER_REJECTIONS = 10;
export { TELEMETRY_SCOPE_PROHIBITED_CODE };

export type IngestSessionForShareResult =
  | { status: 'ok'; workspaceLocalId: string; worktreeLocalId: string }
  | { status: 'no-activity' }
  | {
      status: 'blocked-by-org-policy';
      scope: TelemetryScopeKey;
      organizationNames: string[];
    }
  | { status: 'incomplete'; reason: string };

export interface TelemetrySummariesSharing {
  readonly visibility: TelemetrySharingVisibility;
  readonly prohibited: boolean;
}

export type TelemetryTurnWakeSource = (turn: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  startedAt: string;
  completedAt: string | undefined;
}) => Promise<boolean>;

export interface TelemetrySyncServiceDeps {
  getRelayDeviceId?: () => string | null;
  turnArmedWake?: TelemetryTurnWakeSource;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const DEFAULT_STATUS: TelemetrySyncStatus = {
  isSyncing: false,
  pendingCount: 0,
  sharingActive: false,
  lastSyncedAt: null,
  lastErrorAt: null,
  lastError: null,
  pausedReason: null,
};

const DEFAULT_SUMMARIES_SHARING: TelemetrySummariesSharing = {
  visibility: 'off',
  prohibited: true,
};

const MAX_IN_MEMORY_RETRY_EVENTS = 128;
const MAX_IN_MEMORY_RETRY_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_DELETION_DRAINS = 512;
const MAX_CONCURRENT_FORWARDS = 4;
const MAX_PENDING_FORWARD_TASKS = 64;
const RETRY_BUFFER_DELAYS_MS = [1_000, 2_000, 5_000, 10_000] as const;

function estimateRetryHandoverBytes(item: RetryableTelemetryHandover): number {
  try {
    return Buffer.byteLength(JSON.stringify(item), 'utf8');
  } catch {
    return 1024;
  }
}

type RetryableTelemetryHandover =
  | {
      readonly kind: 'ingest';
      readonly params: CoreConfigTelemetrySyncIngestEventParams;
    }
  | {
      readonly kind: 'attention';
      readonly params: {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
        readonly state: TelemetryAttentionState;
        readonly reason: TelemetryAttentionReason;
        readonly since?: string;
        readonly detail?: string;
      };
    };

function attentionChatKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `attention:${projectId}\0${worktreeId}\0${chatId}`;
}

function retryCoalesceKey(item: RetryableTelemetryHandover): string | null {
  if (item.kind === 'attention') {
    return attentionChatKey(
      item.params.projectId,
      item.params.worktreeId,
      item.params.chatId,
    );
  }
  const p = item.params;
  if (p.kind === 'turn') {
    return `turn:${p.projectId}\0${p.worktreeId}\0${p.turn.clientTurnId}`;
  }
  if (p.kind === 'plan') {
    return `plan:${p.projectId}\0${p.worktreeId}\0${p.plan.clientPlanId}`;
  }
  if (p.kind === 'summary') {
    return `summary:${p.projectId}\0${p.worktreeId}\0${p.snapshot?.clientSnapshotId ?? 'latest'}`;
  }
  if (p.kind === 'pipelineRun') {
    return `pipeline:${p.projectId}\0${p.worktreeId}\0${p.pipelineRun.clientPipelineRunId}`;
  }
  if (p.kind === 'pullRequests' && p.pullRequests.length === 1) {
    const pr = p.pullRequests[0];
    if (pr) {
      return `pr:${p.projectId}\0${p.worktreeId}\0${pr.repoId}\0${pr.prNumber}\0${pr.prUrl}`;
    }
  }
  return null;
}

function scrubAndClampAttentionDetail(
  detail: string | undefined,
): string | undefined {
  if (detail === undefined) return undefined;
  const cleaned = redactSecrets(detail).replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length <= MAX_TELEMETRY_LABEL_LENGTH
    ? cleaned
    : cleaned.slice(0, MAX_TELEMETRY_LABEL_LENGTH);
}

/**
 * Thin Electron main proxy to core-daemon's single-writer telemetry sync
 * engine (CAN-9905).
 *
 * This module owns NO durable queue, NO sync map, and NEVER writes
 * `sync-map.json` or `queue.jsonl`. It forwards main-process producers
 * (observability turns, plans, summaries, PR status, pipeline runs, host
 * context, PR reconciliation sweep) and main callers to
 * `core.config.telemetrySync.*`, and mirrors read-only status/summaries
 * snapshots from `core.config.telemetrySync.status.events`.
 */
export class TelemetrySyncService {
  private readonly getRelayDeviceId: () => string | null;
  private readonly turnArmedWake: TelemetryTurnWakeSource;

  private started = false;
  private disposing = false;
  private disposed = false;

  private status: TelemetrySyncStatus = DEFAULT_STATUS;
  private summariesSharing: TelemetrySummariesSharing =
    DEFAULT_SUMMARIES_SHARING;
  private lastSummariesSharingKey = 'off:true';
  private lastEnforcementKey = '';
  private readonly hostContextProvider =
    async (): Promise<TelemetryHostContextPayload> => {
      const relayDeviceId = this.getRelayDeviceId();
      const notificationProducerId = await import('../canopy-cloud/oauth-login')
        .then(({ getDesktopOAuthClientDeviceId }) =>
          getDesktopOAuthClientDeviceId(),
        )
        .then(spaceNotificationProducerId)
        .catch(() => null);
      return { relayDeviceId, notificationProducerId };
    };

  private readonly retryBuffer: Array<{
    readonly item: RetryableTelemetryHandover;
    readonly key: string | null;
    readonly seq: number;
    readonly approxBytes: number;
  }> = [];
  private retryBufferBytes = 0;
  /**
   * Dedicated non-evictable replay set for failed worktree deletion drains so
   * ordinary retry traffic can never evict a deletion fence. Replayed with
   * `fenceOnly: true` for instant local disk fencing on reconnect/teardown.
   */
  private readonly pendingDeletionDrains = new Map<
    string,
    { readonly projectId: string; readonly worktreeId: string }
  >();
  private readonly attentionSendChains = new Map<string, Promise<void>>();
  private readonly latestKeySeq = new Map<string, number>();
  /**
   * Per-key live superseding fences for in-flight forwards and retry drains so
   * a newer update (such as an attention `clear`) fences only its own key even
   * after `latestKeySeq` evicts older keys, without affecting unrelated chats.
   */
  private readonly activeKeyFences = new Map<
    string,
    Set<{ superseded: boolean }>
  >();
  private retrySeq = 0;
  private retryDrainTimer: NodeJS.Timeout | null = null;
  private retryBackoffIndex = 0;
  private activeRetryDrainPromise: Promise<void> | null = null;
  private readonly inFlightForwards = new Set<Promise<void>>();
  private activeForwardCount = 0;
  /**
   * Non-evictable high-priority queue for awaited control forwards
   * (`recordAttention`, PR reconciliation) so bursts of background producer
   * events can never silently evict an attention clear or reconcile write.
   * Repeated updates for the same key coalesce in place and share a single
   * promise/resolver until the latest task completes.
   */
  private readonly pendingPriorityForwards: Array<{
    fn: () => Promise<void>;
    readonly key: string | null;
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  }> = [];
  private readonly pendingForwardQueue: Array<{
    fn: () => Promise<void>;
    readonly key: string | null;
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  }> = [];
  private producersQuiesced = false;

  private readonly statusListeners = new Set<
    (status: TelemetrySyncStatus) => void
  >();
  private readonly summariesSharingListeners = new Set<() => void>();

  private unsubscribeObservability: (() => void) | null = null;
  private unsubscribeDaemonSnapshots: (() => void) | null = null;
  private unsubscribeDaemonReconnect: (() => void) | null = null;
  private unregisterPreTeardownFlush: (() => void) | null = null;
  private prReconciliationTimer: NodeJS.Timeout | null = null;
  private prReconciliationStartupTimer: NodeJS.Timeout | null = null;
  private prReconciliationRunning = false;

  constructor(deps: TelemetrySyncServiceDeps = {}) {
    this.getRelayDeviceId = deps.getRelayDeviceId ?? ((): null => null);
    this.turnArmedWake =
      deps.turnArmedWake ?? ((): Promise<boolean> => Promise.resolve(false));
    // Register before start(): a deletion drain, share or reconcile that runs
    // before the service starts must still ACK host context, never skip it.
    setTelemetryHostContextProvider(this.hostContextProvider);
  }

  private settleQueuedForwards(
    queue: Array<{
      readonly resolve: () => void;
    }>,
  ): void {
    while (queue.length > 0) {
      const next = queue.shift();
      next?.resolve();
    }
  }

  private pumpForwardQueue(): void {
    if (this.disposed) {
      this.settleQueuedForwards(this.pendingPriorityForwards);
      this.settleQueuedForwards(this.pendingForwardQueue);
      return;
    }
    if (this.disposing) {
      // During teardown, drop queued background producer events, but keep
      // draining already-admitted priority forwards (such as attention clears)
      // so dispose() never settles a queued clear unsent.
      this.settleQueuedForwards(this.pendingForwardQueue);
    }
    while (
      this.activeForwardCount < MAX_CONCURRENT_FORWARDS &&
      (this.pendingPriorityForwards.length > 0 ||
        (!this.disposing && this.pendingForwardQueue.length > 0))
    ) {
      const next =
        this.pendingPriorityForwards.shift() ??
        (this.disposing ? undefined : this.pendingForwardQueue.shift());
      if (!next) break;
      this.activeForwardCount += 1;
      const run = next.fn().catch(() => undefined);
      const done = (): void => {
        this.activeForwardCount = Math.max(0, this.activeForwardCount - 1);
        next.resolve();
        this.pumpForwardQueue();
      };
      void run.then(done, done);
    }
  }

  private trackForward(
    fn: () => Promise<void>,
    options: {
      readonly key?: string | null;
      readonly priority?: 'high' | 'normal';
    } = {},
  ): Promise<void> {
    if (this.producersQuiesced || this.disposing || this.disposed) {
      return Promise.resolve();
    }
    const key = options.key ?? null;
    const priority = options.priority ?? 'normal';
    const queue =
      priority === 'high'
        ? this.pendingPriorityForwards
        : this.pendingForwardQueue;

    if (key !== null) {
      const existing = queue.find((entry) => entry.key === key);
      if (existing) {
        existing.fn = fn;
        this.pumpForwardQueue();
        return existing.promise;
      }
    }

    if (priority === 'normal' && queue.length >= MAX_PENDING_FORWARD_TASKS) {
      const dropped = queue.shift();
      if (dropped) {
        const colonIdx = dropped.key?.indexOf(':') ?? -1;
        const eventKind =
          dropped.key === null
            ? 'unkeyed'
            : colonIdx === -1
              ? dropped.key
              : dropped.key.slice(0, colonIdx);
        logMainProcessWarn(
          '[telemetry-sync] Background forward queue at capacity; dropping oldest queued event',
          { eventKind, limit: MAX_PENDING_FORWARD_TASKS },
        );
        dropped.resolve();
      }
    }

    let resolveTask: () => void = () => undefined;
    const task = new Promise<void>((resolve) => {
      resolveTask = resolve;
    });
    this.inFlightForwards.add(task);
    const done = (): void => {
      this.inFlightForwards.delete(task);
    };
    void task.then(done, done);

    queue.push({ fn, key, promise: task, resolve: resolveTask });
    this.pumpForwardQueue();
    return task;
  }

  private readonly planContentListener = (plan: TrackedPlanData): void => {
    void this.trackForward(() => this.forwardPlan(plan), {
      key: `plan:${plan.projectId ?? ''}\0${plan.worktreeId ?? ''}\0${plan.id}`,
    });
  };

  private readonly planShareListener = (plan: TrackedPlanData): void => {
    void this.trackForward(() => this.forwardPlan(plan), {
      key: `plan:${plan.projectId ?? ''}\0${plan.worktreeId ?? ''}\0${plan.id}`,
    });
  };

  private readonly summaryChangeListener = (event: {
    projectId: string;
    worktreeId: string;
    summary: WorktreeSummaryData;
    snapshotId: string;
    isNewSnapshot: boolean;
  }): void => {
    void this.trackForward(() => this.forwardSummary(event), {
      key: `summary:${event.projectId}\0${event.worktreeId}\0${event.isNewSnapshot ? event.snapshotId : 'latest'}`,
    });
  };

  private readonly prStatusChangeListener = (event: {
    projectId: string;
    worktreeId: string;
    status: WorktreePrStatus | null;
  }): void => {
    if (
      this.producersQuiesced ||
      this.disposing ||
      this.disposed ||
      event.status === null
    ) {
      return;
    }
    const payloads = mapWorktreePrStatusToPayloads(event.status);
    for (const payload of payloads) {
      void this.trackForward(
        () =>
          this.forwardPullRequestPayload(
            event.projectId,
            event.worktreeId,
            payload,
          ),
        {
          key: `prStatus:${event.projectId}\0${event.worktreeId}\0${payload.repoId}\0${payload.prNumber}\0${payload.prUrl}`,
        },
      );
    }
  };

  private readonly pipelineRunCompletionListener = (
    event: PipelineRunCompletionEvent,
  ): void => {
    void this.trackForward(() => this.forwardPipelineRun(event), {
      key: `pipeline:${event.projectId}\0${event.worktreeId}\0${event.event.pipelineExecutionId}`,
    });
  };

  private quiesceProducers(): void {
    if (this.producersQuiesced) return;
    this.producersQuiesced = true;
    this.unsubscribeObservability?.();
    this.unsubscribeObservability = null;
    removePlanContentChangeListener(this.planContentListener);
    removePlanShareChangeListener(this.planShareListener);
    removeWorktreeSummaryChangeListener(this.summaryChangeListener);
    removeWorktreePrStatusChangeListener(this.prStatusChangeListener);
    removePipelineRunCompletionListener(this.pipelineRunCompletionListener);
    if (this.prReconciliationStartupTimer) {
      clearTimeout(this.prReconciliationStartupTimer);
      this.prReconciliationStartupTimer = null;
    }
    if (this.prReconciliationTimer) {
      clearInterval(this.prReconciliationTimer);
      this.prReconciliationTimer = null;
    }
  }

  start(): Promise<void> {
    if (this.started || this.disposing || this.disposed) {
      return Promise.resolve();
    }
    this.started = true;
    setTelemetryHostContextProvider(this.hostContextProvider);

    this.unsubscribeDaemonSnapshots = subscribeTelemetrySyncSnapshotsInDaemon(
      (snapshot) => {
        this.applySnapshot(snapshot.status, snapshot.summariesSharing);
      },
    );
    this.unsubscribeDaemonReconnect = subscribeDaemonTelemetrySyncReconnected(
      () => {
        void this.syncHostContext();
        void this.drainRetryBuffer();
      },
    );
    this.unregisterPreTeardownFlush = registerTelemetrySyncBeforeTeardownFlush(
      async () => {
        // Quiesce producers first, then replay non-evictable deletion fences
        // BEFORE awaiting in-flight forwards or buffered retries so a slow
        // forward or GitHub PR sweep can never starve durable disk fencing
        // inside the 2s pre-teardown budget.
        this.quiesceProducers();
        await this.drainPendingDeletionFences().catch(() => undefined);
        if (this.inFlightForwards.size > 0) {
          await Promise.allSettled(Array.from(this.inFlightForwards));
        }
        await this.drainRetryBuffer();
      },
    );

    void this.syncHostContext();

    this.unsubscribeObservability = getObservabilityService().subscribe(
      (event: AgentObservabilityUpdateEvent) => {
        if (
          this.producersQuiesced ||
          this.disposing ||
          this.disposed ||
          event.type !== 'entries'
        ) {
          return;
        }
        for (const entry of event.entries) {
          if (entry.status === 'running') continue;
          void this.trackForward(() => this.forwardTurn(entry), {
            key: `turn:${entry.id}`,
          });
        }
      },
    );
    addPlanContentChangeListener(this.planContentListener);
    addPlanShareChangeListener(this.planShareListener);
    addWorktreeSummaryChangeListener(this.summaryChangeListener);
    addWorktreePrStatusChangeListener(this.prStatusChangeListener);
    addPipelineRunCompletionListener(this.pipelineRunCompletionListener);
    this.schedulePullRequestReconciliation();
    return Promise.resolve();
  }

  private applySnapshot(
    nextStatus: TelemetrySyncStatus,
    nextSummariesSharing: TelemetrySummariesSharing,
  ): void {
    this.status = nextStatus;
    for (const listener of Array.from(this.statusListeners)) {
      try {
        listener(nextStatus);
      } catch {
        // Isolate subscriber errors.
      }
    }
    this.summariesSharing = nextSummariesSharing;
    const key = `${nextSummariesSharing.visibility}:${String(nextSummariesSharing.prohibited)}`;
    if (key !== this.lastSummariesSharingKey) {
      this.lastSummariesSharingKey = key;
      for (const listener of Array.from(this.summariesSharingListeners)) {
        try {
          listener();
        } catch {
          // Isolate subscriber errors.
        }
      }
    }
  }

  private ensureHostContextProviderRegistered(): void {
    if (!this.disposing && !this.disposed) {
      setTelemetryHostContextProvider(this.hostContextProvider);
    }
  }

  private async syncHostContext(): Promise<void> {
    if (this.disposing || this.disposed) return;
    this.ensureHostContextProviderRegistered();
    try {
      await ensureTelemetryHostContextInDaemon();
    } catch {
      // Dependent RPCs automatically ensure host context on the exact client.
    }
  }

  private trackActiveKeyFence(key: string): { superseded: boolean } {
    const fence = { superseded: false };
    const fences = this.activeKeyFences.get(key) ?? new Set();
    fences.add(fence);
    this.activeKeyFences.set(key, fences);
    return fence;
  }

  private releaseActiveKeyFence(
    key: string,
    fence: { superseded: boolean },
  ): void {
    const fences = this.activeKeyFences.get(key);
    if (!fences) return;
    fences.delete(fence);
    if (fences.size === 0) this.activeKeyFences.delete(key);
  }

  private isSupersededKeySeq(key: string | null, seq: number): boolean {
    if (key === null) return false;
    return (this.latestKeySeq.get(key) ?? 0) > seq;
  }

  private supersedeBufferedKey(key: string | null): number {
    const seq = ++this.retrySeq;
    if (key !== null) {
      const fences = this.activeKeyFences.get(key);
      if (fences) {
        for (const fence of fences) {
          fence.superseded = true;
        }
        this.activeKeyFences.delete(key);
      }
      this.latestKeySeq.delete(key);
      this.latestKeySeq.set(key, seq);
      while (this.latestKeySeq.size > MAX_IN_MEMORY_RETRY_EVENTS * 4) {
        const oldest = this.latestKeySeq.keys().next();
        if (oldest.done === true) break;
        this.latestKeySeq.delete(oldest.value);
      }
      for (let i = this.retryBuffer.length - 1; i >= 0; i--) {
        const existing = this.retryBuffer[i];
        if (existing?.key === key) {
          this.retryBufferBytes = Math.max(
            0,
            this.retryBufferBytes - existing.approxBytes,
          );
          this.retryBuffer.splice(i, 1);
        }
      }
    }
    return seq;
  }

  private enqueueRetryHandover(
    item: RetryableTelemetryHandover,
    existingSeq?: number,
    reinsertAtFront = false,
  ): void {
    if (this.disposed) return;
    const key = retryCoalesceKey(item);
    const seq =
      existingSeq !== undefined ? existingSeq : this.supersedeBufferedKey(key);
    // Drop if a newer update has already superseded this item.
    if (this.isSupersededKeySeq(key, seq)) {
      return;
    }
    if (key !== null) {
      for (let i = this.retryBuffer.length - 1; i >= 0; i--) {
        const existing = this.retryBuffer[i];
        if (existing?.key === key) {
          this.retryBufferBytes = Math.max(
            0,
            this.retryBufferBytes - existing.approxBytes,
          );
          this.retryBuffer.splice(i, 1);
        }
      }
    }
    const approxBytes = estimateRetryHandoverBytes(item);
    if (approxBytes > MAX_IN_MEMORY_RETRY_BYTES) {
      logMainProcessWarn(
        '[telemetry-sync] Dropping oversized retry handover payload above aggregate memory cap',
        { approxBytes, maxBytes: MAX_IN_MEMORY_RETRY_BYTES },
      );
      return;
    }
    while (
      this.retryBuffer.length >= MAX_IN_MEMORY_RETRY_EVENTS ||
      (this.retryBuffer.length > 0 &&
        this.retryBufferBytes + approxBytes > MAX_IN_MEMORY_RETRY_BYTES)
    ) {
      const evicted = this.retryBuffer.shift();
      if (!evicted) break;
      this.retryBufferBytes = Math.max(
        0,
        this.retryBufferBytes - evicted.approxBytes,
      );
    }
    if (reinsertAtFront) {
      this.retryBuffer.unshift({ item, key, seq, approxBytes });
    } else {
      this.retryBuffer.push({ item, key, seq, approxBytes });
    }
    this.retryBufferBytes += approxBytes;
    this.scheduleRetryBufferDrain();
  }

  private scheduleRetryBufferDrain(): void {
    if (
      this.disposing ||
      this.disposed ||
      (this.retryBuffer.length === 0 &&
        this.pendingDeletionDrains.size === 0) ||
      this.retryDrainTimer !== null
    ) {
      return;
    }
    const delay =
      RETRY_BUFFER_DELAYS_MS[
        Math.min(this.retryBackoffIndex, RETRY_BUFFER_DELAYS_MS.length - 1)
      ] ?? 10_000;
    this.retryBackoffIndex += 1;
    this.retryDrainTimer = setTimeout(() => {
      this.retryDrainTimer = null;
      void this.drainRetryBuffer();
    }, delay);
    this.retryDrainTimer.unref?.();
  }

  private runSerializedAttentionSend(
    chatKey: string,
    seq: number,
    fence: { superseded: boolean },
    send: () => Promise<void>,
  ): Promise<void> {
    const previous = this.attentionSendChains.get(chatKey) ?? Promise.resolve();
    const run = previous.then(async () => {
      if (fence.superseded || this.isSupersededKeySeq(chatKey, seq)) {
        return;
      }
      await send();
    });
    const tracked = run.then(
      () => undefined,
      () => undefined,
    );
    this.attentionSendChains.set(chatKey, tracked);
    void tracked.then(() => {
      if (this.attentionSendChains.get(chatKey) === tracked) {
        this.attentionSendChains.delete(chatKey);
      }
    });
    return run;
  }

  private async drainPendingDeletionFences(): Promise<boolean> {
    // Drain non-evictable deletion fences using `fenceOnly: true` so
    // core-daemon durably persists each tombstone immediately without
    // consuming the teardown handover budget on remote cloud uploads.
    for (const [key, pending] of Array.from(
      this.pendingDeletionDrains.entries(),
    )) {
      try {
        await drainTelemetryWorktreeForDeletionInDaemon(
          pending.projectId,
          pending.worktreeId,
          { fenceOnly: true },
        );
        this.pendingDeletionDrains.delete(key);
        this.retryBackoffIndex = 0;
      } catch {
        this.scheduleRetryBufferDrain();
        return false;
      }
    }
    return true;
  }

  private drainRetryBuffer(): Promise<void> {
    if (this.activeRetryDrainPromise !== null) {
      return this.activeRetryDrainPromise;
    }
    if (
      this.retryBuffer.length === 0 &&
      this.pendingDeletionDrains.size === 0
    ) {
      return Promise.resolve();
    }
    const run = (async (): Promise<void> => {
      const fencesDrained = await this.drainPendingDeletionFences();
      if (!fencesDrained) return;
      if (this.retryBuffer.length === 0) return;
      this.ensureHostContextProviderRegistered();
      while (this.retryBuffer.length > 0) {
        // Dequeue head before awaiting so concurrent overflow can never shift
        // an unrelated entry when this send finishes.
        const entry = this.retryBuffer.shift();
        if (!entry) break;
        this.retryBufferBytes = Math.max(
          0,
          this.retryBufferBytes - entry.approxBytes,
        );
        if (this.isSupersededKeySeq(entry.key, entry.seq)) {
          continue;
        }
        const fence =
          entry.key !== null ? this.trackActiveKeyFence(entry.key) : null;
        try {
          if (entry.item.kind === 'ingest') {
            await ingestTelemetryEventInDaemon(entry.item.params);
          } else {
            const attentionItem = entry.item;
            const chatKey = attentionChatKey(
              attentionItem.params.projectId,
              attentionItem.params.worktreeId,
              attentionItem.params.chatId,
            );
            await this.runSerializedAttentionSend(
              chatKey,
              entry.seq,
              fence ?? { superseded: false },
              async () => {
                await recordTelemetryAttentionInDaemon(attentionItem.params);
              },
            );
          }
          this.retryBackoffIndex = 0;
        } catch {
          if (!fence?.superseded) {
            this.enqueueRetryHandover(entry.item, entry.seq, true);
          }
          break;
        } finally {
          if (entry.key !== null && fence !== null) {
            this.releaseActiveKeyFence(entry.key, fence);
          }
        }
      }
    })();
    this.activeRetryDrainPromise = run;
    const cleanup = (): void => {
      if (this.activeRetryDrainPromise === run) {
        this.activeRetryDrainPromise = null;
      }
    };
    void run.then(cleanup, cleanup);
    return run;
  }

  private async sendIngestEventWithRetry(
    params: CoreConfigTelemetrySyncIngestEventParams,
  ): Promise<void> {
    const item: RetryableTelemetryHandover = { kind: 'ingest', params };
    const key = retryCoalesceKey(item);
    const seq = this.supersedeBufferedKey(key);
    const fence = key !== null ? this.trackActiveKeyFence(key) : null;
    try {
      await ingestTelemetryEventInDaemon(params);
    } catch {
      if (!fence?.superseded) {
        this.enqueueRetryHandover(item, seq);
      }
    } finally {
      if (key !== null && fence !== null) {
        this.releaseActiveKeyFence(key, fence);
      }
    }
  }

  /**
   * Record a failed worktree deletion drain in the dedicated non-evictable set
   * so core-daemon receives the durable deletion fence on reconnect/teardown.
   */
  recordPendingDeletionDrain(projectId: string, worktreeId: string): void {
    if (this.disposed) return;
    const key = `${projectId}\0${worktreeId}`;
    this.pendingDeletionDrains.delete(key);
    while (this.pendingDeletionDrains.size >= MAX_PENDING_DELETION_DRAINS) {
      const oldest = this.pendingDeletionDrains.keys().next();
      if (oldest.done === true) break;
      this.pendingDeletionDrains.delete(oldest.value);
    }
    this.pendingDeletionDrains.set(key, { projectId, worktreeId });
    this.scheduleRetryBufferDrain();
  }

  private async loadTranscriptBody(
    entry: AgentAuditEntry,
  ): Promise<string | undefined> {
    if (!entry.hasTranscript || isWorkflowAuditTranscript(entry)) {
      return undefined;
    }
    try {
      const transcript = await getObservabilityService().loadTranscript({
        id: entry.id,
        eventType: entry.eventType,
        startedAt: entry.startedAt,
      });
      if (transcript.type !== 'success' || transcript.lines.length === 0) {
        return undefined;
      }
      const { lines, injectedPrompts } =
        botMemoryOriginForAuditEntry(entry) === 'other'
          ? transcript
          : redactBotMemoryTranscript(transcript);
      const anchorLines = injectedPrompts
        .filter((prompt) => prompt.kind === 'org_memory')
        .map((prompt) => {
          const record: AgentAuditTranscriptInjectedPromptRecord = {
            type: 'canopy_injected_prompt',
            kind: prompt.kind,
            provider: prompt.provider,
            application_condition: prompt.applicationCondition,
            text: prompt.text,
          };
          return JSON.stringify(record);
        });
      return [...anchorLines, ...lines].join('\n');
    } catch {
      return undefined;
    }
  }

  private async forwardTurn(entry: AgentAuditEntry): Promise<void> {
    if (this.disposing || this.disposed) return;
    const { projectId, worktreeId } = entry;
    if (!projectId || !worktreeId) return;
    this.ensureHostContextProviderRegistered();
    const transcriptBody = await this.loadTranscriptBody(entry);
    const payload = mapAuditEntryToTurnPayload(
      projectWorkflowAuditEntry(entry),
      { transcriptBody },
    );
    if (payload === null) return;
    if (payload.body !== undefined) {
      payload.contentHash = sha256(payload.body);
    }
    if (entry.chatId !== undefined && payload.turnSource !== undefined) {
      try {
        const armed = await this.turnArmedWake({
          projectId,
          worktreeId,
          chatId: entry.chatId,
          startedAt: entry.startedAt,
          completedAt: entry.completedAt,
        });
        if (armed) payload.awaitingWake = true;
      } catch (error) {
        logMainProcessWarn("Failed to read a turn's armed watchers", error);
      }
    }
    const memoryPolicy = await resolveLocalMemoryPolicy({
      projectId,
      worktreeId,
    }).catch(() => ({ kind: 'blocked' as const, workspaceId: projectId }));
    const memoryExcluded =
      memoryPolicy.kind === 'blocked' ||
      (memoryPolicy.kind === 'scoped' && memoryPolicy.privateMemory);
    await this.sendIngestEventWithRetry({
      kind: 'turn',
      projectId,
      worktreeId,
      turn: payload,
      isWorkflowTranscript: isWorkflowAuditTranscript(entry),
      memoryExcluded,
    });
  }

  private async forwardPlan(plan: TrackedPlanData): Promise<void> {
    if (this.disposing || this.disposed) return;
    const { projectId, worktreeId } = plan;
    if (!projectId || !worktreeId) return;
    this.ensureHostContextProviderRegistered();
    const payload = mapTrackedPlanToPlanPayload(plan);
    if (payload.body !== undefined) {
      payload.contentHash = sha256(payload.body);
    }
    await this.sendIngestEventWithRetry({
      kind: 'plan',
      projectId,
      worktreeId,
      plan: payload,
      ...(plan.createdAt ? { capturedAt: plan.createdAt } : {}),
    });
  }

  private async forwardSummary(event: {
    projectId: string;
    worktreeId: string;
    summary: WorktreeSummaryData;
    snapshotId: string;
    isNewSnapshot: boolean;
  }): Promise<void> {
    if (this.disposing || this.disposed) return;
    this.ensureHostContextProviderRegistered();
    const text = mapWorktreeSummaryToText(event.summary);
    await this.sendIngestEventWithRetry({
      kind: 'summary',
      projectId: event.projectId,
      worktreeId: event.worktreeId,
      summary: text,
      ...(event.isNewSnapshot
        ? {
            snapshot: {
              clientSnapshotId: clampId(
                event.snapshotId,
                MAX_TELEMETRY_CLIENT_ID_LENGTH,
              ),
              generatedAt: event.summary.generatedAt,
              summary: text,
            },
          }
        : {}),
      capturedAt: event.summary.generatedAt,
    });
  }

  private async forwardPullRequestPayload(
    projectId: string,
    worktreeId: string,
    payload: TelemetryPullRequestPayload,
  ): Promise<void> {
    if (this.disposing || this.disposed) return;
    this.ensureHostContextProviderRegistered();
    await this.sendIngestEventWithRetry({
      kind: 'pullRequests',
      projectId,
      worktreeId,
      pullRequests: [payload],
    });
  }

  private async forwardPipelineRun(
    event: PipelineRunCompletionEvent,
  ): Promise<void> {
    if (this.disposing || this.disposed) return;
    const payload = mapPipelineRunUsageEventToPayload(event.event);
    if (!payload) return;
    this.ensureHostContextProviderRegistered();
    await this.sendIngestEventWithRetry({
      kind: 'pipelineRun',
      projectId: event.projectId,
      worktreeId: event.worktreeId,
      pipelineRun: payload,
    });
  }

  private schedulePullRequestReconciliation(): void {
    if (this.prReconciliationStartupTimer || this.prReconciliationTimer) return;
    this.prReconciliationStartupTimer = setTimeout(() => {
      this.prReconciliationStartupTimer = null;
      void this.runPullRequestReconciliation();
    }, PR_RECONCILIATION_STARTUP_DELAY_MS);
    this.prReconciliationStartupTimer.unref?.();
    this.prReconciliationTimer = setInterval(() => {
      void this.runPullRequestReconciliation();
    }, PR_RECONCILIATION_INTERVAL_MS);
    this.prReconciliationTimer.unref?.();
  }

  async runPullRequestReconciliation(): Promise<PrReconciliationResult | null> {
    if (
      this.prReconciliationRunning ||
      this.producersQuiesced ||
      this.disposing ||
      this.disposed
    ) {
      return null;
    }
    this.prReconciliationRunning = true;
    const sweep = (async (): Promise<PrReconciliationResult | null> => {
      try {
        const { listPullRequestsByViewer, listReconcilableRepos } =
          await import('../lib/github-pr-reconcile');
        if (this.producersQuiesced || this.disposing || this.disposed) {
          return null;
        }
        this.ensureHostContextProviderRegistered();
        const state = await getTelemetryReconcileStateInDaemon();
        const statesMap = new Map<string, PrStateValue>();
        for (const row of state.syncedStates) {
          if (row.state !== null) statesMap.set(row.url, row.state);
        }
        return await reconcilePullRequests({
          listRepos: () => listReconcilableRepos(),
          listPullRequestsByViewer: (repo, since) =>
            listPullRequestsByViewer(repo, since),
          getSyncedPrKeys: (projectId) =>
            Promise.resolve(
              new Set(state.syncedKeysByProject[projectId] ?? []),
            ),
          getSyncedPrUrls: () => Promise.resolve(new Set(state.syncedUrls)),
          getSyncedPrStates: () => Promise.resolve(statesMap),
          enqueue: async (projectId, payloads) => {
            if (this.producersQuiesced || this.disposing || this.disposed) {
              return new Set();
            }
            let acceptedUrls: string[] = [];
            await this.trackForward(
              async () => {
                if (this.disposing || this.disposed) return;
                const result = await enqueueReconciledPullRequestsInDaemon(
                  projectId,
                  payloads,
                );
                acceptedUrls = result.acceptedUrls;
              },
              { priority: 'high' },
            );
            return new Set(acceptedUrls);
          },
          enqueueStateUpdates: async (projectId, payloads) => {
            if (this.producersQuiesced || this.disposing || this.disposed) {
              return new Set();
            }
            let acceptedUrls: string[] = [];
            await this.trackForward(
              async () => {
                if (this.disposing || this.disposed) return;
                const result = await enqueueReconciledPullRequestsInDaemon(
                  projectId,
                  payloads,
                  { stateUpdate: true },
                );
                acceptedUrls = result.acceptedUrls;
              },
              { priority: 'high' },
            );
            return new Set(acceptedUrls);
          },
          onLog: (message, meta) => {
            logMainProcessWarn(`[telemetry-sync] ${message}`, meta ?? {});
          },
        });
      } catch (error) {
        try {
          logMainProcessWarn(
            '[telemetry-sync] PR reconciliation sweep failed',
            error,
          );
        } catch {
          // Logger unavailable.
        }
        return null;
      } finally {
        this.prReconciliationRunning = false;
      }
    })();
    return sweep;
  }

  async refreshScopeFromPreferences(): Promise<void> {
    const snapshot = await refreshTelemetryPreferencesInDaemon().catch(
      () => null,
    );
    if (snapshot) {
      this.applySnapshot(snapshot.status, snapshot.summariesSharing);
    }
  }

  setTelemetryEnforcementByOrganization(
    byOrg: ReadonlyMap<string, OrgTelemetryEnforcement>,
  ): boolean {
    const nextKey = JSON.stringify(Array.from(byOrg));
    const changed = nextKey !== this.lastEnforcementKey;
    this.lastEnforcementKey = nextKey;
    if (changed) {
      void this.refreshScopeFromPreferences();
    }
    return changed;
  }

  getSummariesSharing(): TelemetrySummariesSharing {
    return this.summariesSharing;
  }

  subscribeSummariesSharing(listener: () => void): () => void {
    this.summariesSharingListeners.add(listener);
    return (): void => {
      this.summariesSharingListeners.delete(listener);
    };
  }

  getHealthSnapshot(): TelemetrySyncHealthSnapshot {
    return {
      sharingWanted: this.status.sharingActive,
      pendingCount: this.status.pendingCount,
      oldestPendingAt: null,
      lastSyncedAt: this.status.lastSyncedAt,
    };
  }

  subscribeStatus(listener: (status: TelemetrySyncStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return (): void => {
      this.statusListeners.delete(listener);
    };
  }

  getStatus(): TelemetrySyncStatus {
    return this.status;
  }

  async flushAll(options: { userInitiated?: boolean } = {}): Promise<void> {
    this.ensureHostContextProviderRegistered();
    const snapshot = await syncTelemetryNowInDaemon(options);
    this.applySnapshot(snapshot.status, snapshot.summariesSharing);
  }

  async refreshWorktreeMetadata(
    projectId: string,
    worktreeId: string,
    targetOrganizationId?: string | null,
  ): Promise<void> {
    if (this.disposing || this.disposed) return;
    this.ensureHostContextProviderRegistered();
    await refreshTelemetryWorktreeMetadataInDaemon(
      projectId,
      worktreeId,
      targetOrganizationId,
    );
  }

  recordAttention(
    projectId: string,
    worktreeId: string,
    chatId: string,
    state: TelemetryAttentionState,
    reason: TelemetryAttentionReason,
    options: { since?: string; detail?: string } = {},
  ): Promise<void> {
    if (this.producersQuiesced || this.disposing || this.disposed) {
      return Promise.resolve();
    }
    const detail =
      state === 'clear'
        ? undefined
        : scrubAndClampAttentionDetail(options.detail);
    const params = {
      projectId,
      worktreeId,
      chatId,
      state,
      reason,
      ...(options.since !== undefined ? { since: options.since } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
    const item: RetryableTelemetryHandover = { kind: 'attention', params };
    const chatKey = attentionChatKey(projectId, worktreeId, chatId);
    // Supersede any buffered older attention synchronously on admission so an
    // already-in-flight or queued `needs_input` retry can never beat `clear`.
    const seq = this.supersedeBufferedKey(chatKey);
    const fence = this.trackActiveKeyFence(chatKey);
    return this.trackForward(
      async () => {
        this.ensureHostContextProviderRegistered();
        try {
          if (fence.superseded) return;
          await this.runSerializedAttentionSend(
            chatKey,
            seq,
            fence,
            async () => {
              await recordTelemetryAttentionInDaemon(params);
            },
          );
        } catch {
          if (!fence.superseded) {
            this.enqueueRetryHandover(item, seq);
          }
        } finally {
          this.releaseActiveKeyFence(chatKey, fence);
        }
      },
      { key: chatKey, priority: 'high' },
    );
  }

  recordUserActivity(projectId: string, worktreeId: string, at?: string): void {
    if (this.disposing || this.disposed) return;
    if (projectId.length === 0 || worktreeId.length === 0) return;
    void recordTelemetryUserActivityInDaemon(projectId, worktreeId, at).catch(
      () => undefined,
    );
  }

  async flushWorktreeNow(projectId: string, worktreeId: string): Promise<void> {
    this.ensureHostContextProviderRegistered();
    await flushTelemetryWorktreeNowInDaemon(projectId, worktreeId);
  }

  async drainWorktreeForDeletion(
    projectId: string,
    worktreeId: string,
  ): Promise<void> {
    this.ensureHostContextProviderRegistered();
    await drainTelemetryWorktreeForDeletionInDaemon(projectId, worktreeId);
  }

  async ingestSessionForShare(
    projectId: string,
    worktreeId: string,
    chatId: string,
    selectedContext?: WorkspaceContext | null,
  ): Promise<IngestSessionForShareResult> {
    // Scoped durability barrier: ensure finished audit entries and transcript
    // sidecars for THIS session are flushed to disk before core-daemon reads
    // them, without letting unrelated active turns in other chats block sharing.
    const obs = getObservabilityService();
    const hasPendingForTarget = (): boolean => {
      if (typeof obs.hasPendingSessionWrites === 'function') {
        return obs.hasPendingSessionWrites(projectId, worktreeId, chatId);
      }
      return obs.readRouteState?.().pendingWrites === true;
    };
    await obs.flush();
    if (hasPendingForTarget()) {
      await obs.flush();
      if (hasPendingForTarget()) {
        throw new Error(
          'Observability audit records have not flushed to disk before sharing.',
        );
      }
    }
    const effectiveContext =
      selectedContext === undefined
        ? getWorkspaceContextService().getState().context
        : selectedContext;
    const selectedOrganizationId =
      effectiveContext?.kind === 'organization'
        ? effectiveContext.organizationId
        : null;
    this.ensureHostContextProviderRegistered();
    return ingestTelemetrySessionForShareInDaemon({
      projectId,
      worktreeId,
      chatId,
      useSelectedContext: true,
      selectedOrganizationId,
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed || this.disposing) return;
    this.disposing = true;
    this.unregisterPreTeardownFlush?.();
    this.unregisterPreTeardownFlush = null;
    this.unsubscribeDaemonReconnect?.();
    this.unsubscribeDaemonReconnect = null;
    this.unsubscribeDaemonSnapshots?.();
    this.unsubscribeDaemonSnapshots = null;
    this.quiesceProducers();
    this.pumpForwardQueue();
    if (this.retryDrainTimer) {
      clearTimeout(this.retryDrainTimer);
      this.retryDrainTimer = null;
    }
    await this.drainPendingDeletionFences().catch(() => undefined);
    if (this.inFlightForwards.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightForwards));
    }
    await this.drainRetryBuffer().catch(() => undefined);
    clearTelemetryHostContextProvider(this.hostContextProvider);
    this.retryBuffer.length = 0;
    this.retryBufferBytes = 0;
    this.pendingDeletionDrains.clear();
    this.activeKeyFences.clear();
    this.disposed = true;
  }
}

let service: TelemetrySyncService | null = null;
let relayDeviceIdSource: () => string | null = (): null => null;
let turnWakeSource: TelemetryTurnWakeSource = (): Promise<boolean> =>
  Promise.resolve(false);

export function setTelemetryTurnWakeSource(
  source: TelemetryTurnWakeSource,
): void {
  turnWakeSource = source;
}

export function setTelemetryRelayDeviceIdSource(
  source: () => string | null,
): void {
  relayDeviceIdSource = source;
}

export function getTelemetrySyncService(): TelemetrySyncService {
  if (!service) {
    service = new TelemetrySyncService({
      getRelayDeviceId: (): string | null => relayDeviceIdSource(),
      turnArmedWake: (turn): Promise<boolean> => turnWakeSource(turn),
    });
  }
  return service;
}

export async function initializeTelemetrySyncService(): Promise<TelemetrySyncService> {
  const instance = getTelemetrySyncService();
  if (!allowsAutomaticCall('telemetry.sync')) return instance;
  await instance.start();
  return instance;
}
