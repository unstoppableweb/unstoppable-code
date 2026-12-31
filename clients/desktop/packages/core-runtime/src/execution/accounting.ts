import type {
  PlatformProcessTable,
  PlatformProcessTableRequest,
} from '../platform/platform-services';
import { wakeLockHolder, wakeLockHolderKey } from '../power/wake-lock-policy';
import {
  buildResourceGroups,
  clampCpuPercent,
  computePressure,
  createProcessSample,
  PROCESS_TABLE_UNAVAILABLE,
  type ProcessTreeOptions,
} from './process-tree';
import {
  EXECUTION_FAMILY_POLICIES,
  ChatTurnAdmissionError,
  ExecutionAdmissionError,
  type ExecutionAccountingLimits,
  type ExecutionAccountingSnapshot,
  type ExecutionFamily,
  type ExecutionFamilyStatus,
  type ExecutionLease,
  type ExecutionMemoryHeadroom,
  type ExecutionRegistration,
  type ExecutionRegistrationHandle,
  type ExecutionReservation,
  type ExecutionResourceItem,
  type ExecutionWakeLock,
} from './types';

export interface ExecutionAccountingOptions<
  TMetadata extends { type: string },
> extends ProcessTreeOptions<TMetadata> {
  readonly readProcessTable: (
    request?: PlatformProcessTableRequest,
  ) => Promise<PlatformProcessTable>;
  readonly hostProcesses?: () => readonly ExecutionResourceItem<TMetadata>[];
  readonly limits: () => ExecutionAccountingLimits;
  readonly guardMemoryBytes?: (
    snapshot: ExecutionAccountingSnapshot<TMetadata>,
  ) => number;
  readonly productName: string;
  readonly onSampleFailure?: (error: unknown) => void;
  readonly wakeLock?: ExecutionWakeLock;
  readonly now?: () => number;
}

function byFamily<T>(
  value: (family: ExecutionFamily) => T,
): Record<ExecutionFamily, T> {
  return {
    pipeline: value('pipeline'),
    script: value('script'),
    terminal: value('terminal'),
    codeGraph: value('codeGraph'),
    agent: value('agent'),
  };
}

interface ExecutionSlot {
  leases: number;
  pending: number;
}

export type ExecutionAccountingListener<TMetadata extends { type: string }> = (
  snapshot: ExecutionAccountingSnapshot<TMetadata>,
) => void;

export class ExecutionAccounting<TMetadata extends { type: string }> {
  private readonly options: ExecutionAccountingOptions<TMetadata>;
  private readonly now: () => number;
  private readonly registrations = new Map<
    string,
    ExecutionRegistration<TMetadata>
  >();
  private readonly slots = new Map<
    ExecutionFamily,
    Map<string | symbol, ExecutionSlot>
  >();
  private chatTurnPendingCount = 0;
  private readonly listeners = new Set<
    ExecutionAccountingListener<TMetadata>
  >();
  private readonly registrationListeners = new Set<() => void>();
  private snapshot: ExecutionAccountingSnapshot<TMetadata>;
  private sampling: Promise<ExecutionAccountingSnapshot<TMetadata>> | null =
    null;
  private registrationVersion = 0;
  private sampledVersion = 0;

  constructor(options: ExecutionAccountingOptions<TMetadata>) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.snapshot = this.emptySnapshot();
  }

  getSnapshot(): ExecutionAccountingSnapshot<TMetadata> {
    return this.snapshot;
  }

  familyStatus(): Record<ExecutionFamily, ExecutionFamilyStatus> {
    const limits = this.options.limits();
    const memoryBlocked = this.memoryGuardBlocked(limits);
    return byFamily((family) => {
      const slots = Array.from(this.familySlots(family).values());
      const active = slots.filter(({ leases }) => leases > 0).length;
      const pending = slots.length - active;
      const maxActive = limits.maxActive[family] ?? null;
      return {
        active,
        pending,
        maxActive,
        blocked:
          (maxActive !== null && active + pending >= maxActive) ||
          (EXECUTION_FAMILY_POLICIES[family].memoryGuarded && memoryBlocked),
      };
    });
  }

  isMemoryGuardBlocked(): boolean {
    return this.memoryGuardBlocked(this.options.limits());
  }

  memoryHeadroom(): ExecutionMemoryHeadroom | undefined {
    const limits = this.options.limits();
    if (
      !limits.memoryGuardEnabled ||
      this.snapshot.pressure.level === 'unknown'
    )
      return undefined;
    const sampledAt = Date.parse(this.snapshot.sampledAt);
    if (!Number.isFinite(sampledAt)) return undefined;
    const criticalMemoryBytes = this.snapshot.pressure.criticalMemoryBytes;
    return {
      availableBytes: criticalMemoryBytes - this.guardMemory(),
      totalBytes: criticalMemoryBytes,
      sampledAt,
    };
  }

  admit(
    family: ExecutionFamily,
    slotId: string | symbol = Symbol(family),
  ): ExecutionReservation {
    const limits = this.options.limits();
    const maxActive = limits.maxActive[family] ?? null;
    const slots = this.familySlots(family);
    const admitted = (slots.get(slotId)?.pending ?? 0) > 0;
    const place = Array.from(slots.keys()).indexOf(slotId);
    const ahead = place === -1 ? slots.size : place;
    if (!admitted && maxActive !== null && ahead >= maxActive) {
      throw new ExecutionAdmissionError(family, 'limit', maxActive);
    }
    if (
      EXECUTION_FAMILY_POLICIES[family].memoryGuarded &&
      this.memoryGuardBlocked(limits)
    ) {
      throw new ExecutionAdmissionError(family, 'memory', maxActive);
    }
    return { release: this.holdSlot(family, slotId, 'pending') };
  }

  admitChatTurn(outside: number): ExecutionReservation {
    const limits = this.options.limits();
    const max = limits.maxActiveChatTurns ?? null;
    if (max !== null && outside + this.chatTurnPendingCount >= max)
      throw new ChatTurnAdmissionError('limit', max);
    if (this.memoryGuardBlocked(limits))
      throw new ChatTurnAdmissionError('memory', max);
    this.chatTurnPendingCount += 1;
    let released = false;
    return {
      release: (): void => {
        if (released) return;
        released = true;
        this.chatTurnPendingCount = Math.max(0, this.chatTurnPendingCount - 1);
      },
    };
  }

  chatTurnPending(): number {
    return this.chatTurnPendingCount;
  }

  clearChatTurnPending(): void {
    this.chatTurnPendingCount = 0;
  }

  track(family: ExecutionFamily, id: string): ExecutionLease {
    const release = this.holdSlot(family, id, 'leases');
    return {
      family,
      id,
      release,
      releaseWhenSettled: (settled): void => {
        void Promise.resolve(settled).then(release, release);
      },
    };
  }

  keepAwake(family: ExecutionFamily, id: string): () => void {
    const kind = EXECUTION_FAMILY_POLICIES[family].keepAwake;
    const wakeLock = this.options.wakeLock;
    if (kind === null || !wakeLock) return (): void => undefined;
    wakeLock.acquire(...wakeLockHolder(kind, id));
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      wakeLock.release(wakeLockHolderKey(kind, id));
    };
  }

  register(
    registration: ExecutionRegistration<TMetadata>,
  ): ExecutionRegistrationHandle<TMetadata> {
    const current: ExecutionRegistration<TMetadata> = {
      ...registration,
      startedAt: registration.startedAt ?? new Date(this.now()).toISOString(),
    };
    this.registrations.set(registration.id, current);
    this.registrationsChanged();
    let active = true;
    return {
      update: (update): void => {
        const existing = this.registrations.get(registration.id);
        if (!active || !existing) return;
        const next: ExecutionRegistration<TMetadata> = {
          ...existing,
          ...update,
          id: existing.id,
        };
        this.registrations.set(registration.id, next);
        if (
          next.pid !== existing.pid ||
          next.processGroupId !== existing.processGroupId
        )
          this.registrationsChanged();
      },
      unregister: (): void => {
        if (!active) return;
        active = false;
        this.registrations.delete(registration.id);
        this.registrationsChanged();
      },
    };
  }

  subscribe(listener: ExecutionAccountingListener<TMetadata>): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  subscribeRegistrations(listener: () => void): () => void {
    this.registrationListeners.add(listener);
    return (): void => {
      this.registrationListeners.delete(listener);
    };
  }

  hasUnsampledRegistrationChanges(): boolean {
    return this.sampledVersion < this.registrationVersion;
  }

  async currentSnapshot(): Promise<ExecutionAccountingSnapshot<TMetadata>> {
    const wanted = this.registrationVersion;
    if (this.sampledVersion >= wanted) return this.snapshot;
    try {
      await this.sample();
      if (this.sampledVersion < wanted) await this.sample();
    } catch {}
    return this.snapshot;
  }

  sample(): Promise<ExecutionAccountingSnapshot<TMetadata>> {
    if (this.sampling) return this.sampling;
    const run = this.sampleOnce()
      .catch((error: unknown) => {
        try {
          this.options.onSampleFailure?.(error);
        } catch {}
        throw error;
      })
      .finally(() => {
        this.sampling = null;
      });
    this.sampling = run;
    return run;
  }

  dispose(): void {
    this.registrations.clear();
    this.registrationVersion += 1;
    for (const slots of this.slots.values())
      for (const [id, slot] of slots) {
        slot.pending = 0;
        if (slot.leases === 0) slots.delete(id);
      }
    this.listeners.clear();
    this.registrationListeners.clear();
    this.snapshot = this.emptySnapshot();
  }

  private familySlots(
    family: ExecutionFamily,
  ): Map<string | symbol, ExecutionSlot> {
    const slots =
      this.slots.get(family) ?? new Map<string | symbol, ExecutionSlot>();
    this.slots.set(family, slots);
    return slots;
  }

  private holdSlot(
    family: ExecutionFamily,
    id: string | symbol,
    kind: keyof ExecutionSlot,
  ): () => void {
    const slots = this.familySlots(family);
    const slot = slots.get(id) ?? { leases: 0, pending: 0 };
    slots.set(id, slot);
    slot[kind] += 1;
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      slot[kind] = Math.max(0, slot[kind] - 1);
      if (slot.leases + slot.pending === 0 && slots.get(id) === slot)
        slots.delete(id);
    };
  }

  private registrationsChanged(): void {
    this.registrationVersion += 1;
    for (const listener of Array.from(this.registrationListeners)) {
      try {
        listener();
      } catch {}
    }
  }

  private memoryGuardBlocked(limits: ExecutionAccountingLimits): boolean {
    if (!limits.memoryGuardEnabled) return false;
    return this.guardMemory() >= this.snapshot.pressure.criticalMemoryBytes;
  }

  private guardMemory(): number {
    return (
      this.options.guardMemoryBytes?.(this.snapshot) ??
      this.snapshot.memoryRssBytes
    );
  }

  private async sampleOnce(): Promise<ExecutionAccountingSnapshot<TMetadata>> {
    const version = this.registrationVersion;
    const hostItems = this.options.hostProcesses?.() ?? [];
    const table = await this.options.readProcessTable();
    const sample = createProcessSample(
      table.kind === 'sampled' ? table.rows : null,
      hostItems,
    );
    const groups = buildResourceGroups(
      Array.from(this.registrations.values()),
      sample,
      {
        ...this.options,
        countRootFromTable: this.options.hostProcesses === undefined,
      },
    );
    const cpuPercent = clampCpuPercent(
      groups.reduce((total, group) => total + group.cpuPercent, 0),
    );
    const memoryRssBytes = groups.reduce(
      (total, group) => total + group.memoryRssBytes,
      0,
    );
    const processCount = groups.reduce(
      (total, group) => total + group.processCount,
      0,
    );
    const limits = this.options.limits();
    const pressure = computePressure(
      memoryRssBytes,
      sample.tableAvailable,
      limits,
      this.options.productName,
    );
    const error =
      !sample.tableAvailable && sample.hostRows.size === 0
        ? PROCESS_TABLE_UNAVAILABLE
        : undefined;
    const next: ExecutionAccountingSnapshot<TMetadata> = {
      sampledAt: new Date(this.now()).toISOString(),
      rootPid: this.options.rootPid,
      cpuPercent,
      memoryRssBytes,
      processCount,
      pressure,
      groups,
      families: this.snapshot.families,
      memoryGuardBlocked: false,
      ...(error ? { error } : {}),
    };
    this.snapshot = next;
    this.sampledVersion = version;
    next.memoryGuardBlocked = this.memoryGuardBlocked(limits);
    next.families = this.familyStatus();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(this.snapshot);
      } catch {}
    }
    return this.snapshot;
  }

  private emptySnapshot(): ExecutionAccountingSnapshot<TMetadata> {
    const limits = this.options.limits();
    const families = byFamily((family) => ({
      active: 0,
      pending: 0,
      maxActive: limits.maxActive[family] ?? null,
      blocked: false,
    }));
    return {
      sampledAt: new Date(this.now()).toISOString(),
      rootPid: this.options.rootPid,
      cpuPercent: 0,
      memoryRssBytes: 0,
      processCount: 0,
      pressure: {
        level: 'unknown',
        reasons: ['resource monitor has not sampled yet'],
        warningMemoryBytes: limits.warningMemoryBytes,
        criticalMemoryBytes: limits.criticalMemoryBytes,
      },
      groups: [],
      families,
      memoryGuardBlocked: false,
    };
  }
}
