import { getHeapStatistics } from 'node:v8';
import { totalmem } from 'node:os';
import { BRAND } from '@canopy/brand/current';
import {
  ChatTurnAdmissionError,
  ExecutionAdmissionError,
} from '@canopy/core-runtime/execution/types';
import {
  type ExecutionAccountingSnapshot,
  type ExecutionRegistrationHandle,
} from '@canopy/core-runtime';
import type { CoreExecutionStatus } from '@canopy/protocol/canopy-core';
import type { ExecutionMemoryReading } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  IPC_CHANNELS,
  type ResourceGroupId,
  type ResourceMetadata,
  type ResourceMonitorSnapshot,
  type ResourcePressureLevel,
  type ResourceProcessKind,
  type ResourceProcessSnapshot,
} from '@canopy/desktop-shared/types';
import { getObservabilityService } from '../observability';
import { getDaemonExecutionStatus } from '../canopy-runtime/daemon-execution-status';
import { mergeDaemonExecutionStatus } from './daemon-status';
import {
  getExecutionAccounting,
  resetExecutionAccountingSamples,
  type DesktopExecutionAccounting,
} from '../execution-accounting';
import { isMemoryHoldActive } from '../lib/memory-hold';
import { getPerformanceLimits } from '../lib/performance-limits';
import { isRecord } from '../lib/type-guards';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  agentSessionRuntime,
  getChatTurnConcurrencySnapshot,
} from '@canopy/core-runtime/node/agent/session';

const DEFAULT_SAMPLE_INTERVAL_MS = 2_000;
const UNFOCUSED_SAMPLE_INTERVAL_MULTIPLIER = 5;
const MAX_TIMEOUT_DELAY_MS = 2 ** 31 - 1;
const CODEX_POOL_SUSPEND_ATTEMPT_MIN_INTERVAL_MS = 60_000;
const CLAUDE_IDLE_RELEASE_ATTEMPT_MIN_INTERVAL_MS =
  CODEX_POOL_SUSPEND_ATTEMPT_MIN_INTERVAL_MS;
const MAX_BROADCAST_SILENCE_MS = 30_000;
const RSS_SIGNATURE_BUCKET_BYTES = 32 * 1024 * 1024;

interface ResourceMonitorWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  webContents: {
    isDestroyed(): boolean;
    send(channel: string, snapshot: ResourceMonitorSnapshot): void;
  };
}
const PRESSURE_RANK: Record<ResourcePressureLevel, number> = {
  unknown: 0,
  ok: 1,
  warning: 2,
  critical: 3,
};

export interface ResourceRegistrationHandle {
  update(update: Partial<ResourceProcessRegistration>): void;
  unregister(): void;
}

export interface ResourceGuardReservation {
  release(): void;
}

export interface ResourceProcessRegistration {
  id: string;
  groupId: ResourceGroupId;
  kind: ResourceProcessKind;
  label: string;
  pid?: number;
  processGroupId?: number;
  startedAt?: string;
  metadata?: ResourceMetadata;
}

interface ChatTurnConcurrencySnapshot {
  activeTurns: number;
  pendingMessages: number;
}

interface CodexPoolResourceSnapshotSummary {
  clientCount: number;
  activeTurnCount: number;
  pid?: number;
}

interface DesktopOverlay {
  chatTurns: ChatTurnConcurrencySnapshot;
  codexPools: ResourceMonitorSnapshot['guards']['codexPools'];
}

interface ActiveRegistration {
  handle: ExecutionRegistrationHandle<ResourceMetadata>;
}

function isCodexPoolResourceSnapshotSummary(
  value: unknown,
): value is CodexPoolResourceSnapshotSummary {
  if (!isRecord(value)) {
    return false;
  }
  const { clientCount, activeTurnCount, pid } = value;
  return (
    typeof clientCount === 'number' &&
    typeof activeTurnCount === 'number' &&
    (pid === undefined || typeof pid === 'number')
  );
}

export class ResourceGuardError extends Error {
  readonly code = 'resource-guard-blocked';

  constructor(
    message: string,
    readonly reason: ExecutionAdmissionError['reason'],
  ) {
    super(message);
    this.name = 'ResourceGuardError';
  }
}

function buildBroadcastSignature(snapshot: ResourceMonitorSnapshot): string {
  const signatureOfProcess = (process: ResourceProcessSnapshot): unknown[] => [
    process.id,
    process.kind,
    process.pid ?? null,
    process.status,
    Math.round(process.cpuPercent),
    Math.round(process.memoryRssBytes / RSS_SIGNATURE_BUCKET_BYTES),
    process.processCount,
    (process.children ?? []).map(signatureOfProcess),
  ];
  return JSON.stringify([
    snapshot.pressure.level,
    snapshot.pressure.reasons,
    snapshot.processCount,
    Math.round(snapshot.cpuPercent),
    Math.round(snapshot.memoryRssBytes / RSS_SIGNATURE_BUCKET_BYTES),
    snapshot.guards,
    snapshot.error ?? null,
    snapshot.groups.map((group) => [
      group.id,
      group.processCount,
      Math.round(group.cpuPercent),
      Math.round(group.memoryRssBytes / RSS_SIGNATURE_BUCKET_BYTES),
      group.items.map(signatureOfProcess),
    ]),
  ]);
}

function readPositiveIntegerEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function chatGuardMessage(maxConcurrentTurns: number): string {
  return `${BRAND.displayName} is already running ${String(maxConcurrentTurns)} chat turns. Wait for one to finish before starting another.`;
}

function pipelineGuardMessage(error: ExecutionAdmissionError): string {
  return error.reason === 'limit'
    ? `${BRAND.displayName} is already running ${String(error.maxActive)} workflow executions. Wait for one to finish before starting another workflow.`
    : `${BRAND.displayName} is under high memory pressure. Stop an active chat or workflow execution before starting another workflow.`;
}

function readMaxConcurrentChatTurns(): number | null {
  return getPerformanceLimits().maxActiveChatTurns;
}

export interface ResourceMonitorServiceOptions {
  readonly readCodexPoolSummary?: () => Promise<{
    activeConnections: number;
    liveProcesses: number;
    activeTurns: number;
  }>;
}

export class ResourceMonitorService {
  private readonly accounting: DesktopExecutionAccounting =
    getExecutionAccounting();
  private readonly codexPoolSummaryReader?: () => Promise<
    DesktopOverlay['codexPools']
  >;
  private readonly activeRegistrations = new Map<string, ActiveRegistration>();
  private timer: NodeJS.Timeout | null = null;
  private getWindow: (() => ResourceMonitorWindow | null) | null = null;
  private sampling = false;
  private snapshot: ResourceMonitorSnapshot;
  private lastPersistedPressureLevel: ResourcePressureLevel = 'ok';
  private lastCodexPoolSuspendAttemptAtMs = 0;
  private lastClaudeIdleReleaseAttemptAtMs = 0;
  private monitoringActive = false;
  private lastBroadcastSignature: string | null = null;
  private lastBroadcastAtMs = 0;
  private lastAccounted: ExecutionAccountingSnapshot<ResourceMetadata>;
  private lastOverlay: DesktopOverlay = {
    chatTurns: { activeTurns: 0, pendingMessages: 0 },
    codexPools: { activeConnections: 0, liveProcesses: 0, activeTurns: 0 },
  };
  private projectionChain: Promise<unknown> = Promise.resolve();
  private readonly projections = new WeakMap<
    ExecutionAccountingSnapshot<ResourceMetadata>,
    Promise<ResourceMonitorSnapshot>
  >();
  private unsubscribeAccounting: (() => void) | null = null;
  private unsubscribeDaemon: (() => void) | null = null;
  private daemonStatus: CoreExecutionStatus | null = null;
  private lastProjectedDaemonStatus: CoreExecutionStatus | null = null;

  constructor(options: ResourceMonitorServiceOptions = {}) {
    this.codexPoolSummaryReader = options.readCodexPoolSummary;
    this.lastAccounted = this.accounting.getSnapshot();
    this.snapshot = this.project(this.lastAccounted, this.lastOverlay);
  }

  start(getWindow: () => ResourceMonitorWindow | null): void {
    this.getWindow = getWindow;
    this.unsubscribeAccounting ??= this.accounting.subscribe((accounted) => {
      void this.applyCoreSample(accounted).catch(() => {});
    });
    if (!this.unsubscribeDaemon) {
      const daemon = getDaemonExecutionStatus();
      this.daemonStatus = daemon.current();
      this.unsubscribeDaemon = daemon.subscribe((status) => {
        this.daemonStatus = status;
        void this.reproject().catch(() => {});
      });
    }
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    if (this.timer !== null || this.monitoringActive) {
      return;
    }
    this.monitoringActive = true;
    const baseInterval =
      readPositiveIntegerEnv('CANOPY_RESOURCE_MONITOR_INTERVAL_MS') ??
      DEFAULT_SAMPLE_INTERVAL_MS;
    const scheduleNext = (): void => {
      if (!this.monitoringActive) {
        return;
      }
      const delay = Math.min(
        this.isWindowFocused()
          ? baseInterval
          : baseInterval * UNFOCUSED_SAMPLE_INTERVAL_MULTIPLIER,
        MAX_TIMEOUT_DELAY_MS,
      );
      this.timer = setTimeout((): void => {
        this.timer = null;
        void this.sampleNow()
          .catch(() => {})
          .finally((): void => {
            scheduleNext();
          });
      }, delay);
      this.timer.unref?.();
    };
    void this.sampleNow()
      .catch(() => {})
      .finally((): void => {
        scheduleNext();
      });
  }

  private isWindowFocused(): boolean {
    const window = this.getWindow?.() ?? null;
    if (
      !window ||
      typeof window.isDestroyed !== 'function' ||
      window.isDestroyed() ||
      typeof window.isFocused !== 'function'
    ) {
      return false;
    }
    return window.isFocused();
  }

  dispose(): void {
    this.monitoringActive = false;
    this.unsubscribeAccounting?.();
    this.unsubscribeAccounting = null;
    this.unsubscribeDaemon?.();
    this.unsubscribeDaemon = null;
    this.daemonStatus = null;
    this.lastProjectedDaemonStatus = null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.getWindow = null;
    this.lastBroadcastSignature = null;
    this.lastBroadcastAtMs = 0;
    this.activeRegistrations.clear();
    this.accounting.clearChatTurnPending();
    resetExecutionAccountingSamples();
  }

  getSnapshot(): ResourceMonitorSnapshot {
    return this.snapshot;
  }

  snapshotFor(
    accounted: ExecutionAccountingSnapshot<ResourceMetadata>,
  ): ResourceMonitorSnapshot {
    const currentDaemon = getDaemonExecutionStatus().current();
    const daemonChanged = currentDaemon !== this.lastProjectedDaemonStatus;
    return accounted === this.lastAccounted && !daemonChanged
      ? this.snapshot
      : this.project(accounted, this.lastOverlay, daemonChanged, currentDaemon);
  }

  registerProcess(
    registration: ResourceProcessRegistration,
  ): ResourceRegistrationHandle {
    return this.register(registration);
  }

  registerWorkItem(
    registration: ResourceProcessRegistration,
  ): ResourceRegistrationHandle {
    return this.register(registration);
  }

  readMemory(): Promise<ExecutionMemoryReading | undefined> {
    if (!isMemoryHoldActive()) return Promise.resolve(undefined);
    return Promise.resolve({
      availableBytes: 0,
      totalBytes: totalmem(),
      sampledAt: Date.now(),
    });
  }

  reserveChatTurnStart(): Promise<ResourceGuardReservation> {
    return Promise.resolve().then(() => this.admitChatTurnStart());
  }

  private admitChatTurnStart(): ResourceGuardReservation {
    const chatTurns = this.readChatTurnConcurrencySnapshot();
    try {
      return this.accounting.admitChatTurn(
        chatTurns.activeTurns + chatTurns.pendingMessages,
      );
    } catch (error) {
      if (!(error instanceof ChatTurnAdmissionError)) throw error;
      this.recordGuardBlocked('resource_guard_blocked_chat');
      throw new ResourceGuardError(
        error.reason === 'limit' && error.maxActive !== null
          ? chatGuardMessage(error.maxActive)
          : `${BRAND.displayName} is under high memory pressure. Wait for active work to finish before starting another chat.`,
        error.reason,
      );
    }
  }

  reservePipelineExecutionStart(slotId: string): ResourceGuardReservation {
    try {
      return this.accounting.admit('pipeline', slotId);
    } catch (error) {
      if (!(error instanceof ExecutionAdmissionError)) {
        throw error;
      }
      this.recordGuardBlocked('resource_guard_blocked_pipeline');
      throw new ResourceGuardError(pipelineGuardMessage(error), error.reason);
    }
  }

  async sampleNow(): Promise<ResourceMonitorSnapshot> {
    if (this.sampling) {
      return this.snapshot;
    }
    this.sampling = true;
    if (this.unsubscribeDaemon) getDaemonExecutionStatus().reattach();
    try {
      return await this.applyCoreSample(await this.accounting.sample());
    } finally {
      this.sampling = false;
    }
  }

  private applyCoreSample(
    accounted: ExecutionAccountingSnapshot<ResourceMetadata>,
  ): Promise<ResourceMonitorSnapshot> {
    const existing = this.projections.get(accounted);
    if (existing) return existing;
    const daemonAtStart = this.daemonStatus;
    const projected = this.projectionChain
      .catch(() => {})
      .then(async (): Promise<ResourceMonitorSnapshot> => {
        const overlay: DesktopOverlay = {
          chatTurns: this.readChatTurnConcurrencySnapshot(),
          codexPools: await this.readCodexPoolSummary(),
        };
        const projectedDaemon = this.daemonStatus;
        const snapshot = this.project(
          accounted,
          overlay,
          projectedDaemon !== daemonAtStart,
          projectedDaemon,
        );
        this.lastAccounted = accounted;
        this.lastOverlay = overlay;
        this.lastProjectedDaemonStatus = projectedDaemon;
        this.snapshot = snapshot;
        this.broadcast(snapshot);
        await this.handlePressureTransition(snapshot);
        return snapshot;
      });
    this.projections.set(accounted, projected);
    this.projectionChain = projected;
    return projected;
  }

  private reproject(): Promise<ResourceMonitorSnapshot> {
    const projected = this.projectionChain
      .catch(() => {})
      .then(async (): Promise<ResourceMonitorSnapshot> => {
        const projectedDaemon = this.daemonStatus;
        const snapshot = this.project(
          this.lastAccounted,
          this.lastOverlay,
          true,
          projectedDaemon,
        );
        this.lastProjectedDaemonStatus = projectedDaemon;
        this.snapshot = snapshot;
        this.broadcast(snapshot);
        await this.handlePressureTransition(snapshot);
        return snapshot;
      });
    this.projectionChain = projected;
    return projected;
  }

  private project(
    accounted: ExecutionAccountingSnapshot<ResourceMetadata>,
    desktop: DesktopOverlay,
    live = false,
    daemonStatus: CoreExecutionStatus | null = this.daemonStatus,
  ): ResourceMonitorSnapshot {
    const local = this.projectLocal(accounted, desktop, live);
    const merged = daemonStatus
      ? mergeDaemonExecutionStatus(local, daemonStatus, {
          productName: BRAND.displayName,
          now: Date.now(),
        })
      : local;
    const maxConcurrentTurns = readMaxConcurrentChatTurns();
    const pipelines = live
      ? this.accounting.familyStatus().pipeline
      : accounted.families.pipeline;
    const daemonTurns = daemonStatus?.chatTurns;
    const chatTurnsBlocked =
      maxConcurrentTurns !== null &&
      (daemonTurns?.full === true ||
        desktop.chatTurns.activeTurns +
          desktop.chatTurns.pendingMessages +
          this.accounting.chatTurnPending() >=
          maxConcurrentTurns);
    const activeTurns =
      desktop.chatTurns.activeTurns + (daemonTurns?.active ?? 0);
    const pipelinesBlocked =
      pipelines.maxActive !== null &&
      pipelines.active + pipelines.pending >= pipelines.maxActive;
    if (
      merged.guards.chatTurns.blocked === chatTurnsBlocked &&
      merged.guards.chatTurns.activeTurns === activeTurns &&
      merged.guards.pipelines.blocked === pipelinesBlocked
    ) {
      return merged;
    }
    return {
      ...merged,
      guards: {
        ...merged.guards,
        chatTurns: {
          ...merged.guards.chatTurns,
          activeTurns,
          blocked: chatTurnsBlocked,
        },
        pipelines: {
          ...merged.guards.pipelines,
          blocked: pipelinesBlocked,
        },
      },
    };
  }

  private projectLocal(
    accounted: ExecutionAccountingSnapshot<ResourceMetadata>,
    desktop: DesktopOverlay,
    live: boolean,
  ): ResourceMonitorSnapshot {
    const maxConcurrentTurns = readMaxConcurrentChatTurns();
    const pipelines = live
      ? this.accounting.familyStatus().pipeline
      : accounted.families.pipeline;
    const memoryGuardBlocked = live
      ? this.accounting.isMemoryGuardBlocked()
      : accounted.memoryGuardBlocked;
    return {
      version: 1,
      sampledAt: accounted.sampledAt,
      appPid: accounted.rootPid,
      cpuPercent: accounted.cpuPercent,
      memoryRssBytes: accounted.memoryRssBytes,
      processCount: accounted.processCount,
      pressure: accounted.pressure,
      groups: accounted.groups,
      guards: {
        chatTurns: {
          activeTurns: desktop.chatTurns.activeTurns,
          pendingMessages: desktop.chatTurns.pendingMessages,
          maxConcurrentTurns,
          blocked:
            (maxConcurrentTurns !== null &&
              desktop.chatTurns.activeTurns +
                desktop.chatTurns.pendingMessages +
                this.accounting.chatTurnPending() >=
                maxConcurrentTurns) ||
            memoryGuardBlocked,
        },
        pipelines: {
          activeExecutions: pipelines.active,
          maxConcurrentExecutions: pipelines.maxActive,
          blocked: pipelines.blocked,
        },
        codexPools: desktop.codexPools,
      },
      ...(accounted.error ? { error: accounted.error } : {}),
    };
  }

  private register(
    registration: ResourceProcessRegistration,
  ): ResourceRegistrationHandle {
    const initialRegistration = {
      ...registration,
      startedAt: registration.startedAt ?? new Date().toISOString(),
    };
    const handle = this.accounting.register(initialRegistration);
    this.activeRegistrations.set(registration.id, { handle });
    return {
      update: (update): void => {
        if (!this.activeRegistrations.has(registration.id)) {
          return;
        }
        handle.update(update);
      },
      unregister: (): void => {
        const active = this.activeRegistrations.get(registration.id);
        if (!active) {
          return;
        }
        this.activeRegistrations.delete(registration.id);
        active.handle.unregister();
      },
    };
  }

  private async readCodexPoolSummary(): Promise<{
    activeConnections: number;
    liveProcesses: number;
    activeTurns: number;
  }> {
    if (this.codexPoolSummaryReader) {
      return this.codexPoolSummaryReader();
    }
    let snapshots: CodexPoolResourceSnapshotSummary[] = [];
    try {
      const { getCodexRuntimeService } =
        await import('../codex/runtime-service');
      snapshots = getCodexRuntimeService()
        .admin()
        .getResourceSnapshots()
        .filter(isCodexPoolResourceSnapshotSummary);
    } catch {
      snapshots = [];
    }
    return {
      activeConnections: snapshots.reduce(
        (total, snapshot) => total + snapshot.clientCount,
        0,
      ),
      liveProcesses: snapshots.filter(
        (snapshot) => typeof snapshot.pid === 'number',
      ).length,
      activeTurns: snapshots.reduce(
        (total, snapshot) => total + snapshot.activeTurnCount,
        0,
      ),
    };
  }

  private readChatTurnConcurrencySnapshot(): ChatTurnConcurrencySnapshot {
    try {
      if (typeof getChatTurnConcurrencySnapshot === 'function') {
        return getChatTurnConcurrencySnapshot();
      }
    } catch {}
    return { activeTurns: 0, pendingMessages: 0 };
  }

  private broadcast(snapshot: ResourceMonitorSnapshot): void {
    const window = this.getWindow?.() ?? null;
    if (
      !window ||
      typeof window.isDestroyed !== 'function' ||
      window.isDestroyed() ||
      typeof window.webContents.isDestroyed !== 'function' ||
      window.webContents.isDestroyed() ||
      typeof window.webContents.send !== 'function'
    ) {
      return;
    }
    const signature = buildBroadcastSignature(snapshot);
    const now = Date.now();
    if (
      signature === this.lastBroadcastSignature &&
      now - this.lastBroadcastAtMs < MAX_BROADCAST_SILENCE_MS
    ) {
      return;
    }
    this.lastBroadcastSignature = signature;
    this.lastBroadcastAtMs = now;
    sendToWebContents(
      window.webContents,
      IPC_CHANNELS.resourceMonitorSnapshot,
      snapshot,
    );
  }

  private async handlePressureTransition(
    snapshot: ResourceMonitorSnapshot,
  ): Promise<void> {
    const previous = this.lastPersistedPressureLevel;
    const current = snapshot.pressure.level;
    this.lastPersistedPressureLevel = current;
    let suspendedCodexPoolCount = 0;
    if (
      current === 'critical' &&
      getPerformanceLimits()
        .bypassCodexAppServerIdleTimeoutUnderCriticalPressure &&
      Date.now() - this.lastCodexPoolSuspendAttemptAtMs >=
        CODEX_POOL_SUSPEND_ATTEMPT_MIN_INTERVAL_MS
    ) {
      this.lastCodexPoolSuspendAttemptAtMs = Date.now();
      try {
        const { getCodexRuntimeService } =
          await import('../codex/runtime-service');
        suspendedCodexPoolCount = getCodexRuntimeService()
          .admin()
          .suspendIdleWorkersForMemoryPressure();
      } catch {
        suspendedCodexPoolCount = 0;
      }
    }
    let idleClaudeSessionReleaseCount = 0;
    if (
      current === 'critical' &&
      Date.now() - this.lastClaudeIdleReleaseAttemptAtMs >=
        CLAUDE_IDLE_RELEASE_ATTEMPT_MIN_INTERVAL_MS
    ) {
      this.lastClaudeIdleReleaseAttemptAtMs = Date.now();
      try {
        idleClaudeSessionReleaseCount =
          agentSessionRuntime().releaseIdleClaudeSessionsForMemoryPressure();
      } catch {
        idleClaudeSessionReleaseCount = 0;
      }
    }
    if (PRESSURE_RANK[current] <= PRESSURE_RANK[previous]) {
      return;
    }
    if (current === 'warning') {
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: snapshot.sampledAt,
        kind: 'resource_pressure_warning',
        memoryRssBytes: snapshot.memoryRssBytes,
        cpuPercent: snapshot.cpuPercent,
        pressureLevel: snapshot.pressure.level,
        processCount: snapshot.processCount,
      });
      return;
    }
    if (current === 'critical') {
      const memory = process.memoryUsage();
      const heap = getHeapStatistics();
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: snapshot.sampledAt,
        kind: 'resource_pressure_critical',
        mainHeapUsedBytes: memory.heapUsed,
        mainHeapTotalBytes: memory.heapTotal,
        mainHeapLimitBytes: heap.heap_size_limit,
        mainRssBytes: memory.rss,
        mainExternalBytes: memory.external,
        mainArrayBufferBytes: memory.arrayBuffers,
        memoryRssBytes: snapshot.memoryRssBytes,
        cpuPercent: snapshot.cpuPercent,
        pressureLevel: snapshot.pressure.level,
        processCount: snapshot.processCount,
        suspendedCodexPoolCount,
        idleClaudeSessionReleaseCount,
      });
    }
  }

  private recordGuardBlocked(
    kind: 'resource_guard_blocked_chat' | 'resource_guard_blocked_pipeline',
  ): void {
    const snapshot = this.getSnapshot();
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind,
      memoryRssBytes: snapshot.memoryRssBytes,
      cpuPercent: snapshot.cpuPercent,
      pressureLevel: snapshot.pressure.level,
      processCount: snapshot.processCount,
      activeChatTurnCount: snapshot.guards.chatTurns.activeTurns,
      activePipelineExecutionCount: snapshot.guards.pipelines.activeExecutions,
    });
  }
}
