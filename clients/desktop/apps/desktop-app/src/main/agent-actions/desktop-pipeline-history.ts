/**
 * Desktop `pipeline.history` (BOTS-17 phase 02): reads who made and changed
 * one workflow and its schedules. It runs in Electron main, beside the one
 * writer of the workflow metadata and automations files, and never writes.
 *
 * Visibility is `pipeline.get`'s: a scoped chat reads through its own
 * runtime, Orchestrator through the window's caller path. Every way a
 * workflow can't be read answers `not_found` with nothing that tells a
 * missing workflow from a hidden one.
 *
 * The read discloses nothing the caller could not read already. A schedule
 * shows only when the caller's own `automation.list` lists it now. A removed
 * schedule shows only when that same list would list it were it live with
 * the target and owner kept beside its history (CAN-8143); one removed
 * before those were kept has neither, so it is left out. An actor's chat (address and title) shows only when the caller may read
 * that chat's project, and another workflow's ID only when the caller may
 * read that workflow. A hidden schedule, chat or workflow leaves no trace.
 *
 * Only actors are projected. Chat titles and Bot names are read now, never
 * stored; a chat that is gone reads "a deleted chat".
 */
import type {
  AgentActionCall,
  AgentPipelineHistory,
  AgentPipelineHistoryActor,
  AgentPipelineHistoryChat,
  AgentPipelineHistoryLog,
  AgentPipelineHistoryResult,
  PipelineHistoryAction,
} from '@canopy/agent-actions';
import {
  workflowProvenanceLogNamesPipeline,
  workflowProvenanceMaker,
  type WorkflowActor,
  type WorkflowProvenanceChat,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { AgentResourceActionRuntime } from '../canopy-tools/resource-actions';
import type { CommittedScheduleProvenance } from '../automations/service';
import type { RemovedScheduleHistory } from '../automations/schedule-provenance';
import type { ProvenanceChatReadDecider } from '../pipelines/workflow-provenance-reads';
import { worktreeWatcherDestination } from './desktop-watcher-port';

type Call = AgentActionCall<CanopyInjectedToolRuntime>;

/** The title of a chat the chat index no longer lists. */
export const DELETED_CHAT_TITLE = 'a deleted chat';
/** The title of a chat whose index could not be read. */
const UNREAD_CHAT_TITLE = 'a chat';

export interface DesktopPipelineHistoryDeps {
  /** The workflow under `pipeline.get` visibility, or null. May throw. */
  readonly visibleWorkflow: (
    pipelineId: string,
    call: Call,
  ) => Promise<PipelineData | null>;
  readonly workflowLog: (
    pipelineId: string,
  ) => Promise<WorkflowProvenanceLog | undefined>;
  readonly scheduleProvenance: () => Promise<CommittedScheduleProvenance>;
  /** A chat's title, or null once the chat index no longer lists it. */
  readonly chatTitle: (
    chat: WorkflowProvenanceChat,
    call: Call,
  ) => Promise<string | null>;
  /** Names of the Bots the registry shows now; empty without it. */
  readonly botNames: () => Promise<ReadonlyMap<string, string>>;
  /** The schedules the caller's `automation.list` lists now. */
  readonly listedScheduleIds: (call: Call) => Promise<ReadonlySet<string>>;
  /**
   * Which removed schedules the caller's `automation.list` would list were
   * they live with their kept target and owner. Entries without them never
   * come in.
   */
  readonly listedRemovedScheduleIds: (
    call: Call,
    removed: readonly RemovedScheduleHistory[],
  ) => Promise<ReadonlySet<string>>;
  /** Whether the caller may read a chat's project. */
  readonly chatReadDecider: (call: Call) => ProvenanceChatReadDecider;
}

const READS_NO_CHAT: ProvenanceChatReadDecider = () => Promise.resolve(false);

/**
 * The caller's chat, as its automation reads see it: a scoped chat's
 * runtime, or Orchestrator's own chat.
 */
async function callerAutomationRuntime(
  call: Call,
): Promise<AgentResourceActionRuntime | null> {
  const host = call.host;
  if (host.worktreeActionRuntime) return host.worktreeActionRuntime;
  const destination = worktreeWatcherDestination(host);
  if (host.appAdvisorPipelineWindow && destination) {
    const { appAdvisorAutomationRuntime } =
      await import('../canopy-tools/resource-actions');
    return appAdvisorAutomationRuntime(
      destination,
      host.appAdvisorPipelineWindow,
    );
  }
  return null;
}

async function defaultVisibleWorkflow(
  pipelineId: string,
  call: Call,
): Promise<PipelineData | null> {
  const host = call.host;
  if (host.worktreeActionRuntime) {
    const { loadAgentPipelineById } =
      await import('../canopy-tools/resource-actions');
    return loadAgentPipelineById(pipelineId, host.worktreeActionRuntime);
  }
  // Orchestrator: the same caller path as its `pipeline.get`.
  if (host.appAdvisorPipelineWindow) {
    const { getPipelineForCaller } =
      await import('../pipelines/pipeline-handlers');
    const result = await getPipelineForCaller(pipelineId);
    return result.success && result.data ? result.data : null;
  }
  return null;
}

const DEFAULT_DEPS: DesktopPipelineHistoryDeps = {
  visibleWorkflow: defaultVisibleWorkflow,
  workflowLog: async (pipelineId) => {
    const { userWorkflowProvenanceLog } =
      await import('../pipelines/workflow-provenance-reads');
    return userWorkflowProvenanceLog(pipelineId);
  },
  scheduleProvenance: async () => {
    const { getAutomationsService } = await import('../automations/service');
    return getAutomationsService().committedScheduleProvenance();
  },
  chatTitle: async (chat, call) => {
    const { createDesktopChatMetadataLookup, desktopEnvironmentPortDeps } =
      await import('./desktop-environment-port');
    const found = await createDesktopChatMetadataLookup(
      desktopEnvironmentPortDeps(),
    ).findChatInWorktree(
      { workspaceId: chat.projectId, worktreeId: chat.worktreeId },
      chat.chatId,
      call,
    );
    return found ? found.title : null;
  },
  listedScheduleIds: async (call) => {
    const runtime = await callerAutomationRuntime(call);
    if (!runtime) return new Set();
    const { agentListedScheduleIds } =
      await import('../canopy-tools/resource-actions');
    return agentListedScheduleIds(runtime);
  },
  listedRemovedScheduleIds: async (call, removed) => {
    const { removedScheduleStandIn } =
      await import('../automations/schedule-provenance');
    const standIns = removed.flatMap((entry) => {
      const standIn = removedScheduleStandIn(entry);
      return standIn ? [standIn] : [];
    });
    if (standIns.length === 0) return new Set();
    const runtime = await callerAutomationRuntime(call);
    if (!runtime) return new Set();
    const { agentListedScheduleIds } =
      await import('../canopy-tools/resource-actions');
    return agentListedScheduleIds(runtime, standIns);
  },
  chatReadDecider: (call) => {
    const host = call.host;
    const caller =
      host.worktreeActionRuntime ??
      (host.appAdvisorPipelineWindow ? worktreeWatcherDestination(host) : null);
    if (!caller) return READS_NO_CHAT;
    let decider: Promise<ProvenanceChatReadDecider> | undefined;
    return async (chat) => {
      decider ??= import('../pipelines/workflow-provenance-reads').then(
        ({ callerProvenanceChatReadDecider }) =>
          callerProvenanceChatReadDecider(caller),
      );
      return (await decider)(chat);
    };
  },
  botNames: async () => {
    try {
      const { readVisibleBots } = await import('../bots/visibility');
      const bots = await readVisibleBots();
      return new Map(bots.map((bot) => [bot.botId, bot.name]));
    } catch {
      return new Map();
    }
  },
};

/** Whether a schedule's history belongs to this workflow. */
const namesWorkflow = workflowProvenanceLogNamesPipeline;

function emptyLog(): AgentPipelineHistoryLog {
  return { events: [], dropped: 0 };
}

export async function readDesktopPipelineHistory(
  action: PipelineHistoryAction,
  call: Call,
  deps: DesktopPipelineHistoryDeps = DEFAULT_DEPS,
): Promise<AgentPipelineHistoryResult> {
  let workflow: PipelineData | null;
  try {
    workflow = await deps.visibleWorkflow(action.pipelineId, call);
  } catch {
    // A refusal, a context mismatch and a missing workflow answer alike.
    workflow = null;
  }
  if (!workflow) return { status: 'not_found' };
  // Only this computer's own workflows keep a local log.
  if (workflow.info.source !== 'user')
    return {
      status: 'found',
      history: {
        pipelineId: action.pipelineId,
        madeBy: null,
        workflow: emptyLog(),
        schedules: [],
      },
    };
  if (workflow.info.id !== action.pipelineId) return { status: 'not_found' };

  const pipelineId = workflow.info.id;
  const workflowLog = await deps.workflowLog(pipelineId);
  const committed = await deps.scheduleProvenance();
  // Only schedules the caller may list now.
  const candidates = committed.schedules.filter(
    (schedule) =>
      schedule.pipelineId === pipelineId ||
      namesWorkflow(schedule.log, pipelineId),
  );
  const listed =
    candidates.length > 0
      ? await deps.listedScheduleIds(call).catch(() => new Set<string>())
      : new Set<string>();
  // CAN-8143: a removed schedule only when the same list would list it
  // live with its kept target and owner. An entry kept without them (one
  // removed before they were kept) is left out.
  const removedCandidates = committed.removed.filter(
    (entry) =>
      entry.target !== undefined &&
      entry.owner !== undefined &&
      namesWorkflow(entry.log, pipelineId),
  );
  const listedRemoved =
    removedCandidates.length > 0
      ? await deps
          .listedRemovedScheduleIds(call, removedCandidates)
          .catch(() => new Set<string>())
      : new Set<string>();
  const schedules = [
    ...candidates
      .filter((schedule) => listed.has(schedule.scheduleId))
      .map((schedule) => ({ ...schedule, removed: false })),
    ...removedCandidates
      .filter((entry) => listedRemoved.has(entry.scheduleId))
      .map((entry) => ({
        scheduleId: entry.scheduleId,
        log: entry.log,
        removed: true,
      })),
  ];

  const canReadChat = deps.chatReadDecider(call);
  const readableChat = (chat: WorkflowProvenanceChat): Promise<boolean> =>
    canReadChat(chat).catch(() => false);
  // Another workflow a schedule named, under the caller's own visibility.
  const workflowReads = new Map<string, Promise<boolean>>([
    [pipelineId, Promise.resolve(true)],
  ]);
  const readableWorkflow = (id: string): Promise<boolean> => {
    let pending = workflowReads.get(id);
    if (!pending) {
      pending = deps.visibleWorkflow(id, call).then(
        (found) => found?.info.id === id,
        () => false,
      );
      workflowReads.set(id, pending);
    }
    return pending;
  };

  const titles = new Map<string, Promise<string>>();
  const title = (chat: WorkflowProvenanceChat): Promise<string> => {
    const key = JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
    let pending = titles.get(key);
    if (!pending) {
      pending = deps.chatTitle(chat, call).then(
        (found) => found ?? DELETED_CHAT_TITLE,
        () => UNREAD_CHAT_TITLE,
      );
      titles.set(key, pending);
    }
    return pending;
  };
  let names: Promise<ReadonlyMap<string, string>> | undefined;
  const botName = async (botId: string): Promise<string | undefined> => {
    names ??= deps
      .botNames()
      .catch((): ReadonlyMap<string, string> => new Map<string, string>());
    return (await names).get(botId);
  };

  /** The chat as `{ chat }`, or nothing when the caller can't read it. */
  const chatField = async (
    chat: WorkflowProvenanceChat,
  ): Promise<{ chat?: AgentPipelineHistoryChat }> =>
    (await readableChat(chat))
      ? {
          chat: {
            projectId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            title: await title(chat),
          },
        }
      : {};

  const actorJson = async (
    actor: WorkflowActor,
  ): Promise<AgentPipelineHistoryActor> => {
    switch (actor.kind) {
      case 'person':
        return { kind: 'person' };
      case 'bot': {
        const name = await botName(actor.botId);
        return {
          kind: 'bot',
          botId: actor.botId,
          ...(name !== undefined ? { name } : {}),
          ...(await chatField(actor.chat)),
        };
      }
      case 'agent': {
        const chat = await chatField(actor.chat);
        return {
          kind: 'agent',
          ...chat,
          // A delegate's ID only beside a chat the caller may read.
          ...(chat.chat && actor.agentId !== undefined
            ? { agentId: actor.agentId }
            : {}),
        };
      }
      case 'workflow_assistant':
        return {
          kind: 'workflow_assistant',
          ...(await chatField(actor.chat)),
        };
      case 'web_mcp':
        return { kind: 'web_mcp', clientName: actor.clientName };
      case 'system':
        return { kind: 'system', reason: actor.reason };
    }
  };

  const logJson = async (
    log: WorkflowProvenanceLog | undefined,
  ): Promise<AgentPipelineHistoryLog> => ({
    events: await Promise.all(
      (log?.events ?? []).map(async (event) => ({
        change: event.change,
        actor: await actorJson(event.actor),
        via: event.via,
        at: event.at,
        ...(event.pipelineId !== undefined &&
        (await readableWorkflow(event.pipelineId))
          ? { pipelineId: event.pipelineId }
          : {}),
        ...(event.previousPipelineId !== undefined &&
        (await readableWorkflow(event.previousPipelineId))
          ? { previousPipelineId: event.previousPipelineId }
          : {}),
      })),
    ),
    dropped: log?.dropped ?? 0,
  });

  const maker = workflowProvenanceMaker(workflowLog);
  const history: AgentPipelineHistory = {
    pipelineId,
    madeBy: maker ? await actorJson(maker) : null,
    workflow: await logJson(workflowLog),
    schedules: await Promise.all(
      schedules.map(async (schedule) => ({
        scheduleId: schedule.scheduleId,
        removed: schedule.removed,
        log: await logJson(schedule.log),
      })),
    ),
  };
  return { status: 'found', history };
}
