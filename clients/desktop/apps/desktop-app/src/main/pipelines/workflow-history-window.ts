/**
 * The Workflow page's History for the desktop window (CAN-7409, BOTS-17
 * phase 02): the workflow's provenance log and its schedules' changes to it,
 * newest first. Read-only, beside `pipeline.history`
 * (`agent-actions/desktop-pipeline-history.ts`), which answers agents.
 *
 * The window is the person at this computer, who can open every local chat
 * and list every schedule, so no chat address or schedule is left out (the
 * agent read leaves out what its caller may not read). Chat titles and Bot
 * names are read now, never stored: a chat the chat index no longer lists
 * has a `null` title, and a deleted Bot keeps its name with `deleted`.
 */
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  workflowProvenanceLogNamesPipeline,
  type WorkflowActor,
  type WorkflowChange,
  type WorkflowHistoryActor,
  type WorkflowHistoryChat,
  type WorkflowHistoryEntry,
  type WorkflowHistoryView,
  type WorkflowProvenanceChat,
  type WorkflowProvenanceEvent,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import type { CommittedScheduleProvenance } from '../automations/service';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

/** A Bot as the History names it. */
export interface WindowHistoryBot {
  readonly name: string;
  readonly deleted: boolean;
}

export interface WindowWorkflowHistoryDeps {
  readonly workflowLog: (
    pipelineId: string,
  ) => Promise<WorkflowProvenanceLog | undefined>;
  readonly scheduleProvenance: () => Promise<CommittedScheduleProvenance>;
  /** Chat titles by chat ID in one worktree. Throws when unreadable. */
  readonly chatTitles: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<ReadonlyMap<string, string>>;
  /** Every Bot the registry keeps, deleted ones included. */
  readonly bots: () => Promise<ReadonlyMap<string, WindowHistoryBot>>;
}

const CHAT_LIST_PAGE_SIZE = 200;

const WINDOW_CHAT_READER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-workflow-history',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};

const DEFAULT_DEPS: WindowWorkflowHistoryDeps = {
  workflowLog: async (pipelineId) => {
    const { userWorkflowProvenanceLog } =
      await import('./workflow-provenance-reads');
    return userWorkflowProvenanceLog(pipelineId);
  },
  scheduleProvenance: async () => {
    const { getAutomationsService } = await import('../automations/service');
    return getAutomationsService().committedScheduleProvenance();
  },
  chatTitles: async (scope) => {
    const { getDesktopCanopyRuntime } =
      await import('../canopy-runtime/desktop-runtime-access');
    const titles = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const page = await getDesktopCanopyRuntime().query(
        'core.chat.list',
        {
          scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
          pageSize: CHAT_LIST_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
        { caller: WINDOW_CHAT_READER },
      );
      for (const item of page.items) titles.set(item.chatId, item.title);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return titles;
  },
  bots: async () => {
    const { getBotRegistryStore } = await import('../bots/registry-store');
    const store = getBotRegistryStore();
    await store.load();
    return new Map(
      store
        .snapshot()
        .map((bot) => [
          bot.botId,
          { name: bot.name, deleted: bot.deletedAt !== null },
        ]),
    );
  },
};

/**
 * Whether a schedule change belongs in this workflow's History: it targeted
 * the workflow, moved the schedule off it, or (recorded without a target)
 * was made to a schedule that runs the workflow now.
 */
function concernsWorkflow(
  event: WorkflowProvenanceEvent,
  pipelineId: string,
  targetsNow: boolean,
): boolean {
  if (event.pipelineId === undefined && event.previousPipelineId === undefined)
    return targetsNow;
  return (
    event.pipelineId === pipelineId || event.previousPipelineId === pipelineId
  );
}

/**
 * A schedule's change as the workflow sees it. A schedule's own log records
 * its creation as `created` and a rename as `renamed`; on the workflow's
 * History those read as the workflow being created or renamed, so they show
 * as a schedule added or changed.
 */
function scheduleChange(change: WorkflowChange): WorkflowChange {
  switch (change) {
    case 'created':
      return 'schedule_added';
    case 'edited':
    case 'renamed':
    case 'made_yours':
      return 'schedule_changed';
    case 'schedule_added':
    case 'schedule_changed':
    case 'schedule_switched_on':
    case 'schedule_switched_off':
    case 'schedule_removed':
      return change;
  }
}

interface Sourced {
  readonly event: WorkflowProvenanceEvent;
  readonly schedule?: {
    readonly scheduleId: string;
    readonly removed: boolean;
  };
}

function timeOf(at: string): number {
  const time = Date.parse(at);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

export async function readWindowWorkflowHistory(
  pipelineId: string,
  deps: WindowWorkflowHistoryDeps = DEFAULT_DEPS,
): Promise<WorkflowHistoryView> {
  const workflowLog = await deps.workflowLog(pipelineId);
  // An unreadable automations file leaves the workflow's own changes.
  const committed = await deps
    .scheduleProvenance()
    .catch((): CommittedScheduleProvenance => ({ schedules: [], removed: [] }));

  const sourced: Sourced[] = (workflowLog?.events ?? []).map((event) => ({
    event,
  }));
  let dropped = workflowLog?.dropped ?? 0;
  const addSchedule = (
    scheduleId: string,
    log: WorkflowProvenanceLog,
    removed: boolean,
    targetsNow: boolean,
  ): void => {
    if (!targetsNow && !workflowProvenanceLogNamesPipeline(log, pipelineId))
      return;
    dropped += log.dropped ?? 0;
    for (const event of log.events)
      if (concernsWorkflow(event, pipelineId, targetsNow))
        sourced.push({ event, schedule: { scheduleId, removed } });
  };
  for (const schedule of committed.schedules)
    addSchedule(
      schedule.scheduleId,
      schedule.log,
      false,
      schedule.pipelineId === pipelineId,
    );
  for (const entry of committed.removed)
    addSchedule(entry.scheduleId, entry.log, true, false);

  // Newest first; a tie keeps the later-recorded change first.
  const ordered = sourced
    .map((item, index) => ({ item, index, time: timeOf(item.event.at) }))
    .sort((left, right) =>
      left.time === right.time
        ? right.index - left.index
        : right.time - left.time,
    )
    .map(({ item }) => item);

  const scopes = new Map<string, Promise<ReadonlyMap<string, string> | null>>();
  const chatJson = async (
    chat: WorkflowProvenanceChat,
  ): Promise<{ chat?: WorkflowHistoryChat }> => {
    const key = JSON.stringify([chat.projectId, chat.worktreeId]);
    let titles = scopes.get(key);
    if (!titles) {
      titles = deps
        .chatTitles({ projectId: chat.projectId, worktreeId: chat.worktreeId })
        .catch(() => null);
      scopes.set(key, titles);
    }
    const read = await titles;
    if (read === null) return {};
    return {
      chat: {
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
        title: read.get(chat.chatId) ?? null,
      },
    };
  };
  let bots: Promise<ReadonlyMap<string, WindowHistoryBot>> | undefined;
  const botOf = async (
    botId: string,
  ): Promise<WindowHistoryBot | undefined> => {
    bots ??= deps
      .bots()
      .catch((): ReadonlyMap<string, WindowHistoryBot> => new Map());
    return (await bots).get(botId);
  };
  const actorJson = async (
    actor: WorkflowActor,
  ): Promise<WorkflowHistoryActor> => {
    switch (actor.kind) {
      case 'person':
        return { kind: 'person' };
      case 'bot': {
        const bot = await botOf(actor.botId);
        return {
          kind: 'bot',
          botId: actor.botId,
          ...(bot ? { name: bot.name } : {}),
          ...(bot?.deleted ? { deleted: true } : {}),
          ...(await chatJson(actor.chat)),
        };
      }
      case 'agent':
        return { kind: 'agent', ...(await chatJson(actor.chat)) };
      case 'workflow_assistant':
        return { kind: 'workflow_assistant', ...(await chatJson(actor.chat)) };
      case 'web_mcp':
        return { kind: 'web_mcp' };
      case 'system':
        return { kind: 'system', reason: actor.reason };
    }
  };

  const entries: WorkflowHistoryEntry[] = await Promise.all(
    ordered.map(
      async ({ event, schedule }): Promise<WorkflowHistoryEntry> => ({
        change: schedule ? scheduleChange(event.change) : event.change,
        actor: await actorJson(event.actor),
        at: event.at,
        ...(schedule ? { schedule } : {}),
      }),
    ),
  );
  return { pipelineId, entries, dropped };
}
