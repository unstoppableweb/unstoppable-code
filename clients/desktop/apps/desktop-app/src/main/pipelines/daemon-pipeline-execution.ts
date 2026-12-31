import type { CanopyClientStreamFrame } from '@canopy/core-client';
import type {
  WorkerPipelineExecution,
  WorkerPipelineExecutionEventsItem,
} from '@canopy/protocol/canopy-core';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type { BrowserWindow } from 'electron';
import {
  DaemonCommitHookFollower,
  hasDaemonCommitHooksPending,
  type DaemonCommitHookScope,
} from './daemon-pipeline-commit-hooks';
import type {
  ExecutionHandle,
  ExecutionLifecycleHooks,
  ExecutionOptions,
  PipelineHostActions,
  PipelineStepNotification,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type { PortableHostRunContext } from '@canopy/desktop-shared/node/pipelines/host-request-apply';
import type {
  ExecutionEvent,
  ExecutionState,
  StepOutputEvent,
} from '@canopy/execution-engine/types/pipeline';

export const DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE =
  'This workflow run is running in the background service. Wait for it to pause or finish, or cancel it.';

export const DAEMON_NO_APP_RUN_LOST_MESSAGE =
  "Couldn't continue this workflow run. Only the background service can continue it, and it no longer has what it needs. Start the workflow again.";

export const DAEMON_NO_APP_RUN_APP_ONLY_MESSAGE =
  "Couldn't continue this workflow run this way because the background service started it. Resume it from the run's page on the computer it runs on.";

export interface DaemonPipelineEventsSubscription {
  close(): void;
}

export type DaemonPipelineEventsFrame = CanopyClientStreamFrame<
  WorkerPipelineExecutionEventsItem,
  object
>;

export interface DaemonPipelineExecutionHandleOptions {
  executionId: string;
  initialState: ExecutionState;
  executionsDir: string;
  openEvents?: (
    onFrame: (frame: DaemonPipelineEventsFrame) => void,
  ) => Promise<DaemonPipelineEventsSubscription>;
  cancel(): Promise<WorkerPipelineExecution>;
  deliverEvent(event: ExecutionEvent): void;
  deliverOutput(event: StepOutputEvent): void;
  deliverNotification?(notification: PipelineStepNotification): void;
  sweep(executionId: string): Promise<void>;
  lifecycle?: ExecutionLifecycleHooks;
  reopenDelayMs?: number;
  hostSteps?: {
    readonly context: Omit<PortableHostRunContext, 'executionsDir'>;
    readonly actions: PipelineHostActions;
  };
  ownerBound?: boolean;
  detachOwner?: (finalState: ExecutionState | null) => Promise<void>;
  commitHooks?: {
    readonly scope: DaemonCommitHookScope;
    readonly getWindow?: () => BrowserWindow | null;
  };
}

type Observers = {
  onEvent?: ExecutionOptions['onEvent'];
  onStepOutput?: ExecutionOptions['onStepOutput'];
};

function eventType(value: string): ExecutionEvent['type'] {
  switch (value) {
    case 'execution.started':
    case 'execution.paused':
    case 'execution.updated':
    case 'execution.completed':
    case 'execution.cancelled':
    case 'execution.failed':
      return value;
    default:
      return 'execution.updated';
  }
}

const TERMINAL: ReadonlySet<ExecutionState['status']> = new Set<
  ExecutionState['status']
>(['success', 'failure', 'cancelled']);

function isSettled(state: ExecutionState): boolean {
  return state.status === 'paused' || TERMINAL.has(state.status);
}

function settledEvent(state: ExecutionState): ExecutionEvent['type'] {
  switch (state.status) {
    case 'paused':
      return 'execution.paused';
    case 'success':
      return 'execution.completed';
    case 'cancelled':
      return 'execution.cancelled';
    default:
      return 'execution.failed';
  }
}

function terminalStatus(
  value: unknown,
): 'success' | 'failure' | 'cancelled' | null {
  switch (value) {
    case 'success':
    case 'failure':
    case 'cancelled':
      return value;
    default:
      return null;
  }
}

type RunOwner = Pick<
  ExecutionState,
  'owner_pid' | 'owner_start_identity' | 'owner_lease_epoch'
>;

function ownerOf(state: ExecutionState): RunOwner {
  return {
    owner_pid: state.owner_pid,
    owner_start_identity: state.owner_start_identity,
    owner_lease_epoch: state.owner_lease_epoch,
  };
}

function hasSameOwner(stored: ExecutionState, owner: RunOwner): boolean {
  return (
    stored.owner_pid === owner.owner_pid &&
    stored.owner_start_identity === owner.owner_start_identity &&
    stored.owner_lease_epoch === owner.owner_lease_epoch
  );
}

function unsavedEnd(
  stored: ExecutionState,
  owner: RunOwner,
  reported: WorkerPipelineExecution,
): ExecutionState | null {
  if (isSettled(stored) || !hasSameOwner(stored, owner)) return null;
  const status = terminalStatus(reported.status);
  if (status === null) return null;
  return {
    ...stored,
    status,
    completed_at: reported.completedAt ?? new Date().toISOString(),
    ...(typeof reported.error === 'string' && { error: reported.error }),
    persist_failure_code: stored.persist_failure_code ?? 'unknown',
  };
}

const UNSETTLED_PROJECTION: ReadonlySet<string> = new Set([
  'pending',
  'running',
]);

const DRAIN_MS = 10_000;

const REOPEN_DELAY_MS = 1_000;
const MAX_REOPEN_DELAY_MS = 30_000;
const REOPEN_ATTEMPTS = 3;

const registry = new Map<string, DaemonPipelineExecutionHandle>();
const registryListeners = new Set<() => void>();

function notifyRegistryChange(): void {
  for (const listener of Array.from(registryListeners)) listener();
}

export class DaemonPipelineExecutionHandle implements ExecutionHandle {
  readonly id: string;

  private state: ExecutionState;

  private readonly observers = new Set<Observers>();

  private subscription: DaemonPipelineEventsSubscription | null = null;

  private draining = false;

  private drainTimer: ReturnType<typeof setTimeout> | undefined;

  private drainReopened = false;

  private settled = false;

  private following = false;

  private reopened = 0;

  private storeOnly: boolean;

  private storeRead = false;

  private readonly owner: RunOwner;

  private queue: Promise<void> = Promise.resolve();

  private readonly completion: Promise<ExecutionState>;

  private readonly commitHooks: DaemonCommitHookFollower | undefined;

  private readonly childCommitHooks = new Map<
    string,
    DaemonCommitHookFollower
  >();

  private resolveCompletion: (state: ExecutionState) => void = () => undefined;

  constructor(private readonly options: DaemonPipelineExecutionHandleOptions) {
    this.id = options.executionId;
    this.state = options.initialState;
    this.owner = ownerOf(options.initialState);
    this.storeOnly = options.openEvents === undefined;
    this.commitHooks =
      options.commitHooks &&
      new DaemonCommitHookFollower({
        executionId: options.executionId,
        executionsDir: options.executionsDir,
        scope: options.commitHooks.scope,
        ...(options.commitHooks.getWindow && {
          getWindow: options.commitHooks.getWindow,
        }),
      });
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve;
    });
  }

  follow(
    options: { readonly resumed?: boolean; readonly drain?: boolean } = {},
  ): void {
    if (this.settled || this.following) return;
    this.following = true;
    this.runCommitHooks();
    if (!options.resumed) {
      this.options.lifecycle?.onExecutionStart?.(this.state);
      this.deliver('execution.started');
    }
    if (!isSettled(this.state)) {
      this.open();
      return;
    }
    this.deliver(settledEvent(this.state));
    if (options.resumed && !options.drain) this.settle();
    else this.settleAndCollect();
  }

  getState(): ExecutionState {
    return this.state;
  }

  get hostSteps(): DaemonPipelineExecutionHandleOptions['hostSteps'] {
    return this.options.hostSteps;
  }

  get ownerBound(): boolean {
    return this.options.ownerBound === true;
  }

  get executionsDir(): string {
    return this.options.executionsDir;
  }

  async cancel(): Promise<ExecutionState> {
    await this.options.cancel();
    return this.reload();
  }

  addObservers(observers: Observers): () => void {
    this.observers.add(observers);
    return (): void => {
      this.observers.delete(observers);
    };
  }

  waitForCompletion(): Promise<ExecutionState> {
    return this.completion;
  }

  isFollowing(): boolean {
    return !this.settled;
  }

  private open(): void {
    const { openEvents } = this.options;
    if (this.storeOnly || !openEvents) {
      this.enqueue(() => this.onDropped());
      return;
    }
    openEvents((frame) => this.enqueue(() => this.onFrame(frame))).then(
      (subscription) => {
        if (this.settled && !this.draining) subscription.close();
        else this.subscription = subscription;
      },
      () => this.enqueue(() => this.onDropped(true)),
    );
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch(() => undefined);
  }

  private async reload(): Promise<ExecutionState> {
    const stored = await loadExecutionState(
      this.id,
      this.options.executionsDir,
    ).catch(() => null);
    if (stored) this.state = stored;
    this.storeRead = stored !== null;
    this.runCommitHooks();
    return this.state;
  }

  private runCommitHooks(): void {
    void this.commitHooks?.scan(this.state);
  }

  private async runChildCommitHooks(child: ExecutionState): Promise<void> {
    const { commitHooks, executionsDir } = this.options;
    if (
      !commitHooks ||
      child.project_id !== commitHooks.scope.projectId ||
      child.worktree_id !== commitHooks.scope.worktreeId ||
      !(await hasDaemonCommitHooksPending(executionsDir, child.id))
    )
      return;
    const follower =
      this.childCommitHooks.get(child.id) ??
      new DaemonCommitHookFollower({
        ...commitHooks,
        executionId: child.id,
        executionsDir,
      });
    this.childCommitHooks.set(child.id, follower);
    void follower.scan(child);
  }

  private deliver(type: ExecutionEvent['type'], state = this.state): void {
    const event: ExecutionEvent = {
      executionId: state.id,
      type,
      state,
      timestamp: new Date().toISOString(),
    };
    this.options.deliverEvent(event);
    for (const observer of Array.from(this.observers))
      observer.onEvent?.(event);
  }

  private async onFrame(frame: DaemonPipelineEventsFrame): Promise<void> {
    if (frame.kind === 'item' && frame.item.kind === 'child') {
      const { item } = frame;
      const child = await loadExecutionState(
        item.execution.executionId,
        this.options.executionsDir,
      ).catch(() => null);
      if (
        child &&
        child.id === item.execution.executionId &&
        child.parent_execution_id === item.execution.parentExecutionId &&
        child.execution_context === this.state.execution_context
      ) {
        await this.runChildCommitHooks(child);
        this.deliver(eventType(item.event), child);
      }
      return;
    }
    if (this.settled) {
      if (frame.kind === 'item' && frame.item.kind === 'notification')
        this.notify(frame.item);
      else if (frame.kind === 'end' && frame.outcome !== 'completed')
        await this.onDropped();
      else if (
        frame.kind === 'end' ||
        (frame.item.kind === 'execution' &&
          !UNSETTLED_PROJECTION.has(frame.item.execution.status))
      )
        this.closeStream();
      return;
    }
    if (frame.kind === 'end') {
      if (frame.error?.code === 'worker.pipeline.hostLost') {
        await this.options.sweep(this.id).catch(() => undefined);
        await this.reload();
        this.deliver(
          isSettled(this.state)
            ? settledEvent(this.state)
            : 'execution.updated',
        );
        this.settle();
        return;
      }
      if (frame.outcome === 'completed' && frame.error === null)
        this.storeOnly = true;
      await this.onDropped();
      return;
    }
    const { item } = frame;
    if (item.kind === 'execution') {
      await this.reload();
      const ended = this.storeRead
        ? unsavedEnd(this.state, this.owner, item.execution)
        : null;
      if (ended) this.state = ended;
      if (isSettled(this.state)) {
        this.deliver(settledEvent(this.state));
        this.settle({
          drain: UNSETTLED_PROJECTION.has(item.execution.status),
        });
        return;
      }
      if (item.event !== 'execution.started')
        this.deliver(
          terminalStatus(item.execution.status) === null
            ? eventType(item.event)
            : 'execution.updated',
        );
      return;
    }
    if (item.kind === 'notification') {
      this.notify(item);
      return;
    }
    if (item.kind === 'output') {
      const job = this.state.jobs[item.jobId];
      const snapshotJob = this.state.pipeline_snapshot.jobs[item.jobId];
      const snapshotStep = snapshotJob?.steps.find(
        (step) => step.id === item.stepId,
      );
      const recovery = job?.steps[item.stepId]?.recovery_count ?? 0;
      const event: StepOutputEvent = {
        executionId: this.id,
        jobId: item.jobId,
        jobName: snapshotJob?.name ?? item.jobId,
        stepId: item.stepId,
        stepName: snapshotStep?.name ?? item.stepId,
        attempt: item.attempt ?? job?.retry_count ?? 0,
        iteration: item.iteration ?? job?.iteration_count ?? 1,
        ...(recovery > 0 ? { recovery } : {}),
        stream: item.stream,
        data: item.text,
      };
      this.options.deliverOutput(event);
      for (const observer of Array.from(this.observers))
        observer.onStepOutput?.(event);
    }
  }

  private notify(item: { title: string; body: string }): void {
    this.options.deliverNotification?.({ title: item.title, body: item.body });
  }

  private closeStream(): void {
    this.draining = false;
    if (this.drainTimer !== undefined) clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.subscription?.close();
    this.subscription = null;
  }

  private async onDropped(refused = false): Promise<void> {
    if (this.settled) {
      const reopen = this.draining && !this.drainReopened;
      this.subscription = null;
      if (!reopen) {
        this.closeStream();
        return;
      }
      this.drainReopened = true;
      if (refused) this.scheduleReopen();
      else this.open();
      return;
    }
    this.subscription = null;
    await this.reload();
    if (isSettled(this.state)) {
      this.deliver(settledEvent(this.state));
      this.settleAndCollect(refused);
      return;
    }
    if (this.reopened >= REOPEN_ATTEMPTS) {
      await this.options.sweep(this.id).catch(() => undefined);
      await this.reload();
      if (isSettled(this.state)) {
        this.deliver(settledEvent(this.state));
        this.settle();
        return;
      }
    }
    this.scheduleReopen();
  }

  private scheduleReopen(): void {
    const delay = Math.min(
      (this.options.reopenDelayMs ?? REOPEN_DELAY_MS) * 2 ** this.reopened,
      MAX_REOPEN_DELAY_MS,
    );
    this.reopened += 1;
    setTimeout(() => {
      if (!this.settled || this.draining) this.open();
    }, delay).unref?.();
  }

  private settleAndCollect(refused = false): void {
    const drain = !this.storeOnly && this.options.openEvents !== undefined;
    this.settle({ drain });
    if (!drain) return;
    this.reopened = 0;
    if (refused) this.scheduleReopen();
    else this.open();
  }

  private settle(options: { readonly drain?: boolean } = {}): void {
    if (this.settled) return;
    this.settled = true;
    if (options.drain) {
      this.draining = true;
      this.drainTimer = setTimeout(() => this.closeStream(), DRAIN_MS);
      this.drainTimer.unref?.();
    } else this.closeStream();
    if (registry.get(this.id) === this) {
      registry.delete(this.id);
      notifyRegistryChange();
    }
    if (this.following)
      this.options.lifecycle?.onExecutionSettled?.(this.state);
    void this.options.detachOwner?.(this.state).catch(() => undefined);
    void import('./daemon-pipeline-owner')
      .then((owner) => owner.abortDaemonPipelineHostCalls(this.id))
      .catch(() => undefined);
    this.resolveCompletion(this.state);
  }
}

export function isDaemonPipelineExecutionHandle(
  handle: ExecutionHandle,
): handle is DaemonPipelineExecutionHandle {
  return handle instanceof DaemonPipelineExecutionHandle;
}

export function registerDaemonPipelineExecution(
  handle: DaemonPipelineExecutionHandle,
): void {
  if (!handle.isFollowing()) return;
  registry.set(handle.id, handle);
  notifyRegistryChange();
}

export function getFollowedDaemonPipelineExecutionHandles(): DaemonPipelineExecutionHandle[] {
  return Array.from(registry.values());
}

export function onDaemonPipelineMirrorsChange(
  listener: () => void,
): () => void {
  registryListeners.add(listener);
  return (): void => {
    registryListeners.delete(listener);
  };
}

export function hasOwnerBoundDaemonPipelineRuns(): boolean {
  for (const handle of registry.values()) if (handle.ownerBound) return true;
  return false;
}

export function getDaemonPipelineExecutionHandle(
  executionId: string,
): DaemonPipelineExecutionHandle | undefined {
  return registry.get(executionId);
}
