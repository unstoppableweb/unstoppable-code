// ---------------------------------------------------------------------------
// The projects family's writes for cloud chat agents (CAN-6308):
// `projects.send_message`, `projects.create_task` and
// `projects.create_task_chat`, into the calling chat's owner's other cloud
// projects.
//
// Targets resolve as the reads resolve them (`web-project-read-port.ts`):
// only projects whose saved owner is the calling chat's project's owner,
// and only their live tasks and chats; anything else is `not_found`. Every
// write runs as the owner through the same cloud services the environment
// writes use, and every message (a send, or a created chat's first message)
// is sent as the calling chat, so the target records an agent-sent turn
// with the calling chat as its sender, never a turn the user typed.
//
// The family runs each write behind the session's receipts and limits
// (`AgentProjectWrites`): a retried tool call replays its receipt, and the
// ids a write creates come from its idempotency key, so a retry after an
// unknown outcome reaches the same chat and turn. A send's inline watchers
// (CAN-6310) are project chat-completion watchers bound to the send's turn,
// armed before it is posted. Steering and scheduling are not available here
// yet.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AgentPortError,
  isUnknownWriteOutcome,
  type AcceptedInputReceipt,
  type AgentActionCall,
  type AgentActionLimitsPort,
  type AgentActionReceiptStore,
  type AgentActionResponse,
  type AgentChatWatcherPort,
  type AgentProjectWriteAttempt,
  type AgentProjectWrites,
  type CreatedTaskChatReceipt,
  type ProjectReceiptAddress,
  type ProjectWriteAction,
  type WatcherReceipt,
} from '@canopy/agent-actions';
import type {
  ProjectsCreateTaskAction,
  ProjectsCreateTaskChatAction,
  ProjectsSendMessageAction,
} from '@canopy/agent-actions/families/projects/messages';
import { agentActionUuid, type WebAgentActionHost } from './host-context';
import {
  createThenFinish,
  postWriteTurn,
  type KeepReservation,
  type WebAgentBackend,
  type WebAgentCreateChatInput,
  type WebPostOutcomes,
  type WebPostedTurn,
} from './web-environment-port';
import {
  callerOwnerProject,
  projectTask,
  projectType,
  taskChat,
  WEB_PROJECT_READ_SOURCE,
  type WebProjectReadSource,
} from './web-project-read-port';

export interface WebProjectWritesOptions {
  /** The cloud writes, as the environment port makes them. */
  readonly backend: WebAgentBackend;
  readonly receipts: AgentActionReceiptStore<WebAgentActionHost>;
  readonly limits: AgentActionLimitsPort | null;
  /** Arms a send's inline watchers, before the send is posted. */
  readonly watchers: Pick<
    AgentChatWatcherPort<WebAgentActionHost>,
    'armProjectChatCompletion' | 'delete'
  >;
  /**
   * Commits the limits reservation of a write's key once its chat exists,
   * so a created chat stays counted when its first message then fails.
   */
  readonly keepReservation: KeepReservation;
  /** Where targets are looked up; the owner's live projects by default. */
  readonly source?: Pick<WebProjectReadSource, 'listProjects'>;
  readonly now?: () => Date;
}

/**
 * Arm a send's inline watchers on its target, each bound to the send's turn
 * and private to it, in order. A watcher that cannot be armed refuses the
 * send before anything is posted: the watchers this call armed are removed,
 * unless an earlier attempt of the key may have posted (`uncertain`), since
 * those may already be the ones its accepted turn fires. Arming under the
 * send's key again (a retry) returns the same watchers.
 */
async function armInlineWatchers(
  watchers: WebProjectWritesOptions['watchers'],
  requested: NonNullable<ProjectsSendMessageAction['watchers']>,
  target: ProjectReceiptAddress,
  call: AgentActionCall<WebAgentActionHost>,
  attempt: AgentProjectWriteAttempt,
): Promise<{ receipts: WatcherReceipt[]; createdIds: string[] }> {
  const { idempotencyKey } = attempt;
  const receipts: WatcherReceipt[] = [];
  const createdIds: string[] = [];
  if (requested.length === 0) return { receipts, createdIds };
  const arm = watchers.armProjectChatCompletion;
  if (arm === undefined)
    throw new AgentPortError(
      'missing_capability',
      'Completion watchers are not available here.',
    );
  try {
    for (const [index, watcher] of requested.entries()) {
      const armed = await arm(
        {
          target,
          ...(watcher.label === undefined ? {} : { label: watcher.label }),
          ...(watcher.followUpInstruction === undefined
            ? {}
            : { followUpInstruction: watcher.followUpInstruction }),
          armForNextCompletion: true,
          allowDuplicate: true,
          forWrite: { idempotencyKey },
          idempotencyKey: `${idempotencyKey}:watcher-${String(index)}`,
        },
        call,
      );
      receipts.push({
        watcherId: armed.watcherId,
        disposition: armed.created ? 'created' : 'deduplicated',
      });
      if (armed.created) createdIds.push(armed.watcherId);
    }
  } catch (error) {
    if (createdIds.length > 0 && !attempt.uncertain)
      await watchers.delete(createdIds, call);
    throw error;
  }
  return { receipts, createdIds };
}

/** The record of this attempt: whether an earlier one may have posted. */
function attemptOutcomes(attempt: AgentProjectWriteAttempt): WebPostOutcomes {
  return { wasUnknown: () => Promise.resolve(attempt.uncertain) };
}

/**
 * The receipt of a turn Core accepted: queued behind a running turn, named
 * by the turn a later steer would name, or started, named by its message.
 * Ids are Core's own, never synthesized.
 */
function acceptedInput(
  address: ProjectReceiptAddress,
  posted: WebPostedTurn,
  acceptedAt: Date,
  watcherReceipts: WatcherReceipt[] = [],
): AcceptedInputReceipt {
  const base = {
    address,
    acceptedAt: acceptedAt.toISOString(),
    ...(posted.turnId === undefined ? {} : { turnId: posted.turnId }),
    watcherReceipts,
  };
  if (posted.delivery === 'queued' && posted.turnId !== undefined)
    return {
      ...base,
      disposition: 'queued',
      queuedMessageId: posted.turnId,
      ...(posted.messageId === undefined
        ? {}
        : { messageId: posted.messageId }),
    };
  if (posted.messageId === undefined)
    // Core accepted the turn, so this is an unknown outcome a retry confirms.
    throw new AgentPortError(
      'surface_unavailable',
      'The message was sent, but its receipt was incomplete. Retry the same call to confirm it.',
      true,
    );
  return { ...base, disposition: 'started', messageId: posted.messageId };
}

/**
 * The projects family's writes for a cloud chat agent, as the calling
 * chat's owner and behind the session's receipts and limits.
 */
export function createWebProjectWrites(
  options: WebProjectWritesOptions,
): AgentProjectWrites<WebAgentActionHost> {
  const { backend, keepReservation } = options;
  const source = options.source ?? WEB_PROJECT_READ_SOURCE;
  const now = options.now ?? ((): Date => new Date());

  async function sendMessage(
    call: AgentActionCall<WebAgentActionHost>,
    action: ProjectsSendMessageAction,
    attempt: AgentProjectWriteAttempt,
  ): Promise<AcceptedInputReceipt> {
    const { host } = call;
    const project = await callerOwnerProject(source, host, action.projectId);
    const task = projectTask(project, action.taskId);
    const chat = taskChat(task, action.chatId);
    if (action.queueForSetup !== undefined) {
      // Desktop's refusal for a Cowork target; a cloud code task's chat
      // runs only once its worktree is ready, so it has no setup to wait on.
      if (projectType(project) === 'cowork')
        throw new AgentPortError(
          'unsupported_action',
          'Setup queuing is only supported for code targets.',
        );
      if (action.queueForSetup)
        throw new AgentPortError(
          'unsupported_action',
          "Setup queuing isn't available for cloud tasks.",
        );
    }
    if (chat.externalId === host.scope.chatId)
      throw new AgentPortError(
        'unsupported_action',
        'A chat cannot send a message to itself.',
      );
    const address = {
      projectId: project.externalId,
      taskId: task.root.externalId,
      chatId: chat.externalId,
    };
    // Reserved before the send, so its watchers cannot miss a fast turn.
    const armed = await armInlineWatchers(
      options.watchers,
      action.watchers ?? [],
      address,
      call,
      attempt,
    );
    let posted: WebPostedTurn;
    try {
      posted = await postWriteTurn(
        backend,
        attemptOutcomes(attempt),
        host,
        attempt.idempotencyKey,
        { chatId: address.chatId, text: action.text, fromCallingChat: true },
      );
    } catch (error) {
      // A send that was certainly refused leaves no watcher waiting on it.
      if (
        armed.createdIds.length > 0 &&
        !attempt.uncertain &&
        !isUnknownWriteOutcome(error)
      )
        await options.watchers.delete(armed.createdIds, call);
      throw error;
    }
    return acceptedInput(address, posted, now(), armed.receipts);
  }

  /**
   * The model a creation names, with its thinking level checked against
   * models.list as desktop checks it: a level needs a model (the default
   * when none is named) that lists it.
   */
  async function creationModel(
    host: WebAgentActionHost,
    action: ProjectsCreateTaskAction | ProjectsCreateTaskChatAction,
  ): Promise<WebAgentCreateChatInput['model']> {
    if (action.thinkingLevel === 'persistent')
      throw new AgentPortError(
        'validation_failed',
        'Persistent requires a native Codex chat on desktop.',
      );
    if (action.thinkingLevel === undefined)
      return action.model === undefined ? undefined : { id: action.model };
    const list = await backend.listModels(host);
    const modelId = action.model ?? list.defaultModelId;
    const model = list.models.find(
      (entry) => entry.id === modelId && entry.available,
    );
    if (model === undefined)
      throw new AgentPortError(
        'not_found',
        action.model === undefined
          ? 'There is no default model to apply thinkingLevel to. Choose a model from models.list.'
          : `Model ${action.model} is not available. Use models.list to choose a model.`,
      );
    const levels = model.supportedThinkingLevels ?? model.thinkingLevels;
    if (levels && !levels.includes(action.thinkingLevel))
      throw new AgentPortError(
        'validation_failed',
        levels.length === 0
          ? `Model ${model.id} does not support thinking levels.`
          : `Model ${model.id} does not support thinking level ${action.thinkingLevel}. Supported levels: ${levels.join(', ')}.`,
      );
    return { id: model.id, thinkingLevel: action.thinkingLevel };
  }

  async function createChat(
    call: AgentActionCall<WebAgentActionHost>,
    action: ProjectsCreateTaskAction | ProjectsCreateTaskChatAction,
    attempt: AgentProjectWriteAttempt,
  ): Promise<CreatedTaskChatReceipt> {
    const { host } = call;
    const project = await callerOwnerProject(source, host, action.projectId);
    // Cloud chats run on their model's own harness; the cloud catalog offers
    // no harnessChoices, so a named harness is refused before any effect.
    if (action.executionHarness !== undefined)
      throw new AgentPortError(
        'validation_failed',
        'Cloud chats run on their model’s own harness; omit executionHarness.',
      );
    let taskChatExternalId: string | null = null;
    if (action.type === 'projects.create_task') {
      // The shared contract: code tasks come from the worktree workflow.
      if (projectType(project) !== 'cowork')
        throw new AgentPortError(
          'unsupported_action',
          'Code tasks must be created through the existing worktree-creation workflow.',
        );
      if (
        action.branchName !== undefined ||
        action.baseBranch !== undefined ||
        action.baseTaskId !== undefined
      )
        throw new AgentPortError(
          'validation_failed',
          'branchName, baseBranch and baseTaskId apply only to code tasks.',
        );
    } else {
      // A tab of a live task; in a code project it runs in its worktree.
      taskChatExternalId = projectTask(project, action.taskId).root.externalId;
    }
    const title = action.title?.trim() || undefined;
    const model = await creationModel(host, action);
    // Named by the write's key, so a retry reaches the same chat.
    const externalId = agentActionUuid(
      `project-chat:${String(host.user.id)}:${attempt.idempotencyKey}`,
    );
    return createThenFinish({
      host,
      idempotencyKey: attempt.idempotencyKey,
      keepReservation,
      creating: `chat ${externalId}`,
      create: (tookEffect) =>
        backend.createChat(
          host,
          {
            workspaceId: project.externalId,
            taskChatExternalId,
            externalId,
            // Names an untitled chat; the port sends it once the chat exists.
            openingPrompt: action.initialMessage ?? '',
            ...(title === undefined ? {} : { title }),
            ...(model === undefined ? {} : { model }),
            // A chat an agent starts in another project still counts toward
            // its depth, as one it starts in its own project does.
            lineage: {
              parentChatId: host.scope.chatId,
              depth: attempt.callerDepth + 1,
            },
          },
          tookEffect,
        ),
      describe: (created) => `chat ${created.chatId}`,
      finish: async (created): Promise<CreatedTaskChatReceipt> => {
        const address = {
          projectId: project.externalId,
          taskId: created.taskId,
          chatId: created.chatId,
        };
        const receipt: CreatedTaskChatReceipt = {
          address,
          taskCreated: action.type === 'projects.create_task',
          chatCreated: true,
          ...(action.model === undefined
            ? {}
            : { model: created.modelId ?? action.model }),
        };
        if (action.initialMessage === undefined) return receipt;
        // Armed before the first message, so a fast first turn cannot finish
        // before its watchers exist.
        const armed = await armInlineWatchers(
          options.watchers,
          action.watchers ?? [],
          address,
          call,
          attempt,
        );
        let posted: WebPostedTurn;
        try {
          posted = await postWriteTurn(
            backend,
            attemptOutcomes(attempt),
            host,
            attempt.idempotencyKey,
            {
              chatId: created.chatId,
              text: action.initialMessage,
              fromCallingChat: true,
            },
          );
        } catch (error) {
          if (
            armed.createdIds.length > 0 &&
            !attempt.uncertain &&
            !isUnknownWriteOutcome(error)
          )
            await options.watchers.delete(armed.createdIds, call);
          throw error;
        }
        return {
          ...receipt,
          input: acceptedInput(address, posted, now(), armed.receipts),
        };
      },
    });
  }

  return {
    receipts: options.receipts,
    limits: options.limits,
    callerDepth: (call) => Promise.resolve(call.host.agentSpawnDepth),
    async write(
      action: ProjectWriteAction,
      call,
      attempt,
    ): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
      switch (action.type) {
        case 'projects.send_message':
          return {
            ok: true,
            result: { ...(await sendMessage(call, action, attempt)) },
          };
        case 'projects.create_task':
        case 'projects.create_task_chat':
          return {
            ok: true,
            result: { ...(await createChat(call, action, attempt)) },
          };
        default:
          throw new AgentPortError(
            'unsupported_action',
            `${action.type} isn't available in cloud chats yet.`,
          );
      }
    },
  };
}
