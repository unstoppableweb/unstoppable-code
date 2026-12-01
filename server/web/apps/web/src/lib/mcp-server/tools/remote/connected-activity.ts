import type { Activity, TaskSummary } from '@canopy/protocol/portable-tasks';
import { REMOTE_CONTROL_CAPABILITY_CHAT_WATCHERS } from '@canopy/protocol/remote-control/shell';
import type {
  AgentTask,
  AgentTaskEntity,
} from '@/lib/mcp-server/remotes/reads';
import type { ResolvedRemote } from '../../remotes/types';
import { computeChatActivity } from '../../tasks-activity';

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** Only positive facts or explicitly published aspect state participate. */
export function connectedChatActivity(
  chat: AgentTask,
  remote: ResolvedRemote,
): Activity {
  const facts = chat.statusInputs;
  const aspects: Partial<
    Pick<Activity, 'agent' | 'background' | 'watchers' | 'scheduled'>
  > = {};
  const queue = Array.isArray(facts.queuedMessages) ? facts.queuedMessages : [];
  const blockedOn =
    chat.pendingQuestion !== null
      ? 'question'
      : facts.awaitingApproval === true
        ? 'approval'
        : record(facts.planReview)
          ? 'plan_review'
          : undefined;
  if (
    blockedOn !== undefined ||
    typeof facts.turnActive === 'boolean' ||
    typeof facts.turnPhase === 'string' ||
    queue.length > 0
  ) {
    aspects.agent = {
      state:
        blockedOn !== undefined
          ? 'blocked'
          : facts.turnActive === true ||
              facts.turnPhase === 'foreground' ||
              queue.length > 0
            ? 'active'
            : 'idle',
      queued: queue.length,
      ...(blockedOn === undefined ? {} : { blockedOn }),
    };
  }
  const agents = count(facts.backgroundDelegations);
  const total = count(facts.backgroundTasks);
  if (agents !== undefined || total !== undefined) {
    const agentCount = agents ?? 0;
    const taskCount = Math.max(0, (total ?? agentCount) - agentCount);
    aspects.background = {
      state: agentCount + taskCount > 0 ? 'active' : 'idle',
      agents: agentCount,
      tasks: taskCount,
    };
  }
  const watchers = Array.isArray(facts.watchers) ? facts.watchers : undefined;
  if (
    watchers !== undefined ||
    remote.capabilities.includes(REMOTE_CONTROL_CAPABILITY_CHAT_WATCHERS)
  ) {
    const watcherCount = (watchers ?? []).filter(
      (watcher) => record(watcher) && watcher.status === 'active',
    ).length;
    aspects.watchers = {
      state: watcherCount > 0 ? 'active' : 'idle',
      count: watcherCount,
    };
  }
  const scheduled = facts.scheduledMessages;
  const scheduledCount = record(scheduled) ? count(scheduled.count) : undefined;
  if (scheduledCount !== undefined) {
    const nextAt =
      record(scheduled) &&
      typeof scheduled.nextAt === 'string' &&
      Number.isFinite(Date.parse(scheduled.nextAt))
        ? new Date(scheduled.nextAt).toISOString()
        : undefined;
    aspects.scheduled = {
      state: scheduledCount > 0 ? 'active' : 'idle',
      count: scheduledCount,
      ...(scheduledCount > 0 && nextAt !== undefined ? { nextAt } : {}),
    };
  }
  return computeChatActivity(aspects);
}

export function connectedTaskSetup(
  task: AgentTaskEntity,
): TaskSummary['setup'] {
  if (task.kind === 'work_entry') return null;
  const phase = task.sourcePayload.setupPhase;
  if (phase === 'failed') return 'failed';
  return phase === 'git-pending' || phase === 'running-setup'
    ? 'pending'
    : 'ready';
}

export function connectedTaskWorkflows(
  task: AgentTaskEntity,
): { count: number; paused: number } | undefined {
  const facts = task.sourcePayload;
  if (!('pipelineStatus' in facts) && !('hookStatus' in facts))
    return undefined;
  const paused = facts.pipelineStatus === 'paused' ? 1 : 0;
  return {
    count:
      (facts.pipelineStatus === 'running' || paused > 0 ? 1 : 0) +
      (facts.hookStatus === 'running' ? 1 : 0),
    paused,
  };
}
