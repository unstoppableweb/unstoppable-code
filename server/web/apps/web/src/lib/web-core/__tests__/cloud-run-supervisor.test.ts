import type { OperationStatus } from '@canopy/protocol/canopy-core';
import {
  CLOUD_RUN_PARKED_WAKE_MS,
  CLOUD_RUN_WAIT_PARK_AFTER_MS,
  CLOUD_RUN_SUPERVISOR_REASONS,
  cloudRunSandboxMs,
  newCloudRunSupervision,
  type CloudRunActionOutcome,
  type CloudRunProcessEndCause,
  type CloudRunProcessObservation,
  type CloudRunReleaseIntent,
  type CloudRunRunnerExecution,
  type CloudRunSandboxState,
  type CloudRunSupervision,
} from '../cloud-run-supervision';
import {
  createCloudRunSupervisor,
  type CloudRunBudgetReadOptions,
  type CloudRunIncarnationRef,
  type CloudRunRecordView,
  type CloudRunSupervisionClaim,
  type CloudRunSupervisionStore,
  type CloudRunSupervisor,
} from '../cloud-run-supervisor';
import type { CloudRunLocation } from '../cloud-run-location';

const RUN = '0b6c5b0e-6a5f-4c39-9a1e-3f4f7a1d2c11';
const LEASE_TTL_MS = 5 * 60_000;
const LEASE_RENEW_AFTER_MS = 60_000;
const CLAIM_TTL_MS = 60_000;

class Clock {
  private ms = Date.parse('2026-11-12T12:00:00.000Z');
  now = (): Date => new Date(this.ms);
  advance(ms: number): void {
    this.ms += ms;
  }
}

type Fault = 'refused' | 'refused_shown' | 'ends_run';
const UNGRANTED_KEY = "This run needs a key that cloud runs can't use.";
const WORKTREE_REFUSAL =
  "The run's cloud worktree has uncommitted changes, so it can't run the pushed head as it is.";

class FakeCore {
  readonly sandboxes = new Map<
    string,
    {
      readonly id: string;
      readonly incarnationId: string;
      state: CloudRunSandboxState;
      deleted: boolean;
    }
  >();
  readonly processes = new Map<
    string,
    {
      readonly sandboxId: string;
      state: 'starting' | 'running' | 'ended';
      cause: CloudRunProcessEndCause | null;
      deadlineWarned: boolean;
    }
  >();
  readonly faults: Record<'create' | 'start', Fault[]> = {
    create: [],
    start: [],
  };
  outage = false;
  afterCreate: (() => void) | null = null;
  createCalls = 0;
  lostCreateAnswers = 0;

  private fault(call: 'create' | 'start'): CloudRunActionOutcome | null {
    if (this.outage)
      return { ok: false, error: 'transient', message: 'Core is down.' };
    const fault = this.faults[call].shift();
    if (fault === 'refused_shown')
      return {
        ok: false,
        error: 'refused',
        message: WORKTREE_REFUSAL,
        shown: true,
      };
    if (fault === 'ends_run')
      return {
        ok: false,
        error: 'refused',
        message: UNGRANTED_KEY,
        endsRun: true,
      };
    return fault === undefined
      ? null
      : { ok: false, error: fault, message: `Core answered ${fault}.` };
  }

  live(): string[] {
    return [...this.sandboxes.values()]
      .filter((sandbox) => !sandbox.deleted)
      .map((sandbox) => sandbox.id);
  }

  sandboxOf(incarnationId: string): string | undefined {
    return [...this.sandboxes.values()].find(
      (sandbox) => sandbox.incarnationId === incarnationId,
    )?.id;
  }

  processIn(sandboxId: string): string | undefined {
    return [...this.processes.entries()].find(
      ([, process]) => process.sandboxId === sandboxId,
    )?.[0];
  }

  location: CloudRunLocation | undefined = undefined;

  place = async (): Promise<CloudRunActionOutcome> => ({
    ok: true,
    placement: {
      coreContextAccountId: 'acct-1',
      coreBillingProfileId: 'bp-1',
      vcpus: 2,
      runnerLayer: { digest: `sha256:${'a'.repeat(64)}`, url: 'https://layer' },
      ...(this.location === undefined ? {} : { location: this.location }),
    },
  });

  createSandbox = async (
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome> => {
    this.createCalls += 1;
    const fault = this.fault('create');
    if (fault !== null) return fault;
    const existing = this.sandboxOf(ref.incarnationId);
    if (existing !== undefined) return { ok: true, sandboxId: existing };
    const id = `sbx-${this.sandboxes.size + 1}`;
    this.sandboxes.set(id, {
      id,
      incarnationId: ref.incarnationId,
      state: 'ready',
      deleted: false,
    });
    this.afterCreate?.();
    if (this.lostCreateAnswers > 0) {
      this.lostCreateAnswers -= 1;
      return { ok: false, error: 'transient', message: 'The answer was lost.' };
    }
    return { ok: true, sandboxId: id };
  };

  sandboxState = async (
    _ref: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunSandboxState> => {
    if (this.outage) throw new Error('Core read failed.');
    const sandbox = this.sandboxes.get(sandboxId);
    return sandbox === undefined || sandbox.deleted ? 'gone' : sandbox.state;
  };

  deleteSandbox = async (
    _ref: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunActionOutcome> => {
    if (this.outage)
      return { ok: false, error: 'transient', message: 'Core is down.' };
    const sandbox = this.sandboxes.get(sandboxId);
    if (sandbox !== undefined) {
      sandbox.deleted = true;
      for (const process of this.processes.values())
        if (process.sandboxId === sandboxId && process.state !== 'ended') {
          process.state = 'ended';
          process.cause = 'provider_stop';
        }
    }
    return { ok: true };
  };

  startProcess = async (
    ref: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunActionOutcome> => {
    const fault = this.fault('start');
    if (fault !== null) return fault;
    const existing = this.processIn(sandboxId);
    if (existing !== undefined) return { ok: true, processId: existing };
    const id = `proc-${ref.incarnation}-${this.processes.size + 1}`;
    this.processes.set(id, {
      sandboxId,
      state: 'running',
      cause: null,
      deadlineWarned: false,
    });
    return { ok: true, processId: id };
  };

  processState = async (
    _ref: CloudRunIncarnationRef,
    _sandboxId: string,
    processId: string,
  ): Promise<CloudRunProcessObservation> => {
    if (this.outage) throw new Error('Core is down.');
    const process = this.processes.get(processId);
    if (process === undefined) return { state: 'unknown' };
    return process.state === 'ended'
      ? { state: 'ended', cause: process.cause ?? 'exited' }
      : { state: process.state, deadlineWarned: process.deadlineWarned };
  };

  lose(
    incarnationId: string,
    how: 'process' | 'sandbox',
    cause: CloudRunProcessEndCause,
  ): void {
    const sandboxId = this.sandboxOf(incarnationId);
    if (sandboxId === undefined) throw new Error('No sandbox.');
    const processId = this.processIn(sandboxId);
    const process =
      processId === undefined ? undefined : this.processes.get(processId);
    if (process !== undefined) {
      process.state = 'ended';
      process.cause = cause;
    }
    if (how === 'sandbox') {
      const sandbox = this.sandboxes.get(sandboxId);
      if (sandbox !== undefined) sandbox.state = 'gone';
    }
  }

  warnDeadline(incarnationId: string): void {
    const sandboxId = this.sandboxOf(incarnationId);
    const processId =
      sandboxId === undefined ? undefined : this.processIn(sandboxId);
    const process =
      processId === undefined ? undefined : this.processes.get(processId);
    if (process === undefined) throw new Error('No process.');
    process.deadlineWarned = true;
  }
}

class FakeRunner {
  readonly attachedTo = new Set<string>();
  autoAttach = true;
  readonly launches: Array<{ incarnation: number; mode: 'start' | 'resume' }> =
    [];
  readonly saves: Array<{ incarnation: number; checkpoint: boolean }> = [];
  readonly cancels: number[] = [];
  readonly keeps: number[] = [];
  execution: CloudRunRunnerExecution | null = null;
  holder: string | null = null;
  storedHandoff = false;
  loseLaunchAnswers = 0;

  constructor(
    private readonly core: FakeCore,
    private readonly records: FakeRuns,
  ) {}

  attached = (ref: CloudRunIncarnationRef): boolean => {
    if (this.autoAttach && !this.attachedTo.has(ref.incarnationId)) {
      const sandboxId = this.core.sandboxOf(ref.incarnationId);
      if (
        sandboxId !== undefined &&
        this.core.processIn(sandboxId) !== undefined
      )
        this.attachedTo.add(ref.incarnationId);
    }
    if (!this.attachedTo.has(ref.incarnationId)) return false;
    const sandboxId = this.core.sandboxOf(ref.incarnationId);
    const processId =
      sandboxId === undefined ? undefined : this.core.processIn(sandboxId);
    const process =
      processId === undefined ? undefined : this.core.processes.get(processId);
    return process !== undefined && process.state !== 'ended';
  };

  detach(incarnationId: string): void {
    this.autoAttach = false;
    this.attachedTo.delete(incarnationId);
  }

  execution_ = async (
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunRunnerExecution | null> =>
    this.holder === ref.incarnationId ? this.execution : null;

  launch = async (
    ref: CloudRunIncarnationRef,
    mode: 'start' | 'resume',
  ): Promise<CloudRunActionOutcome> => {
    if (!this.attached(ref))
      return { ok: false, error: 'transient', message: 'Detached.' };
    const launched = this.storedHandoff ? 'resume' : mode;
    if (launched === 'resume' && !this.storedHandoff)
      return { ok: false, error: 'refused', message: 'No handoff.' };
    if (this.holder !== ref.incarnationId)
      this.launches.push({ incarnation: ref.incarnation, mode: launched });
    this.holder = ref.incarnationId;
    this.execution = { status: 'running', statusReasonKinds: [] };
    this.records.set('running');
    if (this.loseLaunchAnswers > 0) {
      this.loseLaunchAnswers -= 1;
      return { ok: false, error: 'transient', message: 'Timed out.' };
    }
    return { ok: true, resumed: launched === 'resume' };
  };

  keep = async (
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome> => {
    this.keeps.push(ref.incarnation);
    return { ok: true };
  };

  resumeInPlace = async (): Promise<CloudRunActionOutcome> => {
    this.execution = { status: 'running', statusReasonKinds: [] };
    this.records.set('running');
    return { ok: true };
  };

  save = async (
    ref: CloudRunIncarnationRef,
    checkpoint: boolean,
  ): Promise<CloudRunActionOutcome> => {
    if (!checkpoint && this.execution?.status === 'running')
      return { ok: false, error: 'refused', message: 'The run is running.' };
    this.saves.push({ incarnation: ref.incarnation, checkpoint });
    this.storedHandoff = true;
    this.execution = { status: 'paused', statusReasonKinds: ['host_rollover'] };
    return { ok: true };
  };

  cancel = async (
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome> => {
    this.cancels.push(ref.incarnation);
    this.execution = { status: 'cancelled', statusReasonKinds: [] };
    this.records.set('cancelled');
    return { ok: true };
  };

  close = (ref: CloudRunIncarnationRef): void => {
    this.attachedTo.delete(ref.incarnationId);
    if (this.holder === ref.incarnationId) {
      this.holder = null;
      this.execution = null;
    }
  };

  report(
    status: CloudRunRunnerExecution['status'],
    statusReasonKinds: readonly string[] = [],
    recorded = true,
  ): void {
    this.execution = { status, statusReasonKinds };
    if (!recorded) return;
    this.records.set(
      status === 'success'
        ? 'completed'
        : status === 'failure'
          ? 'failed'
          : status === 'pending'
            ? 'running'
            : status,
    );
  }
}

class FakeRuns {
  status: OperationStatus = 'running';
  statusReason: string | null = null;
  cancelRequested = false;
  resumeRequested = false;
  released = 0;
  readonly recorded: Array<{
    status: string;
    reason: string | null;
    message?: string;
  }> = [];

  set(status: OperationStatus): void {
    if (
      this.status === 'completed' ||
      this.status === 'failed' ||
      this.status === 'cancelled'
    )
      return;
    this.status = status;
  }

  afterRead: (() => void) | null = null;
  checkpointed: () => boolean = () => false;
  readsReason = true;

  read = async (): Promise<CloudRunRecordView> => {
    const view = {
      status: this.status,
      ...(this.readsReason ? { statusReason: this.statusReason } : {}),
      cancelRequested: this.cancelRequested,
      resumeRequested: this.resumeRequested,
      checkpointed: this.checkpointed(),
    };
    const after = this.afterRead;
    this.afterRead = null;
    after?.();
    return view;
  };

  record = async (
    _operationId: string,
    change: {
      readonly status:
        | 'running'
        | 'paused'
        | 'failed'
        | 'cancelled'
        | 'completed';
      readonly reason: string | null;
      readonly message?: string;
    },
  ): Promise<CloudRunActionOutcome> => {
    this.recorded.push(change);
    this.status = change.status;
    this.statusReason = change.reason;
    return { ok: true };
  };

  failFinishes = 0;

  finish = async (): Promise<CloudRunActionOutcome> => {
    if (this.failFinishes > 0) {
      this.failFinishes -= 1;
      return { ok: false, error: 'transient', message: 'Database busy.' };
    }
    this.released += 1;
    return { ok: true };
  };
}

class FakeLeases {
  epoch = 0;
  expiresAt: Date | null = null;
  ended = new Map<number, CloudRunReleaseIntent>();
  renewals = 0;

  constructor(private readonly clock: Clock) {}

  begin = async (
    _operationId: string,
    incarnation: number,
  ): Promise<CloudRunActionOutcome> => {
    if (this.epoch < incarnation) {
      this.epoch = incarnation;
      this.expiresAt = new Date(this.clock.now().getTime() + LEASE_TTL_MS);
    }
    return {
      ok: true,
      incarnationId: `inc-${incarnation}`,
      leaseRenewAt: new Date(this.clock.now().getTime() + LEASE_RENEW_AFTER_MS),
      leaseExpiresAt: this.expiresAt ?? undefined,
    };
  };

  renew = async (
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome> => {
    const now = this.clock.now();
    if (this.expiresAt !== null && this.expiresAt <= now)
      return { ok: false, error: 'lease_lost', message: 'The epoch lapsed.' };
    if (
      ref.incarnation !== this.epoch ||
      this.ended.has(ref.incarnation) ||
      (this.expiresAt !== null && this.expiresAt <= now)
    )
      return { ok: false, error: 'lease_lost', message: 'The epoch ended.' };
    this.renewals += 1;
    this.expiresAt = new Date(now.getTime() + LEASE_TTL_MS);
    return {
      ok: true,
      leaseRenewAt: new Date(now.getTime() + LEASE_RENEW_AFTER_MS),
      leaseExpiresAt: this.expiresAt,
    };
  };

  endCalls = 0;

  end = async (
    ref: CloudRunIncarnationRef,
    reason: CloudRunReleaseIntent,
  ): Promise<CloudRunActionOutcome> => {
    this.endCalls += 1;
    if (!this.ended.has(ref.incarnation))
      this.ended.set(ref.incarnation, reason);
    return { ok: true };
  };
}

class FakeStore implements CloudRunSupervisionStore {
  row: {
    supervision: CloudRunSupervision;
    version: number;
    lockedBy: string | null;
    lockedUntil: Date | null;
    token: string | null;
  } | null = null;
  private claims = 0;
  readonly dead = new Set<string>();
  dieBefore: ((supervision: CloudRunSupervision) => boolean) | null = null;

  adopt = async (now: Date): Promise<number> => {
    if (this.row !== null) return 0;
    this.row = {
      supervision: newCloudRunSupervision(RUN, now),
      version: 1,
      lockedBy: null,
      lockedUntil: null,
      token: null,
    };
    return 1;
  };

  claim = async (input: {
    readonly workerId: string;
    readonly limit: number;
    readonly ttlMs: number;
    readonly now: Date;
    readonly skip?: readonly number[];
  }): Promise<CloudRunSupervisionClaim[]> => {
    const row = this.row;
    if (
      row === null ||
      (input.skip ?? []).includes(1) ||
      row.supervision.phase === 'ended' ||
      row.supervision.wakeAt > input.now ||
      (row.lockedUntil !== null && row.lockedUntil >= input.now)
    )
      return [];
    row.lockedBy = input.workerId;
    row.lockedUntil = new Date(input.now.getTime() + input.ttlMs);
    this.claims += 1;
    row.token = `claim-${this.claims}`;
    return [
      {
        key: 1,
        supervision: row.supervision,
        version: row.version,
        token: row.token,
      },
    ];
  };

  save = async (input: {
    readonly workerId: string;
    readonly claim: CloudRunSupervisionClaim;
    readonly supervision: CloudRunSupervision;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<CloudRunSupervisionClaim | null> => {
    const row = this.row;
    if (this.dieBefore?.(input.supervision) === true) {
      this.dieBefore = null;
      this.dead.add(input.workerId);
    }
    if (
      row === null ||
      this.dead.has(input.workerId) ||
      row.lockedBy !== input.workerId ||
      row.token !== input.claim.token
    )
      return null;
    const wakeAt =
      row.version !== input.claim.version &&
      row.supervision.wakeAt < input.supervision.wakeAt
        ? row.supervision.wakeAt
        : input.supervision.wakeAt;
    row.supervision = { ...input.supervision, wakeAt };
    row.version += 1;
    row.lockedUntil = new Date(input.now.getTime() + input.ttlMs);
    return {
      key: 1,
      supervision: row.supervision,
      version: row.version,
      token: input.claim.token,
    };
  };

  extend = async (input: {
    readonly workerId: string;
    readonly key: number;
    readonly token: string;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<boolean> => {
    const row = this.row;
    if (
      row === null ||
      row.lockedBy !== input.workerId ||
      row.token !== input.token
    )
      return false;
    row.lockedUntil = new Date(input.now.getTime() + input.ttlMs);
    return true;
  };

  release = async (input: {
    readonly workerId: string;
    readonly key: number;
    readonly token: string;
  }): Promise<void> => {
    const row = this.row;
    if (
      row === null ||
      row.lockedBy !== input.workerId ||
      row.token !== input.token ||
      this.dead.has(input.workerId)
    )
      return;
    row.lockedBy = null;
    row.lockedUntil = null;
  };

  get supervision(): CloudRunSupervision {
    if (this.row === null) throw new Error('No supervision.');
    return this.row.supervision;
  }
}

class FakeWaits {
  due = false;
  nextCheckAt: Date | null = null;
  reads = 0;
  readonly keys: Array<readonly string[]> = [];

  parked = async (
    _operationId: string,
    _now: Date,
    waitKeys: readonly string[],
  ): Promise<{ due: boolean; nextCheckAt: Date | null }> => {
    this.reads += 1;
    this.keys.push(waitKeys);
    return { due: this.due, nextCheckAt: this.nextCheckAt };
  };
}

interface Budget {
  spentCredits: number;
  spendCapCredits: number;
  sandboxHoursCap: number;
  session?: { spentCredits: number; exhausted: boolean };
}

interface World {
  readonly clock: Clock;
  budget: Budget | null;
  keptBudget?: Budget;
  readonly budgetReads: (CloudRunBudgetReadOptions | undefined)[];
  budgetFailures: number;
  readonly waits: FakeWaits;
  readonly core: FakeCore;
  readonly runner: FakeRunner;
  readonly runs: FakeRuns;
  readonly leases: FakeLeases;
  readonly store: FakeStore;
  readonly supervisor: CloudRunSupervisor;
  readonly actions: string[];
  driveAsync(
    done: () => boolean,
    options?: { worker?: string; maxTicks?: number; maxStepMs?: number },
  ): Promise<void>;
}

function world(): World {
  const clock = new Clock();
  const core = new FakeCore();
  const runs = new FakeRuns();
  const runner = new FakeRunner(core, runs);
  runs.checkpointed = () => runner.storedHandoff;
  const leases = new FakeLeases(clock);
  const store = new FakeStore();
  const waits = new FakeWaits();
  const actions: string[] = [];
  let self: World | null = null;
  const supervisor = createCloudRunSupervisor({
    store,
    runs,
    leases,
    core,
    waits,
    budget: {
      read: async (_operationId, options) => {
        if (self !== null && self.budgetFailures > 0) {
          self.budgetFailures -= 1;
          throw new Error('The ledger is unavailable.');
        }
        if (self === null || self.budget === null) return null;
        self.budgetReads.push(options);
        return options?.fresh !== true && self.keptBudget !== undefined
          ? { ...self.keptBudget }
          : { ...self.budget };
      },
    },
    runner: {
      attached: runner.attached,
      execution: runner.execution_,
      launch: runner.launch,
      resumeInPlace: runner.resumeInPlace,
      save: runner.save,
      cancel: runner.cancel,
      keep: runner.keep,
      close: runner.close,
      guarded: async () => true,
    },
    now: clock.now,
    claimTtlMs: CLAIM_TTL_MS,
    keepalive: () => () => undefined,
    log: (event, data) => {
      if (event === 'cloud_run_supervisor.action')
        actions.push(
          `${String(data.action)}${data.ok === true ? '' : `!${String(data.error)}`}`,
        );
    },
  });
  const driveAsync = async (
    done: () => boolean,
    options: { worker?: string; maxTicks?: number; maxStepMs?: number } = {},
  ): Promise<void> => {
    const worker = options.worker ?? 'worker-a';
    for (let ticks = 0; ticks < (options.maxTicks ?? 400); ticks += 1) {
      await supervisor.tick(worker);
      if (done()) return;
      const row = store.row;
      const wake = row?.supervision.wakeAt ?? clock.now();
      const step = Math.max(1_000, wake.getTime() - clock.now().getTime());
      clock.advance(
        Math.min(step, options.maxStepMs ?? Number.POSITIVE_INFINITY),
      );
    }
    throw new Error(
      `Not done after the ticks: ${store.row?.supervision.phase ?? 'none'} ${actions.join(',')}`,
    );
  };
  const made: World = {
    budget: null,
    budgetReads: [],
    budgetFailures: 0,
    clock,
    waits,
    core,
    runner,
    runs,
    leases,
    store,
    supervisor,
    actions,
    driveAsync,
  };
  self = made;
  return made;
}

const phaseIs =
  (w: World, phase: CloudRunSupervision['phase']) => (): boolean =>
    w.store.row?.supervision.phase === phase;

describe('the cloud run supervisor (CP-19)', () => {
  it('provisions, launches, renews the lease and tears down a run that ends', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.leases.epoch).toBe(1);
    expect(w.core.live()).toEqual(['sbx-1']);
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);

    const until = w.clock.now().getTime() + 10 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.leases.renewals).toBeGreaterThanOrEqual(9);
    expect(w.leases.expiresAt?.getTime()).toBeGreaterThan(
      w.clock.now().getTime(),
    );

    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.actions.slice(-3)).toEqual([
      'end_incarnation',
      'delete_sandbox',
      'finish',
    ]);
    expect(w.leases.ended.get(1)).toBe('end');
    expect(w.core.live()).toEqual([]);
    expect(w.runs.released).toBe(1);
    expect(w.runs.recorded).toEqual([]);
  });

  it('resumes once from the last checkpoint after host loss, then pauses host_lost', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.core.warnDeadline('inc-1');
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
    );
    w.core.lose('inc-2', 'sandbox', 'provider_stop');
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 3,
    );
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 3,
      mode: 'resume',
    });
    expect(w.store.supervision.hostLossResumes).toBe(1);
    expect(w.core.live()).toEqual(['sbx-3']);
    w.core.lose('inc-3', 'process', 'daemon_lost');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
    expect(w.core.live()).toEqual([]);
    expect(w.runner.launches).toHaveLength(3);
  });

  it('survives a web pod restart: another worker takes the run over from its record', async () => {
    const w = world();
    w.core.afterCreate = () => w.store.dead.add('worker-a');
    await w.supervisor.tick('worker-a');
    expect(w.core.createCalls).toBeGreaterThan(0);
    expect(await w.supervisor.tick('worker-b')).toBe(0);
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(phaseIs(w, 'running'), { worker: 'worker-b' });
    expect(w.leases.epoch).toBe(1);
    expect(w.core.sandboxes.size).toBe(1);
    expect(w.core.processes.size).toBe(1);
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    w.runner.report('failure');
    await w.driveAsync(phaseIs(w, 'ended'), { worker: 'worker-b' });
    expect(w.core.live()).toEqual([]);
  });

  it('records a launched run as running when its record still reads queued', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.status = 'queued';
    w.runner.report('running', [], false);
    await w.driveAsync(() => w.runs.status === 'running');
    expect(w.runs.recorded).toEqual([{ status: 'running', reason: null }]);
    expect(w.store.supervision.incarnation).toBe(1);
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([{ status: 'running', reason: null }]);
  });

  it('fails a run whose sandbox Core refuses', async () => {
    const w = world();
    w.core.faults.create.push('refused');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([
      { status: 'failed', reason: 'sandbox_refused' },
    ]);
    expect(w.runs.released).toBe(1);
  });

  it('tells the run why its worktree refused it (CAN-6869)', async () => {
    const w = world();
    w.core.faults.create.push('refused_shown');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([
      {
        status: 'failed',
        reason: 'sandbox_refused',
        message: WORKTREE_REFUSAL,
      },
    ]);
    expect(w.runs.released).toBe(1);
  });

  it('ends a run whose runner start can never be granted, on its first incarnation, and says why (CAN-11162)', async () => {
    const w = world();
    w.core.faults.start.push('ends_run');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([
      { status: 'failed', reason: 'secrets_refused', message: UNGRANTED_KEY },
    ]);
    expect(w.store.supervision.incarnation).toBe(1);
    expect(w.core.createCalls).toBe(1);
    expect([...w.leases.ended.keys()]).toEqual([1]);
    expect(w.core.live()).toEqual([]);
    expect(w.runs.released).toBe(1);

    const retried = world();
    retried.core.faults.start.push('refused_shown');
    await retried.driveAsync(phaseIs(retried, 'running'));
    expect(retried.leases.ended.get(1)).toBe('abandon');
    expect(retried.store.supervision.incarnation).toBe(2);
  });

  it('cancels a running run on its runner, then tears it down', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.cancelRequested = true;
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runner.cancels).toEqual([1]);
    expect(w.runs.status).toBe('cancelled');
    expect(w.leases.ended.get(1)).toBe('cancel');
    expect(w.core.live()).toEqual([]);
    expect(w.runs.released).toBe(1);
  });

  it('releases the sandbox of a paused run and resumes it as a new incarnation', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['input_required']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: false }]);
    expect(w.leases.ended.get(1)).toBe('pause');
    expect(w.core.live()).toEqual([]);
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
    expect(w.core.live()).toEqual(['sbx-2']);
  });

  it('parks a run that only waits on its owner, then resumes it on a new incarnation once a wait is due', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
      hostWaitKeys: ['host-reply'],
    };
    const soon = w.clock.now().getTime() + CLOUD_RUN_WAIT_PARK_AFTER_MS / 2;
    await w.driveAsync(() => w.clock.now().getTime() >= soon);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.runner.saves).toEqual([]);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('park');
    expect(w.core.live()).toEqual([]);
    expect(w.store.supervision.waitParked).toBe(true);
    expect(w.runs.recorded).toEqual([]);
    w.waits.nextCheckAt = new Date(w.clock.now().getTime() + 60_000);
    await w.driveAsync(() => w.waits.reads >= 2);
    expect(w.store.supervision.wakeAt.getTime()).toBeLessThanOrEqual(
      w.waits.nextCheckAt.getTime(),
    );
    expect(w.waits.keys.at(-1)).toEqual(['host-reply']);
    w.waits.nextCheckAt = null;
    const later = w.clock.now().getTime() + 6 * CLOUD_RUN_PARKED_WAKE_MS;
    await w.driveAsync(() => w.clock.now().getTime() >= later);
    expect(w.store.supervision.phase).toBe('paused');
    expect(w.core.createCalls).toBe(1);
    w.waits.due = true;
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.runner.launches).toEqual([
      { incarnation: 1, mode: 'start' },
      { incarnation: 2, mode: 'resume' },
    ]);
    expect(w.store.supervision.waitParked).toBe(false);
    expect(w.core.live()).toEqual(['sbx-2']);
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.live()).toEqual([]);
  });

  it('ends an incarnation whose lease was lost and resumes the checkpointed run', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.core.warnDeadline('inc-1');
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
    );
    w.leases.expiresAt = new Date(w.clock.now().getTime() - 1);
    await w.driveAsync(
      () =>
        w.store.supervision.incarnation === 3 &&
        w.store.supervision.phase === 'running',
    );
    expect(w.leases.ended.get(2)).toBe('host_lost');
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 3,
      mode: 'resume',
    });
    expect(w.core.live()).toEqual(['sbx-3']);
  });

  it('keeps a run claimable until its finish lands', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.failFinishes = 2;
    w.runner.report('success');
    await w.driveAsync(() => w.store.supervision.retry?.action === 'finish');
    expect(w.store.supervision.phase).toBe('releasing');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.released).toBe(1);
  });

  it('deletes a sandbox whose create answer was lost when the run is cancelled', async () => {
    const w = world();
    w.core.afterCreate = () => {
      w.core.afterCreate = null;
      w.runs.cancelRequested = true;
      throw new Error('The answer was lost.');
    };
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.sandboxes.size).toBe(1);
    expect(w.core.live()).toEqual([]);
    expect(w.runs.recorded).toEqual([{ status: 'cancelled', reason: null }]);
  });

  it('saves a release before it lets the runner go, so a worker that dies then finishes it', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.store.dieBefore = (supervision) =>
      supervision.release?.incarnationEnded === true;
    w.runner.report('success', [], false);
    await w.driveAsync(() => w.store.dead.has('worker-a'));
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(phaseIs(w, 'ended'), { worker: 'worker-b' });
    expect(w.runs.recorded).toEqual([{ status: 'completed', reason: null }]);
    expect(w.core.live()).toEqual([]);
  });

  it('never starts a run again from scratch after launches whose answers were lost', async () => {
    const w = world();
    w.runner.loseLaunchAnswers = 1_000;
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
    expect(w.core.live()).toEqual([]);
  });

  it('never starts a run again after its worker died between the launch and its save', async () => {
    const w = world();
    w.store.dieBefore = (supervision) => supervision.phase === 'running';
    await w.driveAsync(() => w.store.dead.has('worker-a'));
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    w.runner.detach('inc-1');
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(phaseIs(w, 'paused'), {
      worker: 'worker-b',
      maxTicks: 2_000,
    });
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
  });

  it('refuses the save of a step whose claim the same worker took again', async () => {
    const w = world();
    w.core.afterCreate = () => {
      w.core.afterCreate = null;
      w.clock.advance(CLAIM_TTL_MS + 1);
      void w.store.claim({
        workerId: 'worker-a',
        limit: 1,
        ttlMs: CLAIM_TTL_MS,
        now: w.clock.now(),
      });
    };
    await w.supervisor.tick('worker-a');
    expect(w.store.supervision.sandboxId).toBeNull();
  });

  it('resumes from a handoff saved while the record of it was lost', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.store.dieBefore = (supervision) => supervision.release?.saved === true;
    w.core.warnDeadline('inc-1');
    await w.driveAsync(() => w.store.dead.has('worker-a'));
    expect(w.runner.storedHandoff).toBe(true);
    expect(w.store.supervision.checkpointed).toBe(false);
    w.core.lose('inc-1', 'sandbox', 'provider_stop');
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
      { worker: 'worker-b', maxTicks: 2_000 },
    );
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
    expect(w.runs.recorded).toEqual([]);
    expect(w.store.supervision.checkpointed).toBe(true);
    expect(w.store.supervision.hostLossResumes).toBe(1);
  });

  it('keeps an ended run’s data from its runner before its epoch ends (part 8)', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('success', [], false);
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runner.keeps).toEqual([1]);
    expect(w.actions.indexOf('keep_run')).toBeLessThan(
      w.actions.indexOf('end_incarnation'),
    );
  });

  it('acts on nothing once another worker took the run over during its reads', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    const renewals = w.leases.renewals;
    const ends = w.leases.endCalls;
    w.runs.afterRead = () => {
      if (w.store.row !== null) w.store.row.lockedBy = 'worker-b';
    };
    w.clock.advance(LEASE_RENEW_AFTER_MS);
    await w.supervisor.tick('worker-a');
    expect(w.leases.renewals).toBe(renewals);
    expect(w.leases.endCalls).toBe(ends);
    expect(w.runs.recorded).toEqual([]);
  });
});

describe('cloud run budgets (CAN-6881)', () => {
  const HOUR = 60 * 60_000;

  it('pauses a run that reaches its spend cap with budget_exhausted, never failing it, and a resume gives it one more cap', async () => {
    const w = world();
    w.budget = { spentCredits: 40, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'running'));
    w.budget.spentCredits = 100;
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded).toEqual([
      {
        status: 'paused',
        reason: CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted,
      },
    ]);
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.core.live()).toEqual([]);
    w.clock.advance(3 * HOUR);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.core.createCalls).toBe(1);

    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.store.supervision.budgetFloor).toMatchObject({
      spentCredits: 100,
    });
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
    w.budget.spentCredits = 160;
    const until = w.clock.now().getTime() + 5 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.store.supervision.phase).toBe('running');
    w.budget.spentCredits = 200;
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded.at(-1)).toEqual({
      status: 'paused',
      reason: 'budget_exhausted',
    });
  });

  it('pauses a run at its sandbox-hours cap, counting every incarnation’s sandbox time', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 1000, sandboxHoursCap: 1 };
    await w.driveAsync(phaseIs(w, 'running'));
    const half = w.clock.now().getTime() + 30 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= half, {
      maxStepMs: 60_000,
    });
    w.core.warnDeadline('inc-1');
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
    );
    expect(w.store.supervision.sandboxMs).toBeGreaterThanOrEqual(30 * 60_000);
    await w.driveAsync(phaseIs(w, 'paused'), { maxStepMs: 60_000 });
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    expect(w.store.supervision.sandboxMs).toBeGreaterThanOrEqual(HOUR);
    expect(w.store.supervision.sandboxMs).toBeLessThan(HOUR + 5 * 60_000);
    expect(w.store.supervision.sandboxSince ?? null).toBeNull();
  });

  it('counts a sandbox’s time from its first create, when that answer was lost and a replay came much later', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 1000, sandboxHoursCap: 8 };
    let createdAt: number | null = null;
    w.core.lostCreateAnswers = 1;
    w.core.afterCreate = () => {
      if (createdAt !== null) return;
      createdAt = w.clock.now().getTime();
      w.core.outage = true;
    };
    await w.driveAsync(() => createdAt !== null);
    const created = createdAt ?? 0;
    await w.driveAsync(() => w.clock.now().getTime() >= created + 30 * 60_000, {
      maxStepMs: 60_000,
    });
    w.core.outage = false;
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.core.createCalls).toBeGreaterThan(1);
    expect(
      cloudRunSandboxMs(w.store.supervision, w.clock.now()),
    ).toBeGreaterThanOrEqual(w.clock.now().getTime() - created);
  });

  it('reads the budget afresh for a usage limit pause and a resume, so a kept read never hides the charge that reached the cap', async () => {
    const w = world();
    w.runs.readsReason = false;
    w.budget = {
      spentCredits: 39.5,
      spendCapCredits: 40,
      sandboxHoursCap: 8,
      session: { spentCredits: 39.5, exhausted: true },
    };
    w.keptBudget = {
      spentCredits: 12,
      spendCapCredits: 40,
      sandboxHoursCap: 8,
      session: { spentCredits: 12, exhausted: false },
    };
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['provider_usage_limit']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    expect(w.budgetReads.some((read) => read?.fresh === true)).toBe(true);
    expect(w.budgetReads.some((read) => read?.fresh === false)).toBe(true);
    expect(w.budgetReads.every((read) => read?.floorCredits === 0)).toBe(true);
    w.budgetReads.length = 0;
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.budgetReads[0]?.fresh).toBe(true);
    expect(w.store.supervision.budgetFloor).toMatchObject({
      spentCredits: 39.5,
    });
    expect(w.store.supervision.sessionCeilingCredits).toBe(79.5);
  });

  it('starts no new incarnation for a run that is over its budget when a rollover ends', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'running'));
    w.budget.spentCredits = 100;
    w.core.warnDeadline('inc-1');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.epoch).toBe(1);
    expect(w.core.createCalls).toBe(1);
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
  });

  it('starts no incarnation for a run over its budget, and never pauses one whose budget it can’t read', async () => {
    const w = world();
    w.budget = { spentCredits: 120, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.epoch).toBe(0);
    expect(w.core.createCalls).toBe(0);
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);

    const unread = world();
    await unread.driveAsync(phaseIs(unread, 'running'));
    unread.runner.report('success');
    await unread.driveAsync(phaseIs(unread, 'ended'));
    expect(unread.runs.recorded).toEqual([]);
  });

  it('starts an incarnation only once it can read the budget its session ceiling is fixed from, and never pauses a running run for a failed read', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 40, sandboxHoursCap: 8 };
    w.budgetFailures = 3;
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.budgetFailures).toBe(0);
    expect(w.leases.epoch).toBe(1);
    expect(w.store.supervision.sessionCeilingCredits).toBe(40);
    w.budgetFailures = 5;
    const until = w.clock.now().getTime() + 2 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.runs.recorded).toEqual([]);
  });

  it('ends a folder run at its budget, saying why, since it can’t go on in a new sandbox', async () => {
    const w = world();
    w.core.location = {
      kind: 'project',
      projectId: '00000000-0000-4000-8000-0000000000a1',
      templateId: '00000000-0000-4000-8000-0000000000c1',
      checkouts: [
        {
          templateProjectId: '00000000-0000-4000-8000-0000000000d1',
          repository: 'acme/app',
          installationId: '42',
          mountPath: 'app',
          baseRef: 'main',
          baseSha: 'a'.repeat(40),
        },
      ],
    };
    w.budget = { spentCredits: 0, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'running'));
    w.budget.spentCredits = 100;
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([
      { status: 'failed', reason: 'budget_exhausted' },
    ]);
    expect(w.core.live()).toEqual([]);
  });
});

describe('repository folder runs (CAN-6672)', () => {
  const FOLDER: CloudRunLocation = {
    kind: 'project',
    projectId: '00000000-0000-4000-8000-0000000000a1',
    templateId: '00000000-0000-4000-8000-0000000000c1',
    checkouts: [
      {
        templateProjectId: '00000000-0000-4000-8000-0000000000d1',
        repository: 'acme/app',
        installationId: '42',
        mountPath: 'app',
        baseRef: 'main',
        baseSha: 'a'.repeat(40),
      },
    ],
  };

  function folderWorld(): World {
    const w = world();
    w.core.location = FOLDER;
    return w;
  }

  it('ends a folder run that pauses instead of going on in a fresh checkout', async () => {
    const w = folderWorld();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['input_required']);
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runner.saves).toEqual([]);
    expect(w.runs.recorded).toEqual([
      {
        status: 'failed',
        reason: CLOUD_RUN_SUPERVISOR_REASONS.checkoutReleased,
      },
    ]);
    expect(w.core.live()).toEqual([]);
    expect(w.runner.launches).toHaveLength(1);
  });

  it('ends a folder run at its deadline or a host loss, never resuming it elsewhere', async () => {
    const rolled = folderWorld();
    await rolled.driveAsync(phaseIs(rolled, 'running'));
    rolled.core.warnDeadline('inc-1');
    await rolled.driveAsync(phaseIs(rolled, 'ended'));
    expect(rolled.runner.saves).toEqual([]);
    expect(rolled.runs.recorded).toEqual([
      { status: 'failed', reason: 'checkout_released' },
    ]);
    expect(rolled.runner.launches).toHaveLength(1);

    const lost = folderWorld();
    await lost.driveAsync(phaseIs(lost, 'running'));
    lost.core.lose('inc-1', 'process', 'crash');
    await lost.driveAsync(phaseIs(lost, 'ended'));
    expect(lost.runs.recorded).toEqual([
      { status: 'failed', reason: 'checkout_released' },
    ]);
    expect(lost.core.live()).toEqual([]);
  });
});
