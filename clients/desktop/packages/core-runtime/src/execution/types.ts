import type { WakeLockHolderKind } from '../power/wake-lock-policy';

export type ExecutionFamily =
  | 'pipeline'
  | 'script'
  | 'terminal'
  | 'codeGraph'
  | 'agent';

export interface ExecutionFamilyPolicy {
  readonly memoryGuarded: boolean;
  readonly keepAwake: WakeLockHolderKind | null;
}

export const EXECUTION_FAMILY_POLICIES: Readonly<
  Record<ExecutionFamily, ExecutionFamilyPolicy>
> = {
  pipeline: { memoryGuarded: true, keepAwake: 'pipeline' },
  script: { memoryGuarded: false, keepAwake: null },
  terminal: { memoryGuarded: false, keepAwake: null },
  codeGraph: { memoryGuarded: false, keepAwake: null },
  agent: { memoryGuarded: true, keepAwake: null },
};

export type ExecutionResourceGroupId =
  | 'app'
  | 'browser'
  | 'codex'
  | 'claude'
  | 'chat'
  | 'pipelines'
  | 'terminal'
  | 'scripts'
  | 'other';

export type ExecutionResourceKind =
  | 'electron-main'
  | 'electron-renderer'
  | 'electron-utility'
  | 'electron-gpu'
  | 'in-app-browser'
  | 'codex-app-server-pool'
  | 'pipeline-execution'
  | 'pipeline-step'
  | 'chat-provider'
  | 'terminal'
  | 'script'
  | 'hook'
  | 'other';

export type ExecutionPressureLevel = 'unknown' | 'ok' | 'warning' | 'critical';

export interface GenericResourceMetadata {
  type: 'generic';
}

export interface ExecutionResourceItem<TMetadata extends { type: string }> {
  id: string;
  kind: ExecutionResourceKind;
  groupId: ExecutionResourceGroupId;
  label: string;
  pid?: number;
  ppid?: number;
  processGroupId?: number;
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
  startedAt?: string;
  status: 'running' | 'idle' | 'exited' | 'unknown';
  metadata?: TMetadata | GenericResourceMetadata;
  children?: ExecutionResourceItem<TMetadata>[];
}

export interface ExecutionResourceGroup<TMetadata extends { type: string }> {
  id: ExecutionResourceGroupId;
  label: string;
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
  items: ExecutionResourceItem<TMetadata>[];
}

export interface ExecutionPressure {
  level: ExecutionPressureLevel;
  reasons: string[];
  warningMemoryBytes: number;
  criticalMemoryBytes: number;
}

export interface ExecutionRegistration<TMetadata extends { type: string }> {
  id: string;
  groupId: ExecutionResourceGroupId;
  kind: ExecutionResourceKind;
  label: string;
  pid?: number;
  processGroupId?: number;
  startedAt?: string;
  metadata?: TMetadata | GenericResourceMetadata;
}

export interface ExecutionRegistrationHandle<
  TMetadata extends { type: string },
> {
  update(update: Partial<ExecutionRegistration<TMetadata>>): void;
  unregister(): void;
}

export interface ExecutionFamilyStatus {
  active: number;
  pending: number;
  maxActive: number | null;
  blocked: boolean;
}

export interface ExecutionAccountingSnapshot<
  TMetadata extends { type: string },
> {
  sampledAt: string;
  rootPid: number;
  cpuPercent: number;
  memoryRssBytes: number;
  processCount: number;
  pressure: ExecutionPressure;
  groups: ExecutionResourceGroup<TMetadata>[];
  families: Record<ExecutionFamily, ExecutionFamilyStatus>;
  memoryGuardBlocked: boolean;
  error?: string;
}

export interface ExecutionMemoryHeadroom {
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly sampledAt: number;
}

export interface ExecutionAccountingLimits {
  readonly maxActive: Readonly<Partial<Record<ExecutionFamily, number | null>>>;
  readonly memoryGuardEnabled: boolean;
  readonly warningMemoryBytes: number;
  readonly criticalMemoryBytes: number;
  readonly maxActiveChatTurns?: number | null;
}

export interface ExecutionReservation {
  release(): void;
}

export interface ExecutionLease {
  readonly family: ExecutionFamily;
  readonly id: string;
  release(): void;
  releaseWhenSettled(settled: PromiseLike<unknown>): void;
}

export interface ExecutionWakeLock {
  acquire(key: string, reason: string): void;
  release(key: string): void;
}

export type ExecutionAdmissionRefusal = 'limit' | 'memory';

export class ExecutionAdmissionError extends Error {
  readonly code = 'resource-guard-blocked';
  readonly family: ExecutionFamily;
  readonly reason: ExecutionAdmissionRefusal;
  readonly maxActive: number | null;

  constructor(
    family: ExecutionFamily,
    reason: ExecutionAdmissionRefusal,
    maxActive: number | null,
  ) {
    super(
      reason === 'limit'
        ? `Already running ${String(maxActive)} ${family} executions.`
        : `Memory pressure is critical; ${family} work is refused.`,
    );
    this.name = 'ExecutionAdmissionError';
    this.family = family;
    this.reason = reason;
    this.maxActive = maxActive;
  }
}

export type ChatTurnAdmissionRefusal = 'limit' | 'memory';

export class ChatTurnAdmissionError extends Error {
  readonly code = 'resource-guard-blocked';
  readonly reason: ChatTurnAdmissionRefusal;
  readonly maxActive: number | null;

  constructor(reason: ChatTurnAdmissionRefusal, maxActive: number | null) {
    super(
      reason === 'limit'
        ? `Already running ${String(maxActive)} chat turns.`
        : 'Memory pressure refuses another chat turn.',
    );
    this.name = 'ChatTurnAdmissionError';
    this.reason = reason;
    this.maxActive = maxActive;
  }
}
