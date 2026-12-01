import {
  AgentPortError,
  type AgentChatWatcherPort,
} from '@canopy/agent-actions';
import type { WebAgentActionHost } from '../host-context';
import {
  callerOwnerProject,
  projectTask,
  taskChat,
  WEB_PROJECT_READ_SOURCE,
  type WebProjectReadSource,
} from '../web-project-read-port';
import {
  assertLaterCloudRunsWatchable,
  readWatchableCloudRun,
  type WatchableCloudRun,
} from './run-target';
import {
  armCloudChatWatcher,
  armCloudPipelineWatcher,
  armCloudProjectNewChatWatcher,
  armCloudScheduledWakeup,
  CLOUD_PROJECT_CHAT_WATCHER_TRIGGER,
  cloudWatcherArmedForKey,
  deleteCloudChatWatchers,
  listCloudChatWatchers,
  resolveCloudWatcherTarget,
} from './service';

/** The longest workflow id the web core takes (`worker.pipeline.*`). */
const PIPELINE_ID_MAX_LENGTH = 512;

/**
 * The cloud chat-completion watchers, watchers on the cloud runs the
 * calling chat started or starts later, and project chat watchers
 * (CAN-6310), and wakeups of the calling chat (CAN-6311), owned by the
 * calling chat's owner. Project targets resolve as
 * the projects reads resolve them: only projects with the calling chat's
 * project's saved owner, and only their live tasks and chats; anything else
 * is `not_found`.
 */
export function createCloudChatWatcherPort(
  options: {
    /** Where project targets are looked up; the owner's live projects by default. */
    readonly projects?: Pick<WebProjectReadSource, 'listProjects'>;
  } = {},
): AgentChatWatcherPort<WebAgentActionHost> {
  const projects = options.projects ?? WEB_PROJECT_READ_SOURCE;
  return {
    resolveTarget: (target, call) =>
      resolveCloudWatcherTarget(call.host.user.id, target),
    armChatCompletion: (input, call) =>
      armCloudChatWatcher({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
        target: input.target,
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.followUpInstruction === undefined
          ? {}
          : { followUpInstruction: input.followUpInstruction }),
        ...(input.allowDuplicate === undefined
          ? {}
          : { allowDuplicate: input.allowDuplicate }),
        armForNextCompletion: input.armForNextCompletion,
        ...(input.forWrite === undefined ? {} : { forWrite: input.forWrite }),
        idempotencyKey: input.idempotencyKey,
      }),
    armPipelineCompletion: async (input, call) => {
      // A retry returns what its key armed, even once the run has ended.
      const armed = await cloudWatcherArmedForKey(
        call.host.user.id,
        input.idempotencyKey,
      );
      if (armed !== null) return armed;
      const { executionId, pipelineId } = input.target;
      if (
        pipelineId !== undefined &&
        (pipelineId.length === 0 || pipelineId.length > PIPELINE_ID_MAX_LENGTH)
      )
        throw new AgentPortError(
          'invalid_payload',
          `target.pipelineId must be 1 to ${String(PIPELINE_ID_MAX_LENGTH)} characters.`,
        );
      let run: WatchableCloudRun | null = null;
      if (executionId === undefined)
        await assertLaterCloudRunsWatchable(call.host, pipelineId);
      else
        run = await readWatchableCloudRun(call.host, executionId, pipelineId);
      return armCloudPipelineWatcher({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
        workspaceId: call.host.scope.workspaceId,
        worktreeId: call.host.scope.worktreeId,
        target:
          run === null
            ? input.target
            : { ...input.target, executionId: run.executionId },
        pipelineName: run?.pipelineName ?? null,
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.followUpInstruction === undefined
          ? {}
          : { followUpInstruction: input.followUpInstruction }),
        ...(input.allowDuplicate === undefined
          ? {}
          : { allowDuplicate: input.allowDuplicate }),
        idempotencyKey: input.idempotencyKey,
      });
    },
    armProjectChatCompletion: async (input, call) => {
      // A retry returns what its key armed, even once the chat has moved on.
      const armed = await cloudWatcherArmedForKey(
        call.host.user.id,
        input.idempotencyKey,
      );
      if (armed !== null) return armed;
      const project = await callerOwnerProject(
        projects,
        call.host,
        input.target.projectId,
      );
      const task = projectTask(project, input.target.taskId);
      const chat = taskChat(task, input.target.chatId);
      // The tools compare ids as given; this compares the resolved chat.
      if (chat.externalId === call.host.scope.chatId)
        throw new AgentPortError(
          'invalid_target',
          'A chat cannot watch itself.',
        );
      return armCloudChatWatcher({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
        target: {
          workspaceId: project.externalId,
          worktreeId: task.root.externalId,
          chatId: chat.externalId,
        },
        trigger: CLOUD_PROJECT_CHAT_WATCHER_TRIGGER,
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.followUpInstruction === undefined
          ? {}
          : { followUpInstruction: input.followUpInstruction }),
        ...(input.allowDuplicate === undefined
          ? {}
          : { allowDuplicate: input.allowDuplicate }),
        armForNextCompletion: input.armForNextCompletion,
        ...(input.forWrite === undefined ? {} : { forWrite: input.forWrite }),
        idempotencyKey: input.idempotencyKey,
      });
    },
    armProjectNewChatStarted: async (input, call) => {
      const armed = await cloudWatcherArmedForKey(
        call.host.user.id,
        input.idempotencyKey,
      );
      if (armed !== null) return armed;
      const project = await callerOwnerProject(
        projects,
        call.host,
        input.target.projectId,
      );
      const task =
        input.target.taskId === undefined
          ? null
          : projectTask(project, input.target.taskId);
      return armCloudProjectNewChatWatcher({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
        target: {
          projectId: project.externalId,
          ...(task === null ? {} : { taskId: task.root.externalId }),
        },
        scopeTitle:
          task === null
            ? project.name
            : `${project.name} / ${task.root.title ?? 'untitled task'}`,
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.followUpInstruction === undefined
          ? {}
          : { followUpInstruction: input.followUpInstruction }),
        ...(input.allowDuplicate === undefined
          ? {}
          : { allowDuplicate: input.allowDuplicate }),
        idempotencyKey: input.idempotencyKey,
      });
    },
    armScheduledWakeup: (input, call) =>
      armCloudScheduledWakeup({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
        delaySeconds: input.delaySeconds,
        ...(input.followUpInstruction === undefined
          ? {}
          : { followUpInstruction: input.followUpInstruction }),
        idempotencyKey: input.idempotencyKey,
      }),
    list: (call) =>
      listCloudChatWatchers({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
      }),
    delete: (watcherIds, call) =>
      deleteCloudChatWatchers({
        ownerUserId: call.host.user.id,
        destinationChatId: call.host.chat.chatId,
        watcherIds,
      }),
  };
}
