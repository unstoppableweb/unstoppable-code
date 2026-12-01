// CAN-6619 (cloud pipelines CP-19): the run supervisor drives each admitted
// cloud run through runner incarnations. CP-19's done-when names this suite:
// the state machine passes against the CP-03 fake runner for runner loss,
// sandbox stop, pod restart, Core outage and deadline rollover, and every
// path tears down or keeps its sandbox as documented; the real-runner chaos
// tests are CP-66. It runs against a fake Core (run sandboxes,
// REG-3145, and the runner process that holds the RUN lease, REG-3144), the
// CP-03 fake runner over a relay that detaches and reattaches, fake lease
// epochs and run records, and an in-memory store with the claim semantics
// of `FOR UPDATE SKIP LOCKED`. Time is a manual clock, so every durable timer
// is checked by when it wakes the run.
//
// Each case ends by checking where its sandboxes went: every path tears its
// sandbox down or keeps it, as docs/planning/2026-11-12-can-6619-cloud-run-
// supervisor/README.md documents.
import type { OperationStatus } from '@canopy/protocol/canopy-core';
import {
  CLOUD_RUN_ATTACH_TIMEOUT_MS,
  CLOUD_RUN_PARKED_WAKE_MS,
  CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS,
  CLOUD_RUN_WAIT_PARK_AFTER_MS,
  CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS,
  CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS,
  CLOUD_RUN_SUPERVISOR_REASONS,
  CLOUD_RUN_BUDGET_DRAIN_MS,
  cloudRunSandboxMs,
  CLOUD_RUN_SUPERVISION_POLL_MS,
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
  set(date: Date): void {
    if (date.getTime() > this.ms) this.ms = date.getTime();
  }
}

type Fault = 'transient' | 'limit' | 'refused' | 'refused_shown';
const WORKTREE_REFUSAL =
  "The run's cloud worktree has uncommitted changes, so it can't run the pushed head as it is.";

/** The fake Core: run sandboxes and their supervised runner process. */
class FakeCore {
  readonly sandboxes = new Map<
    string,
    {
      readonly id: string;
      readonly incarnationId: string;
      state: CloudRunSandboxState;
      creates: number;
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
  /** Faults the next calls answer, in order, per call. */
  readonly faults: Record<'create' | 'start' | 'delete' | 'read', Fault[]> = {
    create: [],
    start: [],
    delete: [],
    read: [],
  };
  /** Whole outage: every call fails transiently. */
  outage = false;
  /** Called after each create lands, before its answer returns. */
  afterCreate: (() => void) | null = null;
  /** How the next sandboxes come up, in order; `ready` when empty. */
  readonly bootAs: Array<'ready' | 'failed' | 'stuck'> = [];
  createCalls = 0;
  /** Creates that land in Core but whose answer is lost. */
  lostCreateAnswers = 0;

  private fault(call: keyof FakeCore['faults']): CloudRunActionOutcome | null {
    if (this.outage)
      return { ok: false, error: 'transient', message: 'Core is down.' };
    const fault = this.faults[call].shift();
    if (fault === 'refused_shown')
      // A worktree that can't host the run, said for its person (CAN-6869).
      return {
        ok: false,
        error: 'refused',
        message: WORKTREE_REFUSAL,
        shown: true,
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

  /** Where the run executes (CAN-6672); global when absent. */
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
    // A replay for the same run and incarnation answers the same sandbox,
    // and a FAILED one is started again (REG-3145).
    const existing = this.sandboxOf(ref.incarnationId);
    if (existing !== undefined) {
      const sandbox = this.sandboxes.get(existing);
      if (sandbox !== undefined && sandbox.state === 'failed') {
        sandbox.creates += 1;
        sandbox.state = this.boot();
      }
      return { ok: true, sandboxId: existing };
    }
    const id = `sbx-${this.sandboxes.size + 1}`;
    this.sandboxes.set(id, {
      id,
      incarnationId: ref.incarnationId,
      state: this.boot(),
      creates: 1,
      deleted: false,
    });
    this.afterCreate?.();
    if (this.lostCreateAnswers > 0) {
      this.lostCreateAnswers -= 1;
      return { ok: false, error: 'transient', message: 'The answer was lost.' };
    }
    return { ok: true, sandboxId: id };
  };

  private boot(): CloudRunSandboxState {
    const next = this.bootAs.shift() ?? 'ready';
    return next === 'stuck' ? 'starting' : next;
  }

  sandboxState = async (
    _ref: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunSandboxState> => {
    if (this.fault('read') !== null) throw new Error('Core read failed.');
    const sandbox = this.sandboxes.get(sandboxId);
    return sandbox === undefined || sandbox.deleted ? 'gone' : sandbox.state;
  };

  /** The runner process each teardown named (CAN-6672). */
  readonly deletedWith: Array<string | null> = [];

  deleteSandbox = async (
    _ref: CloudRunIncarnationRef,
    sandboxId: string,
    processId: string | null = null,
  ): Promise<CloudRunActionOutcome> => {
    this.deletedWith.push(processId);
    const fault = this.fault('delete');
    if (fault !== null) return fault;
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
    // The idempotency key is the incarnation id: a replay answers the first.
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

  /** The sandbox or the process of an incarnation goes. */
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

/**
 * The CP-03 fake runner: one runner per incarnation, attached over a relay
 * that may detach it at any time, holding the run once it is launched. The
 * stored handoff is what a checkpoint or a pause saved for the next one.
 */
class FakeRunner {
  /** Incarnations whose runner is attached now. */
  readonly attachedTo = new Set<string>();
  /** Attach each runner as soon as its process starts. */
  autoAttach = true;
  readonly launches: Array<{ incarnation: number; mode: 'start' | 'resume' }> =
    [];
  readonly saves: Array<{ incarnation: number; checkpoint: boolean }> = [];
  /** Each save's checkpoint drain, in order; undefined is the runner's own. */
  readonly saveDrains: Array<number | undefined> = [];
  readonly cancels: number[] = [];
  /** Incarnations whose ended run's data and transcripts were kept. */
  readonly keeps: number[] = [];
  readonly resumesInPlace: number[] = [];
  readonly closed: number[] = [];
  /** The run on the current runner, once launched. */
  execution: CloudRunRunnerExecution | null = null;
  holder: string | null = null;
  storedHandoff = false;
  failSaves = 0;
  /** Launches that reach the runner but whose answers are lost. */
  loseLaunchAnswers = 0;
  /** The runner refuses every launch. */
  refuseLaunches = false;
  /** Runs while a launch or a save is under way, as a slow one does. */
  duringLaunch: (() => Promise<void>) | null = null;
  duringSave: (() => Promise<void>) | null = null;
  /** As the runner's owner fence: set, a lapsed lease fences the save. */
  leaseLapsed: (() => boolean) | null = null;
  /** An incarnation a worker took over without its staging. */
  unguarded: string | null = null;

  constructor(
    private readonly core: FakeCore,
    private readonly records: FakeRuns,
  ) {}

  /** Looks for the runner of an incarnation already let go. */
  readonly lookedAfterClose: number[] = [];

  attached = (ref: CloudRunIncarnationRef): boolean => {
    if (this.closed.includes(ref.incarnation))
      this.lookedAfterClose.push(ref.incarnation);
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

  /** The relay drops the runner's connection, as sandbox egress does. */
  detach(incarnationId: string): void {
    this.autoAttach = false;
    this.attachedTo.delete(incarnationId);
  }

  reattach(incarnationId: string): void {
    this.autoAttach = true;
    this.attachedTo.add(incarnationId);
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
    if (this.refuseLaunches)
      return { ok: false, error: 'refused', message: 'Refused.' };
    await this.duringLaunch?.();
    // As the port: a stored handoff is resumed from whatever the mode.
    const launched = this.storedHandoff ? 'resume' : mode;
    if (launched === 'resume' && !this.storedHandoff)
      return { ok: false, error: 'refused', message: 'No handoff.' };
    // A keyed resend joins the first launch.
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

  /** The run holds secrets, so the port refuses to resume it in place. */
  withSecrets = false;

  resumeInPlace = async (
    ref: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome> => {
    if (this.withSecrets)
      return { ok: false, error: 'refused', message: 'Secrets.' };
    this.resumesInPlace.push(ref.incarnation);
    this.execution = { status: 'running', statusReasonKinds: [] };
    this.records.set('running');
    return { ok: true };
  };

  save = async (
    ref: CloudRunIncarnationRef,
    checkpoint: boolean,
    drainMs?: number,
  ): Promise<CloudRunActionOutcome> => {
    this.saveDrains.push(drainMs);
    if (this.failSaves > 0) {
      this.failSaves -= 1;
      return { ok: false, error: 'transient', message: 'Export failed.' };
    }
    await this.duringSave?.();
    if (this.leaseLapsed?.() === true)
      return { ok: false, error: 'lease_lost', message: 'Fenced.' };
    // As the runner: a running run's handoff is exported once checkpointed.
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
    // The events ingest records the end the runner reports.
    this.records.set('cancelled');
    return { ok: true };
  };

  close = (ref: CloudRunIncarnationRef): void => {
    this.closed.push(ref.incarnation);
    this.attachedTo.delete(ref.incarnationId);
    if (this.holder === ref.incarnationId) {
      this.holder = null;
      this.execution = null;
    }
  };

  /**
   * The run moves on the runner; the events ingest records it, unless the
   * record lags behind (`recorded: false`).
   */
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

/** The run's operation and admission, as the run records keep them. */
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

  /** Runs once after the next read, as a claim that lapses meanwhile. */
  afterRead: (() => void) | null = null;
  /** Whether a handoff of the run is stored, as the records read it. */
  checkpointed: () => boolean = () => false;
  /** False reads no status reason, as the production records port does. */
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

/** Lease epochs: an incarnation's epoch is its number, granted once. */
class FakeLeases {
  epoch = 0;
  expiresAt: Date | null = null;
  ended = new Map<number, CloudRunReleaseIntent>();
  renewals = 0;
  failRenewals = 0;
  /** Delays a renewal's answer after it committed. */
  replyDelay: (() => Promise<void>) | null = null;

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
    // As the store: an epoch past its expiry is lost, whatever else fails.
    if (this.expiresAt !== null && this.expiresAt <= now)
      return { ok: false, error: 'lease_lost', message: 'The epoch lapsed.' };
    if (this.failRenewals > 0) {
      this.failRenewals -= 1;
      return { ok: false, error: 'transient', message: 'Database busy.' };
    }
    if (
      ref.incarnation !== this.epoch ||
      this.ended.has(ref.incarnation) ||
      (this.expiresAt !== null && this.expiresAt <= now)
    )
      return { ok: false, error: 'lease_lost', message: 'The epoch ended.' };
    this.renewals += 1;
    this.expiresAt = new Date(now.getTime() + LEASE_TTL_MS);
    await this.replyDelay?.();
    return {
      ok: true,
      leaseRenewAt: new Date(now.getTime() + LEASE_RENEW_AFTER_MS),
      leaseExpiresAt: this.expiresAt,
    };
  };

  failEnds = 0;
  endCalls = 0;

  end = async (
    ref: CloudRunIncarnationRef,
    reason: CloudRunReleaseIntent,
  ): Promise<CloudRunActionOutcome> => {
    this.endCalls += 1;
    if (this.failEnds > 0) {
      this.failEnds -= 1;
      return { ok: false, error: 'transient', message: 'Database busy.' };
    }
    if (!this.ended.has(ref.incarnation))
      this.ended.set(ref.incarnation, reason);
    return { ok: true };
  };
}

/** The store, with the claim semantics of `FOR UPDATE SKIP LOCKED`. */
class FakeStore implements CloudRunSupervisionStore {
  row: {
    supervision: CloudRunSupervision;
    version: number;
    lockedBy: string | null;
    lockedUntil: Date | null;
    token: string | null;
  } | null = null;
  private claims = 0;
  admitted = true;
  /** Workers whose saves are lost, as a pod that died before it saved. */
  readonly dead = new Set<string>();
  /** Kills the saving worker before a save this matches lands. */
  dieBefore: ((supervision: CloudRunSupervision) => boolean) | null = null;

  adopt = async (now: Date): Promise<number> => {
    if (this.row !== null || !this.admitted) return 0;
    this.row = {
      supervision: newCloudRunSupervision(RUN, now),
      version: 1,
      lockedBy: null,
      lockedUntil: null,
      token: null,
    };
    return 1;
  };

  /** What each claim was asked to skip. */
  readonly skipped: Array<readonly number[]> = [];

  claim = async (input: {
    readonly workerId: string;
    readonly limit: number;
    readonly ttlMs: number;
    readonly now: Date;
    readonly skip?: readonly number[];
  }): Promise<CloudRunSupervisionClaim[]> => {
    const row = this.row;
    this.skipped.push(input.skip ?? []);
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

  /** Runs on each save that lands, with the record it replaces. */
  onSave:
    | ((before: CloudRunSupervision, after: CloudRunSupervision) => void)
    | null = null;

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
    // A wake that landed since the claim was read keeps the earlier timer.
    const wakeAt =
      row.version !== input.claim.version &&
      row.supervision.wakeAt < input.supervision.wakeAt
        ? row.supervision.wakeAt
        : input.supervision.wakeAt;
    this.onSave?.(row.supervision, input.supervision);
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

  /** `wakeCloudRunSupervision`: the timer to now and the version on. */
  wake(now: Date): void {
    const row = this.row;
    if (row === null) return;
    row.supervision = { ...row.supervision, wakeAt: now };
    row.version += 1;
  }

  get supervision(): CloudRunSupervision {
    if (this.row === null) throw new Error('No supervision.');
    return this.row.supervision;
  }
}

/** A parked run's waits (CAN-6857), as the wait records and chats read. */
class FakeWaits {
  due = false;
  nextCheckAt: Date | null = null;
  reads = 0;
  /** The wait keys each read asked about. */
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

/** The run's spend and caps (CAN-6881), as the budget port reads them. */
interface Budget {
  spentCredits: number;
  spendCapCredits: number;
  sandboxHoursCap: number;
  session?: { spentCredits: number; exhausted: boolean };
}

interface World {
  readonly clock: Clock;
  /** Null reads nothing, which never pauses a run. */
  budget: Budget | null;
  /**
   * What a kept read still says, for reads that aren't fresh; unset, every
   * read is the current budget.
   */
  keptBudget?: Budget;
  /** Each budget read's options, in order. */
  readonly budgetReads: (CloudRunBudgetReadOptions | undefined)[];
  /** How many of the next budget reads fail, as a database outage does. */
  budgetFailures: number;
  readonly waits: FakeWaits;
  readonly core: FakeCore;
  readonly runner: FakeRunner;
  readonly runs: FakeRuns;
  readonly leases: FakeLeases;
  readonly store: FakeStore;
  readonly supervisor: CloudRunSupervisor;
  readonly actions: string[];
  /** Runs the keepalive of the action under way, as its interval does. */
  keep(): Promise<void>;
  /** Steps a worker until `done`, moving the clock to each due timer. */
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
  let kept: (() => Promise<void>) | null = null;
  // Read through the world, so a test sets it after the world is made.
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
      // Read back after a turn, as the staging is.
      guarded: async (ref) => {
        await Promise.resolve();
        return ref.incarnationId !== runner.unguarded;
      },
    },
    now: clock.now,
    claimTtlMs: CLAIM_TTL_MS,
    keepalive: (tick) => {
      kept = tick;
      return () => {
        if (kept === tick) kept = null;
      };
    },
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
    keep: async () => {
      await kept?.();
    },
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

    // Ten minutes of running renews the lease each minute, before it lapses.
    const until = w.clock.now().getTime() + 10 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.leases.renewals).toBeGreaterThanOrEqual(9);
    expect(w.leases.expiresAt?.getTime()).toBeGreaterThan(
      w.clock.now().getTime(),
    );

    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    // The epoch ends before the sandbox goes, and the slot is freed once.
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

  it('treats a relay reconnect as routine, however long the runner stays away', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // Egress drops the runner's WebSocket; it stays away far longer than any
    // attach timeout while the process still runs.
    w.runner.detach('inc-1');
    const until = w.clock.now().getTime() + 4 * CLOUD_RUN_ATTACH_TIMEOUT_MS;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.store.supervision.incarnation).toBe(1);
    expect(w.leases.renewals).toBeGreaterThanOrEqual(10);
    w.runner.reattach('inc-1');
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.createCalls).toBe(1);
    expect(w.runner.launches).toHaveLength(1);
    expect(w.core.live()).toEqual([]);
  });

  it('pauses a run with host_lost when its runner is lost before any checkpoint', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.core.lose('inc-1', 'process', 'crash');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
    // The lost host's sandbox is deleted; a paused run keeps none.
    expect(w.core.live()).toEqual([]);
    expect(w.runner.launches).toHaveLength(1);

    // A person's resume moves its record back to running before its next
    // incarnation begins, so reads never show the lost runner's last report
    // (CAN-6919).
    w.runs.resumeRequested = true;
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
    );
    w.runs.resumeRequested = false;
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
      { status: 'running', reason: null },
    ]);
    expect(w.runs.status).toBe('running');
    expect(w.runner.launches).toHaveLength(2);
  });

  it('records a running run as running when its record still reads paused', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // A run resumed before the supervisor recorded resumes (CAN-6919) kept
    // the pause it recorded while its next incarnation runs.
    w.runs.status = 'paused';
    w.runs.statusReason = 'host_lost';
    // The runner reports it running; only the supervisor writes the record.
    w.runner.report('running', [], false);
    await w.driveAsync(() => w.runs.status === 'running');
    expect(w.runs.recorded).toEqual([{ status: 'running', reason: null }]);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.store.supervision.incarnation).toBe(1);
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([{ status: 'running', reason: null }]);
  });

  it('records a launched run as running when its record still reads queued', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // The start leaves the record queued and nothing but the supervisor
    // moves it (CAN-6673): a live run read queued in the admin list.
    w.runs.status = 'queued';
    w.runner.report('running', [], false);
    await w.driveAsync(() => w.runs.status === 'running');
    expect(w.runs.recorded).toEqual([{ status: 'running', reason: null }]);
    expect(w.store.supervision.incarnation).toBe(1);
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([{ status: 'running', reason: null }]);
  });

  it('rolls a run over at the provider deadline onto a new incarnation', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.core.warnDeadline('inc-1');
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
    );
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('rollover');
    expect(w.runner.launches).toEqual([
      { incarnation: 1, mode: 'start' },
      { incarnation: 2, mode: 'resume' },
    ]);
    // The old sandbox went once the new incarnation was planned; one is live.
    expect(w.core.live()).toEqual(['sbx-2']);
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.live()).toEqual([]);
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
    // The sandbox stops under the run: it resumes once, from the checkpoint.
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
    // Lost again: no second automatic resume.
    w.core.lose('inc-3', 'process', 'daemon_lost');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
    expect(w.core.live()).toEqual([]);
    expect(w.runner.launches).toHaveLength(3);
  });

  it('treats a deadline exit without the warning as host loss', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // REG-3148: Core stopped the process at the session cap with `deadline`.
    w.core.lose('inc-1', 'process', 'deadline');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
    expect(w.core.live()).toEqual([]);
  });

  it('survives a web pod restart: another worker takes the run over from its record', async () => {
    const w = world();
    // Worker A creates the sandbox and dies before it saves that.
    w.core.afterCreate = () => w.store.dead.add('worker-a');
    await w.supervisor.tick('worker-a');
    expect(w.core.createCalls).toBeGreaterThan(0);
    // Worker B cannot claim the run while A's claim holds it.
    expect(await w.supervisor.tick('worker-b')).toBe(0);
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(phaseIs(w, 'running'), { worker: 'worker-b' });
    // B replays A's steps: the same incarnation, the same sandbox and process.
    expect(w.leases.epoch).toBe(1);
    expect(w.core.sandboxes.size).toBe(1);
    expect(w.core.processes.size).toBe(1);
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    w.runner.report('failure');
    await w.driveAsync(phaseIs(w, 'ended'), { worker: 'worker-b' });
    expect(w.core.live()).toEqual([]);
  });

  it('retries a Core outage on the pipeline backoff, then provisions', async () => {
    const w = world();
    w.core.faults.create.push('transient', 'transient', 'transient');
    await w.supervisor.tick('worker-a'); // begin, then the first failure
    const waits: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const wake =
        w.store.supervision.wakeAt.getTime() - w.clock.now().getTime();
      waits.push(wake);
      w.clock.advance(wake);
      await w.supervisor.tick('worker-a');
    }
    expect(waits).toEqual(CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS.slice(0, 3));
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.core.sandboxes.size).toBe(1);
  });

  it('keeps a running run through a Core outage', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.core.outage = true;
    const until = w.clock.now().getTime() + 15 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.store.supervision.incarnation).toBe(1);
    w.core.outage = false;
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.live()).toEqual([]);
  });

  it('abandons an incarnation whose provisioning fails past every retry', async () => {
    const w = world();
    w.core.faults.create.push(
      ...Array.from(
        { length: CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS + 1 },
        (): Fault => 'transient',
      ),
    );
    await w.driveAsync(() => w.store.supervision.phase === 'running');
    expect(w.leases.ended.get(1)).toBe('abandon');
    expect(w.store.supervision.incarnation).toBe(2);
    // A create whose answer never landed may have made a sandbox: the
    // release replays it to learn the sandbox and deletes it.
    expect(w.core.sandboxOf('inc-1')).toBe('sbx-1');
    expect(w.core.live()).toEqual([w.core.sandboxOf('inc-2')]);
  });

  it('queues a run at Core’s sandbox limit for as long as it lasts', async () => {
    const w = world();
    w.core.faults.create.push(
      ...Array.from(
        { length: 2 * CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS },
        (): Fault => 'limit',
      ),
    );
    await w.supervisor.tick('worker-a');
    expect(w.store.supervision.wakeAt.getTime() - w.clock.now().getTime()).toBe(
      CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS,
    );
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.store.supervision.incarnation).toBe(1);
    expect(w.core.createCalls).toBe(
      2 * CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS + 1,
    );
  });

  it('fails a run whose sandbox Core refuses', async () => {
    const w = world();
    w.core.faults.create.push('refused');
    await w.driveAsync(phaseIs(w, 'ended'));
    // Core's own text isn't the person's: the run says only the reason.
    expect(w.runs.recorded).toEqual([
      { status: 'failed', reason: 'sandbox_refused' },
    ]);
    expect(w.runs.released).toBe(1);
  });

  it('tells the run why its worktree refused it (CAN-6869)', async () => {
    // A pinned head a dirty or diverged cloud worktree can't run ends the
    // run, saying why on it, with the same reason.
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

  it('retries a FAILED sandbox once, then starts a new incarnation', async () => {
    const w = world();
    w.core.bootAs.push('failed', 'failed', 'ready');
    await w.driveAsync(phaseIs(w, 'running'));
    // The first sandbox was started twice, then abandoned and deleted.
    expect(w.core.sandboxes.get('sbx-1')).toMatchObject({
      creates: 2,
      deleted: true,
    });
    expect(w.leases.ended.get(1)).toBe('abandon');
    expect(w.store.supervision.incarnation).toBe(2);
    expect(w.core.live()).toEqual(['sbx-2']);
  });

  it('abandons a sandbox stuck starting, and fails the run after repeated failures', async () => {
    const w = world();
    w.core.bootAs.push('stuck', 'stuck', 'stuck', 'stuck', 'stuck', 'stuck');
    await w.driveAsync(phaseIs(w, 'ended'), { maxTicks: 2_000 });
    expect(w.runs.recorded).toEqual([
      { status: 'failed', reason: 'sandbox_unavailable' },
    ]);
    expect(w.leases.ended.size).toBe(3);
    expect(w.core.live()).toEqual([]);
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

  it('cancels a run still provisioning without a runner', async () => {
    const w = world();
    w.core.bootAs.push('stuck');
    await w.driveAsync(() => w.core.sandboxes.size === 1);
    w.runs.cancelRequested = true;
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runner.cancels).toEqual([]);
    expect(w.runs.recorded).toEqual([{ status: 'cancelled', reason: null }]);
    expect(w.core.live()).toEqual([]);
  });

  it('releases the sandbox of a paused run and resumes it as a new incarnation', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['input_required']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: false }]);
    expect(w.leases.ended.get(1)).toBe('pause');
    expect(w.core.live()).toEqual([]);
    // A paused run sleeps; a resume request wakes it onto a new incarnation.
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
    expect(w.core.live()).toEqual(['sbx-2']);
  });

  // CAN-6857: a run whose only running work is host waits (as the runner
  // port reads the run's worker.pipeline.execution.get detail) gives its
  // sandbox back, and its wait answers on the next incarnation.
  it('parks a run that only waits on its owner, then resumes it on a new incarnation once a wait is due', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
      hostWaitKeys: ['host-reply'],
    };
    // A reply that comes within the park delay never costs a sandbox.
    const soon = w.clock.now().getTime() + CLOUD_RUN_WAIT_PARK_AFTER_MS / 2;
    await w.driveAsync(() => w.clock.now().getTime() >= soon);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.runner.saves).toEqual([]);
    // Past it, the run is checkpointed (the waits pause at once), its handoff
    // stored, the epoch ended and the sandbox deleted, and it stays parked.
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('park');
    expect(w.core.live()).toEqual([]);
    expect(w.store.supervision.waitParked).toBe(true);
    // Its record keeps what the runner reported; nothing is recorded for it.
    expect(w.runs.recorded).toEqual([]);
    // No wait is due: it sleeps on its slow timer, or the next reply deadline.
    w.waits.nextCheckAt = new Date(w.clock.now().getTime() + 60_000);
    await w.driveAsync(() => w.waits.reads >= 2);
    expect(w.store.supervision.wakeAt.getTime()).toBeLessThanOrEqual(
      w.waits.nextCheckAt.getTime(),
    );
    // Only the waits it was parked on wake it, never a record an earlier
    // step left open.
    expect(w.waits.keys.at(-1)).toEqual(['host-reply']);
    w.waits.nextCheckAt = null;
    const later = w.clock.now().getTime() + 6 * CLOUD_RUN_PARKED_WAKE_MS;
    await w.driveAsync(() => w.clock.now().getTime() >= later);
    expect(w.store.supervision.phase).toBe('paused');
    expect(w.core.createCalls).toBe(1);
    // The turn it waits on settles: a new incarnation resumes the run from
    // its handoff, where the wait asks again.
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

  it('keeps a run on its sandbox when its parking checkpoint fails, and parks it later', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
    };
    // Every save of the park fails, past its retries.
    w.runner.failSaves = 100;
    await w.driveAsync(
      () =>
        w.actions.filter((action) => action.startsWith('save_run')).length > 10,
    );
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.release === null,
    );
    // The run goes on waiting where it was: no epoch ended, no sandbox let go.
    expect(w.leases.ended.size).toBe(0);
    expect(w.core.live()).toEqual(['sbx-1']);
    // Once saves land again it parks after another delay.
    w.runner.failSaves = 0;
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('park');
    expect(w.store.supervision.waitParked).toBe(true);
  });

  it('parks again a run its failed park left paused by the checkpoint, never as a pause for a person', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
      hostWaitKeys: ['host-reply'],
    };
    // The checkpoint pauses the waits, then every save of the handoff fails.
    w.runner.failSaves = 100;
    await w.driveAsync(() =>
      w.actions.some((action) => action.startsWith('save_run')),
    );
    w.runner.execution = {
      status: 'paused',
      statusReasonKinds: ['host_rollover'],
    };
    await w.driveAsync(
      () =>
        w.actions.filter((action) => action.startsWith('save_run')).length > 10,
    );
    // Once a save lands, the run is parked, waiting on its waits.
    w.runner.failSaves = 0;
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('park');
    expect(w.store.supervision.waitParked).toBe(true);
    expect(w.store.supervision.parkedWaitKeys).toEqual(['host-reply']);
  });

  it('parks again a run its failed park left paused even after a runner read it missed', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
      hostWaitKeys: ['host-reply'],
    };
    // Every save of the park fails, so the run goes back to running, and
    // the first read of the runner after that is lost.
    w.runner.failSaves = 100;
    await w.driveAsync(() =>
      w.actions.some((action) => action.startsWith('save_run')),
    );
    w.runner.execution = null;
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.release === null &&
        (w.store.supervision.idleSince ?? null) === null,
    );
    w.runner.execution = {
      status: 'paused',
      statusReasonKinds: ['host_rollover'],
    };
    w.runner.failSaves = 0;
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('park');
    expect(w.store.supervision.waitParked).toBe(true);
    expect(w.store.supervision.parkedWaitKeys).toEqual(['host-reply']);
  });

  it('ends a park whose incarnation lost its lease as a host loss, never back on that incarnation', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
      hostWaitKeys: ['host-reply'],
    };
    // The park's checkpoint finds the incarnation fenced.
    w.runner.leaseLapsed = () => true;
    await w.driveAsync(() =>
      w.actions.some((action) => action.startsWith('save_run')),
    );
    w.runner.leaseLapsed = null;
    // The fenced incarnation never goes back to running without its lease:
    // it is let go as a host loss, which pauses a run with no checkpoint
    // for a person.
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('host_lost');
    expect(w.core.live()).toEqual([]);
    expect(w.store.supervision.waitParked).not.toBe(true);
  });

  it('keeps a run whose waits answer before the park delay, and cancels a parked run without a sandbox', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
    };
    const soon = w.clock.now().getTime() + CLOUD_RUN_WAIT_PARK_AFTER_MS / 2;
    await w.driveAsync(() => w.clock.now().getTime() >= soon);
    // Another step starts: the run is no longer only waiting.
    w.runner.execution = { status: 'running', statusReasonKinds: [] };
    const past = w.clock.now().getTime() + 2 * CLOUD_RUN_WAIT_PARK_AFTER_MS;
    await w.driveAsync(() => w.clock.now().getTime() >= past);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.runner.saves).toEqual([]);
    // Waiting again starts the delay over, then parks.
    w.runner.execution = {
      status: 'running',
      statusReasonKinds: [],
      onlyHostWaits: true,
    };
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    // A cancel ends the parked run with no new sandbox.
    w.runs.cancelRequested = true;
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.createCalls).toBe(1);
    expect(w.runs.recorded).toEqual([{ status: 'cancelled', reason: null }]);
    expect(w.runs.released).toBe(1);
  });

  it('resumes a run with secrets on a new incarnation after a transient provider pause', async () => {
    const w = world();
    w.runner.withSecrets = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['provider_temporarily_unavailable'], false);
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
      { maxTicks: 2_000 },
    );
    expect(w.runner.resumesInPlace).toEqual([]);
    expect(w.leases.ended.get(1)).toBe('rollover');
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
  });

  it('resumes a transient provider pause in place on the pipeline backoff', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['provider_temporarily_unavailable']);
    const pausedAt = w.clock.now().getTime();
    await w.driveAsync(() => w.runner.resumesInPlace.length === 1);
    expect(w.clock.now().getTime() - pausedAt).toBeGreaterThanOrEqual(
      CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[0] ?? 0,
    );
    // The sandbox stays: nothing was released.
    expect(w.core.live()).toEqual(['sbx-1']);
    expect(w.runner.saves).toEqual([]);
    expect(w.store.supervision.incarnation).toBe(1);
  });

  it('releases the sandbox after ten transient provider pauses in a row', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    for (
      let attempt = 0;
      attempt < CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS;
      attempt += 1
    ) {
      w.runner.report('paused', ['provider_temporarily_unavailable']);
      await w.driveAsync(() => w.runner.resumesInPlace.length === attempt + 1);
    }
    w.runner.report('paused', ['provider_temporarily_unavailable']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.core.live()).toEqual([]);
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: false }]);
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
    // Every worker was away past the lease TTL: the store refuses to renew.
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

  it('retries a failed lease renewal on its backoff instead of at once', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    const before = w.leases.renewals;
    w.leases.failRenewals = 2;
    // Let the next renewal come due and fail: the run waits out the backoff.
    const due = w.store.supervision.leaseRenewAt;
    if (due === null) throw new Error('No renewal planned.');
    w.clock.set(due);
    await w.supervisor.tick('worker-a');
    expect(w.store.supervision.leaseRenewFailures).toBe(1);
    expect(
      (w.store.supervision.leaseRenewAt?.getTime() ?? 0) -
        w.clock.now().getTime(),
    ).toBe(CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[0]);
    expect(w.leases.failRenewals).toBe(1);
    // The second failure and then a renewal, each after its delay; the run
    // keeps its sandbox throughout.
    await w.driveAsync(() => w.leases.renewals > before);
    expect(w.store.supervision.phase).toBe('running');
    expect(w.store.supervision.leaseRenewFailures).toBe(0);
    expect(w.store.supervision.retry).toBeNull();
    expect(w.core.live()).toEqual(['sbx-1']);
  });

  it('records the end its runner reported when the run record has not caught up', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('success', [], false);
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([{ status: 'completed', reason: null }]);
    expect(w.core.live()).toEqual([]);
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

  it('lets an incarnation go when its epoch cannot be ended, with its runner client closed', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.leases.failEnds = CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS + 1;
    w.runner.report('failure');
    await w.driveAsync(phaseIs(w, 'ended'), { maxTicks: 1_000 });
    expect(w.runner.closed).toContain(1);
    expect(w.leases.endCalls).toBe(CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS + 1);
    expect(w.core.live()).toEqual([]);
    expect(w.runs.released).toBe(1);
  });

  it('pauses a run once its lease renewal fails past every retry', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.leases.failRenewals = 1_000;
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    // The release went through: the running run checkpointed and saved,
    // fenced and torn down, once.
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('pause');
    expect(w.core.live()).toEqual([]);
  });

  it('keeps the lease its keepalive renewed during a long launch', async () => {
    const w = world();
    w.runner.duringLaunch = async () => {
      w.runner.duringLaunch = null;
      for (let minute = 0; minute < 5; minute += 1) {
        w.clock.advance(60_000);
        await w.keep();
      }
      // The next renewal fails once: it is retried on its backoff, not
      // given up on a lease the record thinks is about to lapse.
      w.leases.failRenewals = 1;
    };
    await w.driveAsync(phaseIs(w, 'running'));
    const renewals = w.leases.renewals;
    await w.driveAsync(() => w.leases.renewals > renewals + 2);
    expect(w.store.row?.supervision.phase).toBe('running');
    expect(w.store.row?.supervision.leaseExpiresAt).toEqual(w.leases.expiresAt);
    expect(w.runner.saves).toEqual([]);
  });

  it('keeps a keepalive renewal whose answer lands after its action', async () => {
    const w = world();
    w.runner.duringLaunch = async () => {
      w.runner.duringLaunch = null;
      w.clock.advance(290_000);
      // The renewal commits during the launch; its answer comes after, and
      // the next renewal fails once.
      w.leases.replyDelay = () => {
        w.leases.replyDelay = null;
        w.leases.failRenewals = 1;
        return new Promise((resolve) => setImmediate(resolve));
      };
      void w.keep();
    };
    await w.driveAsync(phaseIs(w, 'running'));
    const renewals = w.leases.renewals;
    await w.driveAsync(() => w.leases.renewals > renewals + 1);
    expect(w.store.row?.supervision.phase).toBe('running');
    expect(w.runner.saves).toEqual([]);
  });

  it('keeps renewing the lease while the checkpoint of a renewal that gave up drains', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.leaseLapsed = () =>
      w.leases.expiresAt !== null && w.leases.expiresAt <= w.clock.now();
    w.leases.failRenewals = 1_000;
    // The renewal service recovers while the checkpoint drains for longer
    // than the lease had left.
    w.runner.duringSave = async () => {
      w.runner.duringSave = null;
      w.leases.failRenewals = 0;
      for (let step = 0; step < 6; step += 1) {
        w.clock.advance(20_000);
        await w.keep();
      }
    };
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('pause');
    expect(w.core.live()).toEqual([]);
  });

  it('cancels a run queued at Core’s sandbox limit without making a sandbox', async () => {
    const w = world();
    w.core.faults.create.push('limit', 'limit', 'limit', 'limit');
    await w.driveAsync(() => w.core.createCalls > 0);
    w.runs.cancelRequested = true;
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.sandboxes.size).toBe(0);
    expect(w.runs.recorded).toEqual([{ status: 'cancelled', reason: null }]);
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

  it('never looks for the runner of an incarnation it let go', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // The sandbox delete fails after the epoch ended, so the release stays
    // under way for a while, and another worker finishes it.
    w.core.faults.delete.push('transient', 'transient');
    w.runner.report('success');
    await w.driveAsync(() => w.leases.ended.has(1));
    w.store.dead.add('worker-a');
    await w.driveAsync(phaseIs(w, 'ended'), { worker: 'worker-b' });
    expect(w.core.live()).toEqual([]);
    expect(w.runner.lookedAfterClose).toEqual([]);
  });

  it('spends a FAILED sandbox’s one retry only once Core takes it', async () => {
    const w = world();
    w.core.bootAs.push('failed', 'ready');
    // The retry's first create fails transiently, then lands.
    w.core.afterCreate = () => {
      w.core.faults.create.push('transient');
      w.core.afterCreate = null;
    };
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.store.supervision.incarnation).toBe(1);
    expect(w.leases.ended.size).toBe(0);
    expect(w.core.sandboxes.get('sbx-1')).toMatchObject({ creates: 2 });
    expect(w.core.live()).toEqual(['sbx-1']);
  });

  it('starts a new streak of in-place resumes once the run recovered', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      w.runner.report('paused', ['provider_temporarily_unavailable']);
      await w.driveAsync(() => w.runner.resumesInPlace.length === attempt + 1);
    }
    // The run runs well past the streak window, then pauses again: the
    // first delay applies, not the fourth.
    const recovered = w.clock.now().getTime() + 20 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= recovered);
    w.runner.report('paused', ['provider_temporarily_unavailable']);
    const pausedAt = w.clock.now().getTime();
    await w.driveAsync(() => w.runner.resumesInPlace.length === 4);
    expect(w.clock.now().getTime() - pausedAt).toBeLessThan(
      (CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[0] ?? 0) + 6_000,
    );
    expect(w.store.supervision.providerResumes).toBe(1);
  });

  it('saves a release before it lets the runner go, so a worker that dies then finishes it', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // Worker a dies right after the incarnation is ended.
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
    // The first launch reached the runner; no incarnation started it again.
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
    expect(w.core.live()).toEqual([]);
  });

  it('never starts a run again from scratch when its runner goes away after a lost launch answer', async () => {
    const w = world();
    w.runner.loseLaunchAnswers = 1;
    await w.driveAsync(() => w.runner.launches.length === 1);
    w.runner.detach('inc-1');
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
  });

  it('abandons an incarnation whose runner never started, and starts the run on the next', async () => {
    const w = world();
    w.runner.autoAttach = false;
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'launching' && w.core.live().length > 0,
    );
    w.core.lose('inc-1', 'process', 'start_failed');
    w.runner.autoAttach = true;
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.leases.ended.get(1)).toBe('abandon');
    expect(w.runner.launches).toEqual([{ incarnation: 2, mode: 'start' }]);
    expect(w.runs.recorded).toEqual([]);
  });

  it('never starts a run again after its worker died between the launch and its save', async () => {
    const w = world();
    // Worker a dies right after the runner took the launch.
    w.store.dieBefore = (supervision) => supervision.phase === 'running';
    await w.driveAsync(() => w.store.dead.has('worker-a'));
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    // The runner goes away before worker b takes the run over.
    w.runner.detach('inc-1');
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(phaseIs(w, 'paused'), {
      worker: 'worker-b',
      maxTicks: 2_000,
    });
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
  });

  it('keeps an action’s retry budget through failed lease renewals', async () => {
    const w = world();
    w.core.faults.create.push(
      ...Array.from(
        { length: CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS + 1 },
        (): Fault => 'transient',
      ),
    );
    // Every renewal fails once, then succeeds, while the create retries.
    let flip = false;
    const renew = w.leases.renew;
    w.leases.renew = async (ref) => {
      flip = !flip;
      if (flip)
        return { ok: false, error: 'transient', message: 'Database busy.' };
      return renew(ref);
    };
    await w.driveAsync(() => w.leases.ended.get(1) === 'abandon', {
      maxTicks: 4_000,
    });
    expect(w.leases.ended.get(1)).toBe('abandon');
  });

  it('keeps a wake that landed during its reads through a failed action', async () => {
    const w = world();
    w.core.faults.create.push('transient');
    // A cancel lands after the run is read, before the decision to create
    // its sandbox: its wake must survive that create's failure.
    const cancelWhileCreating = (): void => {
      const supervision = w.store.row?.supervision;
      // The create is next once the run is provisioning with its placement
      // pinned, where a placement is kept.
      const placed =
        supervision !== undefined &&
        !('placement' in supervision && supervision.placement === null);
      if (supervision?.phase !== 'provisioning' || !placed) {
        w.runs.afterRead = cancelWhileCreating;
        return;
      }
      w.runs.cancelRequested = true;
      w.store.wake(w.clock.now());
    };
    w.runs.afterRead = cancelWhileCreating;
    await w.supervisor.tick('worker-a');
    expect(w.actions).toContain('create_sandbox!transient');
    // The same step reads the run again and carries the cancel through.
    expect(w.store.supervision.phase).toBe('ended');
    expect(w.runs.recorded).toEqual([{ status: 'cancelled', reason: null }]);
  });

  it('refuses the save of a step whose claim the same worker took again', async () => {
    const w = world();
    // The create outlives its claim, and the same worker claims the run
    // again meanwhile, as a stalled keepalive would let it.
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
    // The stale step's result is not written over the newer claim.
    expect(w.store.supervision.sandboxId).toBeNull();
  });

  it('resumes from a handoff saved while the record of it was lost', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    // Worker a dies right after the rollover's save lands on the runner,
    // before the supervision records it.
    w.store.dieBefore = (supervision) => supervision.release?.saved === true;
    w.core.warnDeadline('inc-1');
    await w.driveAsync(() => w.store.dead.has('worker-a'));
    expect(w.runner.storedHandoff).toBe(true);
    expect(w.store.supervision.checkpointed).toBe(false);
    // Its host is gone before worker b takes over: the records hold the
    // handoff, so the host loss resumes from it with no person.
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

  it('records host_lost for a run paused for a person whose host is lost before its handoff', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.set('paused');
    w.runner.report('paused', ['input_required'], false);
    w.runner.detach('inc-1');
    w.core.lose('inc-1', 'sandbox', 'provider_stop');
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'host_lost' },
    ]);
  });

  it('rolls a run over that a worker took over without its staging', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.unguarded = 'inc-1';
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
      { maxTicks: 2_000 },
    );
    expect(w.leases.ended.get(1)).toBe('rollover');
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
  });

  it('never starts a run again when a worker without its staging takes over a sent launch', async () => {
    const w = world();
    // Worker a sends the launch and dies before it saves the answer; worker
    // b takes the run over without the incarnation's staging.
    w.store.dieBefore = (supervision) => supervision.phase === 'running';
    await w.driveAsync(() => w.store.dead.has('worker-a'));
    expect(w.store.supervision).toMatchObject({
      phase: 'launching',
      launched: true,
      retry: null,
    });
    w.runner.unguarded = 'inc-1';
    w.clock.advance(CLAIM_TTL_MS + 1);
    await w.driveAsync(phaseIs(w, 'paused'), {
      worker: 'worker-b',
      maxTicks: 2_000,
    });
    expect(w.runner.launches).toEqual([{ incarnation: 1, mode: 'start' }]);
    expect(w.leases.ended.get(1)).toBe('host_lost');
  });

  it('abandons an incarnation taken over without its staging before its launch', async () => {
    const w = world();
    w.runner.unguarded = 'inc-1';
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.leases.ended.get(1)).toBe('abandon');
    expect(w.runner.launches).toEqual([{ incarnation: 2, mode: 'start' }]);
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

  it('keeps nothing from a runner whose host is gone (part 8)', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.core.lose('inc-1', 'process', 'crash');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runner.keeps).toEqual([]);
  });

  it('acts on nothing once another worker took the run over during its reads', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    const renewals = w.leases.renewals;
    const ends = w.leases.endCalls;
    // Worker a's claim lapses while it reads; worker b claims the run.
    w.runs.afterRead = () => {
      if (w.store.row !== null) w.store.row.lockedBy = 'worker-b';
    };
    w.clock.advance(LEASE_RENEW_AFTER_MS);
    await w.supervisor.tick('worker-a');
    expect(w.leases.renewals).toBe(renewals);
    expect(w.leases.endCalls).toBe(ends);
    expect(w.runs.recorded).toEqual([]);
  });

  it('marks the run paused before a pause release parks it', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['input_required'], false);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.status).toBe('paused');
    expect(w.core.live()).toEqual([]);
  });

  it('gives an attached runner every attempt of its save', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.failSaves = CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS - 1;
    w.core.warnDeadline('inc-1');
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
      { maxTicks: 2_000 },
    );
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('rollover');
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
  });

  it('keeps what an action did when a wake lands while it runs', async () => {
    const w = world();
    // A cancel's wake lands while the sandbox is being created.
    w.core.afterCreate = () => {
      w.store.wake(w.clock.now());
      w.core.afterCreate = null;
    };
    await w.supervisor.tick('worker-a');
    expect(w.store.supervision.sandboxId).toBe('sbx-1');
    w.runs.cancelRequested = true;
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.core.live()).toEqual([]);
  });

  it('spends a person’s resume whose launch gave up, and starts no more incarnations', async () => {
    const w = world();
    // As the store: a resume is spent once the run is saved running or
    // ended, or saved paused from another phase.
    w.store.onSave = (before, after) => {
      if (
        after.phase === 'running' ||
        after.phase === 'ended' ||
        (after.phase === 'paused' && before.phase !== 'paused')
      )
        w.runs.resumeRequested = false;
    };
    w.runner.refuseLaunches = true;
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    expect(w.runs.recorded.at(-1)).toEqual({
      status: 'paused',
      reason: CLOUD_RUN_SUPERVISOR_REASONS.hostLost,
    });
    const epoch = w.leases.epoch;
    w.runs.resumeRequested = true;
    await w.driveAsync(() => w.leases.epoch > epoch, { maxTicks: 2_000 });
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 2_000 });
    // The run waits for a new resume: no incarnation starts on its own.
    for (let tick = 0; tick < 20; tick += 1) {
      await w.supervisor.tick('worker-a');
      w.clock.advance(60_000);
    }
    expect(w.leases.epoch).toBe(epoch + 1);
    expect(w.store.supervision.phase).toBe('paused');
    expect(w.runs.resumeRequested).toBe(false);
  });

  it('starts a resume asked while the run’s release was under way', async () => {
    const w = world();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['input_required']);
    w.runs.resumeRequested = true;
    await w.driveAsync(
      () =>
        w.store.supervision.phase === 'running' &&
        w.store.supervision.incarnation === 2,
      { maxStepMs: 1_000 },
    );
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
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
    // Saved as for a pause, its runner fenced before its sandbox goes.
    expect(w.runs.recorded).toEqual([
      {
        status: 'paused',
        reason: CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted,
      },
    ]);
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.core.live()).toEqual([]);
    // A paused run for its budget sleeps, with no sandbox.
    w.clock.advance(3 * HOUR);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.core.createCalls).toBe(1);

    // A person's resume gives it one more cap, counted from what it spent.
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
    // Half an hour, then a deadline rollover onto a new sandbox.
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
    // The second sandbox's time counts with the first's.
    await w.driveAsync(phaseIs(w, 'paused'), { maxStepMs: 60_000 });
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    expect(w.store.supervision.sandboxMs).toBeGreaterThanOrEqual(HOUR);
    expect(w.store.supervision.sandboxMs).toBeLessThan(HOUR + 5 * 60_000);
    expect(w.store.supervision.sandboxSince ?? null).toBeNull();
  });

  it('pauses a run its AI Credits ceiling stopped near its cap for its budget, and any other usage limit for a person', async () => {
    const near = world();
    near.budget = {
      spentCredits: 95,
      spendCapCredits: 100,
      sandboxHoursCap: 8,
    };
    await near.driveAsync(phaseIs(near, 'running'));
    near.runner.report('paused', ['provider_usage_limit']);
    await near.driveAsync(phaseIs(near, 'paused'));
    expect(near.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    expect(near.leases.ended.get(1)).toBe('budget');

    // An empty wallet stops it far below its cap: a pause for a person.
    const far = world();
    far.budget = { spentCredits: 10, spendCapCredits: 100, sandboxHoursCap: 8 };
    await far.driveAsync(phaseIs(far, 'running'));
    far.runner.report('paused', ['provider_usage_limit']);
    await far.driveAsync(phaseIs(far, 'paused'));
    expect(far.leases.ended.get(1)).toBe('pause');
    expect(far.runs.recorded).not.toContainEqual(
      expect.objectContaining({ reason: 'budget_exhausted' }),
    );
  });

  it('gives a run its ceiling stopped short of its cap its next cap on resume, with no status reason read back', async () => {
    const w = world();
    w.runs.readsReason = false;
    w.budget = { spentCredits: 95, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['provider_usage_limit']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.store.supervision.budgetPaused).toBe(true);
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    // Its caps count from the 95 it had spent: it runs on to 195.
    expect(w.store.supervision.budgetFloor).toMatchObject({ spentCredits: 95 });
    expect(w.store.supervision.budgetPaused).toBe(false);
    w.budget.spentCredits = 150;
    const until = w.clock.now().getTime() + 5 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= until);
    expect(w.store.supervision.phase).toBe('running');
  });

  it('counts a sandbox’s time from its first create, when that answer was lost and a replay came much later', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 1000, sandboxHoursCap: 8 };
    let createdAt: number | null = null;
    w.core.lostCreateAnswers = 1;
    w.core.afterCreate = () => {
      if (createdAt !== null) return;
      createdAt = w.clock.now().getTime();
      // Core created the sandbox; its answer is lost and Core is then
      // unreachable for half an hour.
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
    // The half hour before the replay counts.
    expect(
      cloudRunSandboxMs(w.store.supervision, w.clock.now()),
    ).toBeGreaterThanOrEqual(w.clock.now().getTime() - created);
  });

  it('counts no sandbox time while the run waits in line for Core’s sandbox limit', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 1000, sandboxHoursCap: 8 };
    w.core.faults.create.push('limit', 'limit');
    await w.driveAsync(phaseIs(w, 'running'), { maxStepMs: 60_000 });
    expect(w.core.createCalls).toBe(3);
    // Only the sandbox Core made counts, not the wait before it.
    expect(cloudRunSandboxMs(w.store.supervision, w.clock.now())).toBeLessThan(
      CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS,
    );
  });

  it('reads the budget afresh for a usage limit pause and a resume, so a kept read never hides the charge that reached the cap', async () => {
    const w = world();
    w.runs.readsReason = false;
    // The ledger and session now say the cap is reached; a read kept from
    // before the last call says otherwise.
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
    // Only the reads that decide on the latest spend skip the kept one,
    // and each names the run's floor.
    expect(w.budgetReads.some((read) => read?.fresh === true)).toBe(true);
    expect(w.budgetReads.some((read) => read?.fresh === false)).toBe(true);
    expect(w.budgetReads.every((read) => read?.floorCredits === 0)).toBe(true);
    // The resume reads afresh too: its floor is the spend now, not the kept
    // 12, so its next ceiling admits calls again.
    w.budgetReads.length = 0;
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.budgetReads[0]?.fresh).toBe(true);
    expect(w.store.supervision.budgetFloor).toMatchObject({
      spentCredits: 39.5,
    });
    // Each incarnation fixes its session's ceiling when it begins, so its
    // mint retries send one request: the floor plus the cap then.
    expect(w.store.supervision.sessionCeilingCredits).toBe(79.5);
  });

  it('keeps a resume of a budget-paused run until it can read the budget, so the resume moves its floor', async () => {
    const w = world();
    w.runs.readsReason = false;
    w.budget = { spentCredits: 95, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['provider_usage_limit']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    // The person resumes it while the ledger can't be read.
    w.budgetFailures = 3;
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.budgetFailures).toBe(0);
    // The resume waited for a read, so it moved the floor and the run went
    // on, never paused again for the cap it had already reached.
    expect(w.store.supervision.budgetFloor).toMatchObject({ spentCredits: 95 });
    // Its record moves back on with it (CAN-6919).
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
      { status: 'running', reason: null },
    ]);
  });

  it('releases a sandbox that is still starting when the run reaches its hours cap', async () => {
    const w = world();
    // A four-minute cap, and a sandbox that never comes up.
    w.budget = {
      spentCredits: 0,
      spendCapCredits: 1000,
      sandboxHoursCap: 4 / 60,
    };
    w.core.bootAs.push('stuck');
    await w.driveAsync(phaseIs(w, 'paused'), { maxStepMs: 30_000 });
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    // Released at the cap, before the stuck sandbox's five minutes ran out.
    expect(w.core.createCalls).toBe(1);
    expect(w.store.supervision.sandboxMs).toBeLessThan(5 * 60_000);
  });

  it('releases a run at its hours cap while a step waits on its retry backoff', async () => {
    const w = world();
    // A six-minute cap, and a runner start that fails transiently six
    // times: its backoff would retry at about minute seven.
    w.budget = {
      spentCredits: 0,
      spendCapCredits: 1000,
      sandboxHoursCap: 6 / 60,
    };
    w.core.faults.start.push(
      'transient',
      'transient',
      'transient',
      'transient',
      'transient',
      'transient',
    );
    const started = w.clock.now().getTime();
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    // Released when the cap was reached, not when the retry came due.
    expect(w.clock.now().getTime() - started).toBeLessThan(7 * 60_000);
    expect(w.store.supervision.sandboxMs).toBeLessThan(7 * 60_000);
  });

  it('wakes a failed step’s retry at the hours cap when the cap comes first', async () => {
    const w = world();
    // A 36-second cap, and a runner start that fails transiently twice:
    // its second retry would come a minute after the first.
    w.budget = {
      spentCredits: 0,
      spendCapCredits: 1000,
      sandboxHoursCap: 0.01,
    };
    w.core.faults.start.push('transient', 'transient');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.store.supervision.sandboxMs).toBeLessThan(45_000);
  });

  it('keeps a budget release on its poll while it waits for a runner that went away', async () => {
    const w = world();
    w.budget = {
      spentCredits: 0,
      spendCapCredits: 1000,
      sandboxHoursCap: 6 / 60,
    };
    await w.driveAsync(phaseIs(w, 'running'));
    // The runner's connection drops just before the cap.
    const cap = w.clock.now().getTime() + 5 * 60_000;
    await w.driveAsync(() => w.clock.now().getTime() >= cap, {
      maxStepMs: 30_000,
    });
    w.runner.detach('inc-1');
    const reads = w.budgetReads.length;
    await w.driveAsync(phaseIs(w, 'paused'), { maxTicks: 400 });
    // The release waited for the runner on its poll, then took the host as
    // lost: a few reads a poll, never a loop with no wait between.
    const minutes = (w.clock.now().getTime() - cap) / 60_000;
    expect(w.budgetReads.length - reads).toBeLessThan(
      (minutes * 60_000 * 3) / CLOUD_RUN_SUPERVISION_POLL_MS,
    );
  });

  it('checkpoints a run at its cap after a short drain, so a long step does not run on past it', async () => {
    const w = world();
    w.budget = {
      spentCredits: 0,
      spendCapCredits: 1000,
      sandboxHoursCap: 6 / 60,
    };
    await w.driveAsync(phaseIs(w, 'running'));
    // The step is still running when the cap is reached: the budget release
    // lets it finish for at most a minute before the rest pauses, where a
    // deadline rollover gives running steps the whole rollover drain.
    await w.driveAsync(phaseIs(w, 'paused'), { maxStepMs: 30_000 });
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: true }]);
    expect(w.runner.saveDrains).toEqual([CLOUD_RUN_BUDGET_DRAIN_MS]);

    const rolled = world();
    await rolled.driveAsync(phaseIs(rolled, 'running'));
    rolled.core.warnDeadline('inc-1');
    await rolled.driveAsync(() => rolled.runner.saveDrains.length > 0);
    expect(rolled.runner.saveDrains).toEqual([undefined]);
  });

  it('starts no new incarnation for a run that is over its budget when a rollover ends', async () => {
    const w = world();
    w.budget = { spentCredits: 0, spendCapCredits: 100, sandboxHoursCap: 8 };
    await w.driveAsync(phaseIs(w, 'running'));
    // The deadline rolls the run over just as its spend reaches the cap: the
    // release that saves it reads the budget, so it pauses instead of taking
    // a new incarnation.
    w.budget.spentCredits = 100;
    w.core.warnDeadline('inc-1');
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.epoch).toBe(1);
    expect(w.core.createCalls).toBe(1);
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
  });

  it('pauses a small-cap run its session stopped well below the cap for its budget, and its resume admits calls again', async () => {
    const w = world();
    w.runs.readsReason = false;
    // One call reserves a credit: with 0.6 of a 1-credit cap counted, the
    // proxy admits no more, though the ledger shows 0.1 settled.
    w.budget = {
      spentCredits: 0.1,
      spendCapCredits: 1,
      sandboxHoursCap: 8,
      session: { spentCredits: 0.6, exhausted: true },
    };
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['provider_usage_limit']);
    await w.driveAsync(phaseIs(w, 'paused'));
    expect(w.leases.ended.get(1)).toBe('budget');
    expect(w.runs.recorded).toEqual([
      { status: 'paused', reason: 'budget_exhausted' },
    ]);
    // The floor is what the session counted, so the next ceiling, 1.6,
    // leaves room for a call.
    w.budget.session = { spentCredits: 0.6, exhausted: false };
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    w.runs.resumeRequested = false;
    expect(w.store.supervision.budgetFloor).toMatchObject({
      spentCredits: 0.6,
    });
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

    // A budget it can't read never stops it.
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
    // The reads that failed held the start; the one that answered fixed the
    // ceiling every mint retry for the incarnation sends.
    expect(w.budgetFailures).toBe(0);
    expect(w.leases.epoch).toBe(1);
    expect(w.store.supervision.sessionCeilingCredits).toBe(40);
    // While it runs, a read that fails changes nothing.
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

describe('the cloud run supervisor’s claim loop (CP-19)', () => {
  it('steps claimed runs side by side, so a long checkpoint holds no other run’s renewals', async () => {
    const now = new Date('2026-11-12T12:00:00.000Z');
    const running = (
      operationId: string,
      leaseRenewAt: Date,
    ): CloudRunSupervision => ({
      ...newCloudRunSupervision(operationId, now),
      phase: 'running',
      incarnation: 1,
      incarnationId: `${operationId}.1`,
      sandboxId: `sbx-${operationId}`,
      processId: `proc-${operationId}`,
      launched: true,
      leaseRenewAt,
    });
    const rows = new Map<string, CloudRunSupervisionClaim>([
      [
        'a',
        {
          key: 1,
          version: 1,
          token: 'claim-a',
          supervision: running('a', new Date(now.getTime() + 60_000)),
        },
      ],
      [
        'b',
        {
          key: 2,
          version: 1,
          token: 'claim-b',
          supervision: running('b', now),
        },
      ],
    ]);
    let finishSave: (() => void) | null = null;
    const renewed: string[] = [];
    const skipped: Array<readonly number[]> = [];
    const supervisor = createCloudRunSupervisor({
      store: {
        adopt: async () => 0,
        claim: async ({ skip = [] }) => {
          skipped.push(skip);
          return [...rows.values()];
        },
        save: async ({ claim, supervision }) => {
          const saved = {
            key: claim.key,
            supervision,
            version: claim.version + 1,
            token: claim.token,
          };
          rows.set(supervision.operationId, saved);
          return saved;
        },
        extend: async () => true,
        release: async () => undefined,
      },
      runs: {
        read: async () => ({
          status: 'running',
          cancelRequested: false,
          resumeRequested: false,
        }),
        record: async () => ({ ok: true }),
        finish: async () => ({ ok: true }),
      },
      leases: {
        begin: async () => ({ ok: true }),
        renew: async (ref) => {
          renewed.push(ref.operationId);
          return { ok: true, leaseRenewAt: new Date(now.getTime() + 60_000) };
        },
        end: async () => ({ ok: true }),
      },
      core: {
        place: async () => ({ ok: true }),
        createSandbox: async () => ({ ok: true }),
        sandboxState: async () => 'ready',
        deleteSandbox: async () => ({ ok: true }),
        startProcess: async () => ({ ok: true }),
        // Run a's deadline warning starts a rollover checkpoint.
        processState: async (ref) => ({
          state: 'running',
          deadlineWarned: ref.operationId === 'a',
        }),
      },
      runner: {
        attached: () => true,
        execution: async () => ({ status: 'running', statusReasonKinds: [] }),
        launch: async () => ({ ok: true }),
        resumeInPlace: async () => ({ ok: true }),
        save: () =>
          new Promise<CloudRunActionOutcome>((resolve) => {
            finishSave = () => resolve({ ok: true });
          }),
        cancel: async () => ({ ok: true }),
        close: () => undefined,
      },
      now: () => now,
      keepalive: () => () => undefined,
      tickBudgetMs: 10,
    });
    const tick = supervisor.tick('worker-a');
    // While run a's checkpoint drains, run b renews its lease.
    for (let turn = 0; turn < 20 && renewed.length === 0; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(finishSave).not.toBeNull();
    expect(renewed).toEqual(['b']);
    // The tick returns within its budget though run a's checkpoint still
    // drains, and the next tick steps run b again but not run a.
    expect(await tick).toBe(2);
    const b = rows.get('b');
    if (b === undefined) throw new Error('No run b.');
    rows.set('b', {
      ...b,
      supervision: { ...b.supervision, leaseRenewAt: now },
    });
    expect(await supervisor.tick('worker-a')).toBe(1);
    // That claim left run a, still stepping, to the other due runs.
    expect(skipped.at(-1)).toEqual([1]);
    expect(renewed).toEqual(['b', 'b']);
    const finish: () => void = finishSave ?? (() => undefined);
    finish();
    await supervisor.drain();
    // Run a's checkpoint landed for the next incarnation.
    expect(rows.get('a')?.supervision.checkpointed).toBe(true);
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
    // Nothing is saved for a new sandbox, which would start over.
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

  it('runs a folder run to its end like any other', async () => {
    const w = folderWorld();
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('success');
    await w.driveAsync(phaseIs(w, 'ended'));
    expect(w.runs.recorded).toEqual([]);
    expect(w.core.live()).toEqual([]);
  });
});

describe('worktree runs (CAN-6672 part 3)', () => {
  it('pauses and resumes a worktree run like a global one, naming its runner at each teardown', async () => {
    const w = world();
    w.core.location = {
      kind: 'worktree',
      projectId: '00000000-0000-4000-8000-0000000000a1',
      worktreeId: '00000000-0000-4000-8000-0000000000b1',
    };
    await w.driveAsync(phaseIs(w, 'running'));
    w.runner.report('paused', ['input_required']);
    await w.driveAsync(phaseIs(w, 'paused'));
    // Its handoff is kept: the worktree's files stay where they are.
    expect(w.runner.saves).toEqual([{ incarnation: 1, checkpoint: false }]);
    expect(w.core.deletedWith).toEqual([w.core.processIn('sbx-1') ?? null]);
    w.runs.resumeRequested = true;
    await w.driveAsync(phaseIs(w, 'running'));
    expect(w.runner.launches.at(-1)).toEqual({
      incarnation: 2,
      mode: 'resume',
    });
  });
});
