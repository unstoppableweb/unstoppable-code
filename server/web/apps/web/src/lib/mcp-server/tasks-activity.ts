import type { RemoteControlQueuedMessage } from '@canopy/protocol/remote-control/shell';
import type { Activity, QueueItem } from '@canopy/protocol/portable-tasks';

type ActivityAspects = Partial<
  Pick<Activity, 'agent' | 'background' | 'watchers' | 'scheduled'>
>;
type ActivityState = 'blocked' | 'active' | 'idle';
type TaskWorkflows = { count: number; paused: number };
type TaskSetup = 'pending' | 'ready' | 'failed' | null;
type QueueOriginInput = Pick<
  RemoteControlQueuedMessage,
  'agentSent' | 'watcherFired' | 'promptSource'
>;

function combinedState(states: readonly ActivityState[]): ActivityState {
  if (states.includes('blocked')) return 'blocked';
  if (states.includes('active')) return 'active';
  return 'idle';
}

/** Combine the reported chat aspects without turning omitted facts into idle. */
export function computeChatActivity(aspects: ActivityAspects = {}): Activity {
  const states: ActivityState[] = [];
  if (aspects.agent !== undefined) states.push(aspects.agent.state);
  if (aspects.background !== undefined) states.push(aspects.background.state);
  if (aspects.watchers !== undefined) states.push(aspects.watchers.state);
  if (aspects.scheduled !== undefined) states.push(aspects.scheduled.state);

  return {
    status: combinedState(states),
    ...(aspects.agent === undefined ? {} : { agent: aspects.agent }),
    ...(aspects.background === undefined
      ? {}
      : { background: aspects.background }),
    ...(aspects.watchers === undefined ? {} : { watchers: aspects.watchers }),
    ...(aspects.scheduled === undefined
      ? {}
      : { scheduled: aspects.scheduled }),
  };
}

function earliestDate(values: readonly string[]): string | undefined {
  let earliest: string | undefined;
  let earliestTime: number | undefined;

  for (const value of values) {
    const time = Date.parse(value);
    if (!Number.isFinite(time)) continue;
    if (earliestTime === undefined || time < earliestTime) {
      earliest = value;
      earliestTime = time;
    }
  }

  return earliest;
}

/** Roll reported chat activity up to a task and add task-level facts. */
export function rollupTaskActivity(
  chats: readonly Activity[],
  workflows?: TaskWorkflows,
  setup?: TaskSetup,
): Activity {
  const aspects: ActivityAspects = {};

  const agentStates: ActivityState[] = [];
  let queued = 0;
  let agentBlockedOn: NonNullable<Activity['agent']>['blockedOn'];
  let hasAgent = setup === 'pending';
  for (const chat of chats) {
    const agent = chat.agent;
    if (agent === undefined) continue;
    hasAgent = true;
    agentStates.push(agent.state);
    queued += agent.queued;
    if (
      agentBlockedOn === undefined &&
      agent.state === 'blocked' &&
      agent.blockedOn !== undefined
    ) {
      agentBlockedOn = agent.blockedOn;
    }
  }
  if (setup === 'pending') agentStates.push('active');
  if (hasAgent) {
    const agent: NonNullable<Activity['agent']> = {
      state: combinedState(agentStates),
      queued,
    };
    if (agentBlockedOn !== undefined) agent.blockedOn = agentBlockedOn;
    aspects.agent = agent;
  }

  const hasBackground =
    workflows !== undefined ||
    chats.some((chat) => chat.background !== undefined);
  if (hasBackground) {
    let agents = 0;
    let tasks = 0;
    let chatWorkflowCount = 0;
    let chatReportsWorkflows = false;
    let backgroundBlockedOn: NonNullable<Activity['background']>['blockedOn'];
    const backgroundStates: ActivityState[] = [];

    for (const chat of chats) {
      const background = chat.background;
      if (background === undefined) continue;
      agents += background.agents;
      tasks += background.tasks;
      if (background.workflows !== undefined) {
        chatReportsWorkflows = true;
        chatWorkflowCount += background.workflows;
      }
      backgroundStates.push(background.state);
      if (
        backgroundBlockedOn === undefined &&
        background.blockedOn !== undefined
      ) {
        backgroundBlockedOn = background.blockedOn;
      }
    }

    if (workflows !== undefined) {
      backgroundStates.push(
        workflows.paused > 0
          ? 'blocked'
          : workflows.count > 0
            ? 'active'
            : 'idle',
      );
      chatWorkflowCount += workflows.count;
      if (workflows.paused > 0) backgroundBlockedOn = 'workflow_paused';
    }

    const background: NonNullable<Activity['background']> = {
      state: combinedState(backgroundStates),
      agents,
      tasks,
    };
    if (chatReportsWorkflows || workflows !== undefined) {
      background.workflows = chatWorkflowCount;
    }
    if (backgroundBlockedOn !== undefined) {
      background.blockedOn = backgroundBlockedOn;
    }
    aspects.background = background;
  }

  const hasWatchers = chats.some((chat) => chat.watchers !== undefined);
  if (hasWatchers) {
    const count = chats.reduce(
      (total, chat) => total + (chat.watchers?.count ?? 0),
      0,
    );
    aspects.watchers = { state: count > 0 ? 'active' : 'idle', count };
  }

  const scheduledAspects = chats.flatMap((chat) =>
    chat.scheduled === undefined ? [] : [chat.scheduled],
  );
  if (scheduledAspects.length > 0) {
    const count = scheduledAspects.reduce(
      (total, scheduled) => total + scheduled.count,
      0,
    );
    const scheduled: NonNullable<Activity['scheduled']> = {
      state: count > 0 ? 'active' : 'idle',
      count,
    };
    const nextAt = earliestDate(
      scheduledAspects.flatMap((activity) =>
        activity.nextAt === undefined ? [] : [activity.nextAt],
      ),
    );
    if (nextAt !== undefined) scheduled.nextAt = nextAt;
    aspects.scheduled = scheduled;
  }

  return computeChatActivity(aspects);
}

/** Project trusted queued-message metadata to the stable queue origin. */
export function queueItemOrigin(
  input: QueueOriginInput,
  connectionId: string,
): QueueItem['origin'] {
  const { agentSent, watcherFired, promptSource } = input;
  if (
    agentSent !== undefined &&
    'connectionId' in agentSent &&
    agentSent.connectionId === connectionId
  ) {
    return 'this_connection';
  }
  if (watcherFired !== undefined) return 'watcher';
  if (agentSent !== undefined) return 'agent';
  if (promptSource === 'automated') return 'automation';
  return 'person';
}
