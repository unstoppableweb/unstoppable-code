// A cloud chat's agent tasks, background work and wake turns over the web
// core (CAN-6107). Each operation calls the service its `/api/cloud` route
// calls, with the route's access check and flag gate, so REST and the web
// core answer alike.

import 'server-only';
import {
  CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS,
  CORE_CHAT_AGENT_TASK_TRANSCRIPT_PAGE_MAX_BYTES,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';
import {
  decodeAgentTaskTranscriptBefore,
  encodeAgentTaskTranscriptBefore,
  isAgentTaskId,
} from '@/lib/cloud/agent-task-reads-wire';
import { NO_AGENT_TASK_CONTROLS } from '@/lib/cloud/agent-task-stop-wire';
import {
  readChatAgentTaskControls,
  resumeChatWakes,
  stopAllChatAgentTasks,
  stopChatAgentTask,
  type CloudAgentTaskStopAllResult,
  type CloudAgentTaskStopResult,
} from '@/lib/cloud/cloud-agent-task-commands';
import {
  AGENT_TASK_TRANSCRIPT_PAGE_DEFAULT,
  CloudAgentTaskReadInputError,
  listAgentTasksForChat,
  loadWorktreeSubagentRoots,
  readAgentTaskTranscriptForChat,
  resolveAgentTaskReadTarget,
  type CloudAgentTaskReadTarget,
} from '@/lib/cloud/cloud-agent-task-reads';
import { extendChatBackgroundWork } from '@/lib/cloud/cloud-background-work-commands';
import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { loadOwnedConversationSnapshot } from '@/lib/cloud/cloud-conversation-service';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { parseCoreAgentTask } from '@/lib/cloud/core-wire';
import { conversationRouteError } from '@/lib/cloud/conversation-route-error';
import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';
import { isUuid } from '@/lib/uuid';
import { translated } from '@/lib/web-core/chat';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { withIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreError,
} from '@/lib/web-core/operations';

const QUERIES = CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS;
const INSTRUCTIONS = CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS;

const notFound = (): WebCoreError =>
  refuse('not_found', 'The chat was not found.');

/** The flag gate the routes answer as unavailable, as a typed refusal. */
const unavailable = (
  reason: 'agent_tasks_off' | 'core_unsupported',
): WebCoreError =>
  refuse('capability_unavailable', 'Agent tasks are not available here.', {
    details: { reason },
  });

/** An event bound before every seq: the stream read from its newest row. */
const EVERY_EVENT = '999999999999999999';

const fitsTranscriptPage = (page: unknown): boolean =>
  Buffer.byteLength(JSON.stringify(page)) <=
  CORE_CHAT_AGENT_TASK_TRANSCRIPT_PAGE_MAX_BYTES;

/** JSON as the wire carries it: an absent optional field drops out. */
function json(value: unknown): CanopyJsonValue {
  return JSON.parse(JSON.stringify(value ?? null));
}

/** Any other service failure, as the refusal its route would answer. */
const failed = (keyed: boolean) => (error: unknown) =>
  translated(error, keyed, () => null);

async function readTarget(
  session: WebCoreSession,
  chatId: string,
): Promise<CloudAgentTaskReadTarget> {
  const target = await resolveAgentTaskReadTarget(session.user, chatId);
  if (target === null) throw notFound();
  if (!target.agentTasks) throw unavailable('agent_tasks_off');
  return target;
}

/** The chat when the caller holds `capability` on it, as the routes check. */
async function chatAccess(
  session: WebCoreSession,
  chatId: string,
  capability: 'VIEW' | 'PROMPT',
): Promise<CloudChatAccess> {
  const access = isUuid(chatId)
    ? await resolveCloudChatAccess(session.user, chatId)
    : null;
  if (access === null || !access.actor.capabilities.includes(capability))
    throw notFound();
  return access;
}

/** The routes' 400 for a cursor the service or Core cannot read. */
const badCursor =
  (field: 'cursor' | 'before') =>
  (error: unknown): never => {
    if (error instanceof CloudAgentTaskReadInputError)
      throw refuse('invalid_argument', 'The cursor is not valid.', {
        details: { field },
      });
    throw error;
  };

function notStoppable(): WebCoreError {
  return refuse('failed_precondition', "This task can't be stopped.", {
    code: 'core.chat.agentTask.notStoppable',
  });
}

/** A stop's refusal, as the stop routes answer it. */
function stopRefusal(
  result: Exclude<
    CloudAgentTaskStopResult | CloudAgentTaskStopAllResult,
    { kind: 'outcome' } | { kind: 'receipt' }
  >,
): WebCoreError {
  return result.kind === 'not-stoppable' ? notStoppable() : notFound();
}

async function stopTasks(
  access: CloudChatAccess,
  taskId: string | undefined,
): Promise<
  | { outcome: 'stopped' | 'already-finished' | 'session-ended' }
  | { stopped: string[]; alreadyFinished: string[]; sessionEnded: boolean }
> {
  if (taskId !== undefined) {
    const result = await stopChatAgentTask(access.chat, taskId);
    if (result.kind !== 'outcome') throw stopRefusal(result);
    return { outcome: result.outcome };
  }
  const result = await stopAllChatAgentTasks(access.chat);
  if (result.kind !== 'receipt') throw stopRefusal(result);
  return {
    stopped: [...result.stopped],
    alreadyFinished: [...result.alreadyFinished],
    sessionEnded: result.sessionEnded,
  };
}

function sessionless(error: unknown): never {
  // A chat without a Core session has no tasks: the routes' 404.
  if (error instanceof CloudNotFoundError) throw notFound();
  throw error;
}

// No `available` predicate: it sees only the session, but the flag is
// evaluated for each chat's owner, so each handler gates as its route does.
export const WEB_CORE_CHAT_AGENT_TASK_OPERATIONS = {
  'core.chat.agentTask.list': defineWebCoreOperation(
    'core.chat.agentTask.list',
    QUERIES['core.chat.agentTask.list'],
    async ({ session, params }) => {
      const { chatId, ...query } = params;
      const target = await readTarget(session, chatId);
      const page = await listAgentTasksForChat(target, query)
        .catch(badCursor('cursor'))
        .catch(failed(false));
      if (!page.available) throw unavailable('core_unsupported');
      return {
        // The snapshot's row shape, so a client reads both alike.
        tasks: page.tasks.flatMap((task) => {
          const parsed = parseCoreAgentTask(task);
          return parsed.ok ? [json(parsed.value)] : [];
        }),
        nextCursor: page.nextCursor,
        snapshotId: page.snapshotId,
      };
    },
  ),
  'core.chat.agentTask.transcript.page': defineWebCoreOperation(
    'core.chat.agentTask.transcript.page',
    QUERIES['core.chat.agentTask.transcript.page'],
    async ({ session, params }) => {
      // As the route answers: Core mints UUID-shaped task ids only.
      if (!isAgentTaskId(params.taskId))
        throw refuse('not_found', 'The task was not found.');
      const target = await readTarget(session, params.chatId);
      // A page over the budget is read again with half the rows, so Core
      // still sets `before` and no row is cut; only one huge row is refused.
      for (
        let limit = params.limit ?? AGENT_TASK_TRANSCRIPT_PAGE_DEFAULT;
        ;
        limit = Math.ceil(limit / 2)
      ) {
        const page = await readAgentTaskTranscriptForChat(
          target,
          params.taskId,
          {
            ...(params.before === undefined ? {} : { before: params.before }),
            limit,
          },
        )
          .catch(badCursor('before'))
          .catch(failed(false));
        if (!page.available) throw unavailable('core_unsupported');
        // The list's row shape; a row the list drops is not found here either.
        const task = parseCoreAgentTask(page.task);
        if (!task.ok) throw refuse('not_found', 'The task was not found.');
        const result = {
          task: json(task.value),
          messages: page.messages.map(json),
          events: page.events.map(json),
          before: page.before,
        };
        if (fitsTranscriptPage(result)) return result;
        if (limit > 1) continue;
        // Core pages messages and events side by side, so one row of each
        // can still overflow: send the message and hold the event stream
        // where this page began, for the next page to carry.
        const split = {
          ...result,
          events: [],
          before: encodeAgentTaskTranscriptBefore(
            decodeAgentTaskTranscriptBefore(page.before ?? '')?.messageBefore ??
              '0',
            (params.before === undefined
              ? undefined
              : decodeAgentTaskTranscriptBefore(params.before)?.eventBefore) ??
              EVERY_EVENT,
          ),
        };
        if (result.messages.length > 0 && fitsTranscriptPage(split))
          return split;
        throw refuse(
          'resource_exhausted',
          'A transcript row is too large to send.',
        );
      }
    },
  ),
  'core.chat.agentWork.get': defineWebCoreOperation(
    'core.chat.agentWork.get',
    QUERIES['core.chat.agentWork.get'],
    async ({ session, params }) => {
      const access = await chatAccess(session, params.chatId, 'VIEW');
      // As the controls route: no stop for a member who may only view.
      const controls = access.actor.capabilities.includes('PROMPT')
        ? await readChatAgentTaskControls(access.chat).catch(failed(false))
        : NO_AGENT_TASK_CONTROLS;
      if (access.chat.protocolVersion !== 2)
        return { controls, backgroundWork: null, wakeParked: null };
      const { snapshot } = await loadOwnedConversationSnapshot(access.chat, {
        limit: 1,
      }).catch((error: unknown) =>
        translated(error, false, conversationRouteError),
      );
      return {
        controls,
        backgroundWork: snapshot.backgroundWork ?? null,
        wakeParked: snapshot.wakeParked ?? null,
      };
    },
  ),
  'core.chat.agentTask.stop': defineWebCoreOperation(
    'core.chat.agentTask.stop',
    INSTRUCTIONS['core.chat.agentTask.stop'],
    async ({ session, params }) => {
      const access = await chatAccess(session, params.chatId, 'PROMPT');
      return stopTasks(access, params.taskId)
        .catch(sessionless)
        .catch(failed(false));
    },
  ),
  'core.chat.backgroundWork.extend': defineWebCoreOperation(
    'core.chat.backgroundWork.extend',
    INSTRUCTIONS['core.chat.backgroundWork.extend'],
    async ({ session, params }) => {
      const access = await chatAccess(session, params.chatId, 'PROMPT');
      const operation = INSTRUCTIONS['core.chat.backgroundWork.extend'];
      return withIdempotency(
        session,
        { name: 'core.chat.backgroundWork.extend', result: operation.result },
        params._meta.idempotencyKey,
        params,
        async () => {
          const result = await extendChatBackgroundWork(access.chat)
            .catch(sessionless)
            .catch(failed(true));
          if (result.kind === 'not-found') throw notFound();
          if (result.kind === 'not-extendable')
            throw refuse(
              'failed_precondition',
              'No background work is waiting to stop.',
              { code: 'core.chat.backgroundWork.notExtendable' },
            );
          return result.backgroundWork;
        },
      );
    },
  ),
  'core.chat.wake.resume': defineWebCoreOperation(
    'core.chat.wake.resume',
    INSTRUCTIONS['core.chat.wake.resume'],
    async ({ session, params }) => {
      const access = await chatAccess(session, params.chatId, 'PROMPT');
      if (!(await isCloudAgentTasksEnabledForChat(access.chat)))
        throw unavailable('agent_tasks_off');
      const result = await resumeChatWakes(access.chat)
        .catch(sessionless)
        .catch(failed(false));
      if (result.kind === 'not-found') throw notFound();
      return { wakeParked: null };
    },
  ),
  'core.chat.agentTask.roots.list': defineWebCoreOperation(
    'core.chat.agentTask.roots.list',
    QUERIES['core.chat.agentTask.roots.list'],
    async ({ session, params }) => {
      const result = await loadWorktreeSubagentRoots(
        session.user.id,
        params.worktreeId,
      ).catch(failed(false));
      if (result === null)
        throw refuse('not_found', 'The worktree was not found.');
      // shortcut: the service does not say whether the flag or Core refused,
      // so no details.reason; upgrade when a client needs to tell them apart.
      if (!result.available)
        throw refuse(
          'capability_unavailable',
          'Agent tasks are not available here.',
        );
      return { roots: [...result.roots] };
    },
  ),
};
