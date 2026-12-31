import {
  AgentPortError,
  lookAtLaterCloudRuns,
  lookAtWatchedCloudRun,
  readCloudRun,
  type CloudRunAccess,
  type CloudRunTerminalStatus,
  type CloudRunWatchFilter,
  type CloudRunWatchLook,
} from '@canopy/agent-actions';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { PipelineContextResource } from '@canopy/desktop-shared/node/background-execution-context';
import { logMainProcessError } from '../lib/main-process-logging';

export const CLOUD_RUN_WATCHER_POLL_MS = 30_000;

export interface AppAdvisorCloudRunEvent {
  readonly type: 'cloud_run.paused' | 'cloud_run.completed';
  readonly runOn: 'cloud';
  readonly executionId: string;
  readonly pipelineId: string;
  readonly pipelineName: string;
  readonly status: 'paused' | CloudRunTerminalStatus | 'unavailable';
  readonly pendingPauseCount?: number;
  readonly owner?: string;
  readonly pauseKey?: string;
  readonly error?: string;
  readonly completedAt?: string;
  readonly timestamp: string;
}

export function isCloudRunEvent(
  event: object,
): event is AppAdvisorCloudRunEvent {
  return 'runOn' in event && event.runOn === 'cloud';
}

export function notifiedCloudRunEvent(
  event: AppAdvisorCloudRunEvent,
): Omit<AppAdvisorCloudRunEvent, 'pauseKey'> {
  const { pendingPauseCount, error, completedAt } = event;
  return {
    type: event.type,
    runOn: event.runOn,
    executionId: event.executionId,
    pipelineId: event.pipelineId,
    pipelineName: event.pipelineName,
    status: event.status,
    ...(pendingPauseCount === undefined ? {} : { pendingPauseCount }),
    ...(error === undefined ? {} : { error }),
    ...(completedAt === undefined ? {} : { completedAt }),
    timestamp: event.timestamp,
  };
}

export interface CloudRunWatchSubscription {
  readonly watcherId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly executionId?: string;
  readonly pipelineId?: string;
  readonly terminalStatuses: readonly CloudRunTerminalStatus[];
  readonly armedAt: string;
  readonly reportedPauses: Readonly<Record<string, string>>;
  readonly held?: boolean;
}

export interface CloudRunWatcherObserverDeps {
  readonly available: () => Promise<boolean>;
  readonly access: (chat: {
    projectId: string;
    worktreeId: string;
  }) => Promise<CloudRunAccess>;
}

export interface CloudRunWatcherObserverCallbacks {
  listSubscriptions(): Promise<CloudRunWatchSubscription[]>;
  applyEvent(watcherId: string, event: AppAdvisorCloudRunEvent): Promise<void>;
}

export async function cloudRunWatcherRefusal(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly executionId?: string;
    readonly pipelineId?: string;
  },
  deps: CloudRunWatcherObserverDeps,
): Promise<string | null> {
  try {
    if (!(await deps.available()))
      return "Cloud runs aren't available right now: log in, or try again later.";
    const access = await deps.access(target);
    if (target.executionId === undefined) return null;
    const view = await readCloudRun(access, target.executionId);
    const { execution } = view;
    if (target.pipelineId && execution.pipelineId !== target.pipelineId)
      return 'Watcher target execution does not belong to the supplied project scope or pipeline.';
    if (
      execution.status === 'success' ||
      execution.status === 'failure' ||
      execution.status === 'cancelled'
    )
      return `Watcher target cloud run is already ${execution.status}. Completion watchers only fire for future transitions; choose a live run or omit executionId to watch later cloud runs.`;
    return null;
  } catch (error) {
    if (error instanceof AgentPortError) return error.message;
    throw error;
  }
}

export async function cloudRunTargetDisplay(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly executionId?: string;
  },
  deps: CloudRunWatcherObserverDeps,
): Promise<{
  pipelineName?: string;
  executionStatus?: string;
  executionStartedAt?: string;
}> {
  if (target.executionId === undefined) return {};
  try {
    const { execution } = await readCloudRun(
      await deps.access(target),
      target.executionId,
    );
    return {
      pipelineName: execution.name,
      executionStatus: execution.status,
      executionStartedAt: execution.startedAt,
    };
  } catch {
    return {};
  }
}

function lookEvent(
  look: Extract<CloudRunWatchLook, { kind: 'paused' | 'ended' }>,
  now: Date,
): AppAdvisorCloudRunEvent {
  const { execution } = look.view;
  const base = {
    runOn: 'cloud',
    executionId: execution.executionId,
    pipelineId: execution.pipelineId,
    pipelineName: execution.name,
    owner: execution.owner ?? 'personal',
    timestamp: now.toISOString(),
  } as const;
  if (look.kind === 'paused')
    return {
      ...base,
      type: 'cloud_run.paused',
      status: 'paused',
      pendingPauseCount: execution.pendingPauseCount,
      pauseKey: look.pauseKey,
    };
  return {
    ...base,
    type: 'cloud_run.completed',
    status: look.status,
    ...(execution.error === null ? {} : { error: execution.error }),
    ...(execution.completedAt === null
      ? {}
      : { completedAt: execution.completedAt }),
  };
}

function watchFilter(
  subscription: CloudRunWatchSubscription,
): CloudRunWatchFilter {
  return {
    terminalStatuses: subscription.terminalStatuses,
    reported: (executionId, pauseKey) =>
      subscription.reportedPauses[executionId] === pauseKey,
    armedAt: subscription.armedAt,
  };
}

function startedFromTask(
  access: CloudRunAccess,
  task: { readonly projectId: string; readonly worktreeId: string },
): CloudRunAccess {
  return {
    ...access,
    reaches: (view) => {
      const initiator = view.detail?.initiation.initiator;
      return (
        access.reaches(view) &&
        initiator?.kind === 'agent' &&
        initiator.chat.projectId === task.projectId &&
        initiator.chat.worktreeId === task.worktreeId
      );
    },
  };
}

type SubscriptionLook =
  | { readonly kind: 'fire'; readonly event: AppAdvisorCloudRunEvent }
  | { readonly kind: 'wait' }
  | { readonly kind: 'settled' };

export class CloudRunWatcherObserver {
  private callbacks: CloudRunWatcherObserverCallbacks | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private polling = false;
  private readonly settled = new Set<string>();
  private readonly tracked = new Map<string, readonly string[]>();

  constructor(private readonly deps: CloudRunWatcherObserverDeps) {}

  configure(callbacks: CloudRunWatcherObserverCallbacks): void {
    this.callbacks = callbacks;
    this.running = true;
    void this.rescan();
  }

  stop(): void {
    this.running = false;
    this.callbacks = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async rescan(): Promise<void> {
    if (!this.running || this.polling || !this.callbacks) return;
    let watching = true;
    try {
      watching = (await this.liveSubscriptions(this.callbacks)).length > 0;
    } catch (error) {
      logMainProcessError('Failed to list cloud run watchers:', error);
    }
    if (!watching) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      return;
    }
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, CLOUD_RUN_WATCHER_POLL_MS);
    this.timer.unref?.();
  }

  async poll(now: Date = new Date()): Promise<void> {
    const callbacks = this.callbacks;
    if (!this.running || this.polling || !callbacks) return;
    this.polling = true;
    try {
      const live = await this.liveSubscriptions(callbacks);
      if (live.length > 0 && (await this.deps.available())) {
        for (const subscription of live) {
          if (!this.running) return;
          if (subscription.held === true) continue;
          const look = await this.look(subscription, now).catch(
            (error: unknown): SubscriptionLook => {
              logMainProcessError(
                `Failed to read the cloud runs of watcher ${subscription.watcherId}:`,
                error,
              );
              return { kind: 'wait' };
            },
          );
          if (look.kind === 'settled') this.settled.add(subscription.watcherId);
          if (look.kind !== 'fire') continue;
          await callbacks
            .applyEvent(subscription.watcherId, look.event)
            .catch((error: unknown) => {
              logMainProcessError(
                `Failed to fire cloud run watcher ${subscription.watcherId}:`,
                error,
              );
            });
        }
      }
    } catch (error) {
      logMainProcessError('Failed to look at cloud run watchers:', error);
    } finally {
      this.polling = false;
    }
    await this.rescan();
  }

  private async liveSubscriptions(
    callbacks: CloudRunWatcherObserverCallbacks,
  ): Promise<CloudRunWatchSubscription[]> {
    const live = (await callbacks.listSubscriptions()).filter(
      (subscription) => !this.settled.has(subscription.watcherId),
    );
    const ids = new Set(live.map((subscription) => subscription.watcherId));
    for (const watcherId of Array.from(this.tracked.keys()))
      if (!ids.has(watcherId)) this.tracked.delete(watcherId);
    return live;
  }

  private async look(
    subscription: CloudRunWatchSubscription,
    now: Date,
  ): Promise<SubscriptionLook> {
    const access = await this.deps.access(subscription);
    const filter = watchFilter(subscription);
    if (subscription.executionId === undefined) {
      const later = await lookAtLaterCloudRuns(
        startedFromTask(access, subscription),
        {
          since: subscription.armedAt,
          ...(subscription.pipelineId === undefined
            ? {}
            : { pipelineId: subscription.pipelineId }),
          tracked: this.tracked.get(subscription.watcherId) ?? [],
        },
        filter,
      );
      this.tracked.set(subscription.watcherId, later.tracked);
      const { look } = later;
      return look.kind === 'paused' || look.kind === 'ended'
        ? { kind: 'fire', event: lookEvent(look, now) }
        : { kind: 'wait' };
    }
    const { executionId } = subscription;
    let look: CloudRunWatchLook;
    try {
      look = lookAtWatchedCloudRun(
        await readCloudRun(access, executionId),
        filter,
      );
    } catch (error) {
      if (!(error instanceof AgentPortError) || error.code !== 'not_found')
        throw error;
      return {
        kind: 'fire',
        event: {
          type: 'cloud_run.completed',
          runOn: 'cloud',
          executionId,
          pipelineId: subscription.pipelineId ?? executionId,
          pipelineName: 'Workflow',
          status: 'unavailable',
          timestamp: now.toISOString(),
        },
      };
    }
    if (look.kind === 'unwatched') return { kind: 'settled' };
    if (look.kind === 'live') return { kind: 'wait' };
    return { kind: 'fire', event: lookEvent(look, now) };
  }
}

export function cloudRunWatcherDeps(): CloudRunWatcherObserverDeps {
  return {
    available: async () =>
      (
        await import('../agent-actions/desktop-cloud-runs')
      ).cloudRunsAvailable(),
    access: async (chat) =>
      (
        await import('../agent-actions/desktop-cloud-runs')
      ).desktopCloudRunAccess(chat),
  };
}

export async function cloudRunWatcherResource(target: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<PipelineContextResource> {
  const { agentPipelineOwnerContext } =
    await import('../pipelines/pipeline-owner-policy');
  const result = await agentPipelineOwnerContext(target);
  return 'owner' in result
    ? cloudRunOwnerResource(result.owner)
    : { owner: undefined };
}

export function cloudRunOwnerResource(owner: string): PipelineContextResource {
  const context = parseWorkspaceContext(owner);
  if (context === null) return { owner: undefined };
  return context.kind === 'personal'
    ? { owner: { shareScope: 'private' } }
    : {
        owner: {
          type: 'organization',
          id: context.organizationId,
          name: null,
        },
      };
}

let observer: CloudRunWatcherObserver | null = null;

export function getCloudRunWatcherObserver(): CloudRunWatcherObserver {
  observer ??= new CloudRunWatcherObserver(cloudRunWatcherDeps());
  return observer;
}
