import type {
  CloudAgentTask,
  CloudCoreSessionDetail,
} from '@/lib/cloud/core-wire';
import {
  cloudBackgroundTasks,
  isLiveBackgroundTask,
} from '@/lib/cloud/cloud-background-tasks';
import type { CloudChatInteraction } from '@/lib/cloud/agent-interaction-wire';
import type { ConversationSnapshot } from '@/lib/cloud/conversation-v2-wire';
import { type Activity } from '@canopy/protocol/portable-tasks';
import { computeChatActivity } from '../../tasks-activity';

type ActivityAspects = Partial<
  Pick<Activity, 'agent' | 'background' | 'watchers' | 'scheduled'>
>;
type ActivityState = 'blocked' | 'active' | 'idle';
type BlockedOn = NonNullable<Activity['agent']>['blockedOn'];

function hasActiveTurn(session: CloudCoreSessionDetail): boolean {
  return (
    typeof session.activeTurnId === 'string' && session.activeTurnId.length > 0
  );
}

function sessionActivityState(
  session: CloudCoreSessionDetail | null | undefined,
): ActivityState | undefined {
  if (session === undefined || session === null) return undefined;

  switch (session.status) {
    case 'QUEUED':
    case 'STARTING':
    case 'RUNNING':
    case 'CONTINUE_REQUESTED':
    case 'CANCELLING':
      return 'active';
    case 'OPEN':
      return hasActiveTurn(session) ? 'active' : 'idle';
    case 'WAITING_FOR_USER':
      return hasActiveTurn(session) ? 'blocked' : 'idle';
    case 'COMPLETED':
    case 'FAILED':
    case 'CANCELLED':
    case 'CANCELED':
    case 'TIMED_OUT':
    case 'STALE':
    case 'EXPIRED':
    case 'TERMINATED':
      return 'idle';
    default:
      return undefined;
  }
}

function interactionBlockedOn(
  interactions: readonly CloudChatInteraction[] | undefined,
): BlockedOn | undefined {
  if (interactions === undefined) return undefined;

  if (
    interactions.some(
      (interaction) =>
        interaction.kind === 'approval' &&
        /plan.?review|exitplanmode/iu.test(interaction.toolName),
    )
  ) {
    return 'plan_review';
  }
  if (interactions.some((interaction) => interaction.kind === 'question')) {
    return 'question';
  }
  if (interactions.some((interaction) => interaction.kind === 'approval')) {
    return 'approval';
  }
  return undefined;
}

function queuedTurnCount(
  snapshot: ConversationSnapshot | null | undefined,
): number {
  return (
    snapshot?.turns.reduce(
      (count, turn) => count + (turn.status === 'QUEUED' ? 1 : 0),
      0,
    ) ?? 0
  );
}

function snapshotActivityState(
  snapshot: ConversationSnapshot | null | undefined,
): ActivityState | undefined {
  if (snapshot === undefined || snapshot === null) return undefined;
  if (
    snapshot.turns.some(
      (turn) => turn.status === 'QUEUED' || turn.status === 'RUNNING',
    )
  ) {
    return 'active';
  }
  return undefined;
}

function countLiveBackgroundTasks(tasks: readonly CloudAgentTask[]): {
  agents: number;
  tasks: number;
} {
  let agents = 0;
  let backgroundTasks = 0;

  for (const task of cloudBackgroundTasks(tasks)) {
    if (!isLiveBackgroundTask(task)) continue;
    if (task.kind === 'agent') {
      agents += 1;
    } else {
      backgroundTasks += 1;
    }
  }

  return { agents, tasks: backgroundTasks };
}

/** Project only activity aspects whose source was actually read. */
export function projectCloudChatActivity(input: {
  coreSession?: CloudCoreSessionDetail | null;
  conversationSnapshot?: ConversationSnapshot | null;
  interactions?: readonly CloudChatInteraction[];
  backgroundTasks?: readonly CloudAgentTask[];
  watcherCount?: number;
}): Activity {
  const aspects: ActivityAspects = {};
  const queued = queuedTurnCount(input.conversationSnapshot);
  const interactionBlock = interactionBlockedOn(input.interactions);
  const fromSession = sessionActivityState(input.coreSession);
  const fromSnapshot = snapshotActivityState(input.conversationSnapshot);
  const state =
    interactionBlock !== undefined || fromSession === 'blocked'
      ? 'blocked'
      : fromSession === 'active' || fromSnapshot === 'active'
        ? 'active'
        : fromSession;

  if (state !== undefined) {
    aspects.agent = {
      state,
      queued,
      ...(interactionBlock === undefined
        ? {}
        : { blockedOn: interactionBlock }),
    };
  }

  if (input.backgroundTasks !== undefined) {
    const counts = countLiveBackgroundTasks(input.backgroundTasks);
    const hasWork = counts.agents + counts.tasks > 0;
    aspects.background = {
      state: hasWork ? 'active' : 'idle',
      agents: counts.agents,
      tasks: counts.tasks,
    };
  }

  if (input.watcherCount !== undefined && Number.isFinite(input.watcherCount)) {
    const count = Math.max(0, Math.floor(input.watcherCount));
    aspects.watchers = { state: count > 0 ? 'active' : 'idle', count };
  }

  // Scheduled work is not exposed for this chat source; its absence is known.
  aspects.scheduled = { state: 'idle', count: 0 };

  return computeChatActivity(aspects);
}
