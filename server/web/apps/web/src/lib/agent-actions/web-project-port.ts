import 'server-only';
import {
  AgentPortError,
  agentActionToolResult,
  isUnknownWriteOutcome,
  runIdempotentWrite,
  type AcceptedInputReceipt,
  type AgentActionCall,
  type AgentActionReceiptStore,
  type AgentActionResponse,
  type AgentActionToolResult,
  type AgentProjectBotPort,
  type AgentProjectOwner,
  type BotAction,
  type CreatedTaskChatReceipt,
  type PipelineTrustedCaller,
  type ProjectAction,
  type ProjectReceiptAddress,
} from '@canopy/agent-actions';
import {
  CORE_CHAT_ATTACHMENT_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  type CanopyErrorPayload,
  type CoreChatAttachmentUploadParams,
  type WorkerPipelineHostAttachment,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import type { CloudPipelineTurnSender } from '@/lib/cloud/cloud-agent-sender';
import { loggerFor } from '@/lib/logger';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { sendWebCoreChatMessage } from '@/lib/web-core/chat';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  callWebCoreOperation,
  servedWebCoreOperation,
} from '@/lib/web-core/in-process';
import { WebCoreError } from '@/lib/web-core/operations';
import { agentActionUuid } from './host-context';
import {
  createWebAgentActionReceipts,
  isPipelineQueuedInput,
} from './web-receipt-store';

const logger = loggerFor('agent-actions/project-port');

export type WebPipelineProjectCall = AgentActionCall<WebCoreSession>;

type CoreChatCreateParams = z.input<
  (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.create']['params']
>;
type CoreChatCommandReceipt = z.output<
  (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.create']['result']
>;
type CoreChatMessageSendParams = z.input<
  (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.message.send']['params']
>;
type CoreChatSendReceiptParams = z.input<
  (typeof CORE_QUERY_DEFINITIONS)['core.chat.send.receipt']['params']
>;
type CoreChatSendReceiptResult = z.output<
  (typeof CORE_QUERY_DEFINITIONS)['core.chat.send.receipt']['result']
>;

export interface WebProject {
  readonly projectId: string;
  readonly kind: 'git' | 'cowork';
  readonly ownerOrganizationId: string | null;
}

export interface WebTaskChat {
  readonly chatId: string;
  readonly state: string;
}

export interface WebProjectCore {
  getProject(session: WebCoreSession, projectId: string): Promise<WebProject>;
  taskChats(
    session: WebCoreSession,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    cursor?: string,
  ): Promise<{
    readonly items: readonly WebTaskChat[];
    readonly nextCursor: string | null;
  }>;
  createChat(
    session: WebCoreSession,
    params: CoreChatCreateParams,
  ): Promise<CoreChatCommandReceipt>;
  chatInTask(
    session: WebCoreSession,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    chatId: string,
  ): Promise<boolean>;
  sendMessage(
    session: WebCoreSession,
    params: CoreChatMessageSendParams,
    sender: CloudPipelineTurnSender,
    signal?: AbortSignal,
    unattended?: boolean,
  ): Promise<{ receipt: CoreChatCommandReceipt; queued: boolean }>;
  uploadAttachment(
    session: WebCoreSession,
    params: CoreChatAttachmentUploadParams,
  ): Promise<{ readonly attachmentId: string }>;
  sendReceipt(
    session: WebCoreSession,
    params: CoreChatSendReceiptParams,
  ): Promise<CoreChatSendReceiptResult>;
  queuedTurnIds(
    session: WebCoreSession,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    chatId: string,
  ): Promise<readonly string[]>;
}

const TASK_CHAT_PAGE = 100;

export const WEB_PROJECT_CORE: WebProjectCore = {
  getProject: async (session, projectId) => {
    const workspace = await callWebCoreOperation(
      session,
      'core.workspace.get',
      { workspaceId: projectId },
      CORE_QUERY_DEFINITIONS['core.workspace.get'].result,
    );
    return {
      projectId: workspace.workspaceId,
      kind: workspace.kind,
      ownerOrganizationId: workspace.ownerOrganizationId ?? null,
    };
  },
  taskChats: (session, scope, cursor) =>
    callWebCoreOperation(
      session,
      'core.chat.list',
      {
        scope,
        pageSize: TASK_CHAT_PAGE,
        ...(cursor === undefined ? {} : { cursor }),
      },
      CORE_QUERY_DEFINITIONS['core.chat.list'].result,
    ),
  createChat: (session, params) =>
    callWebCoreOperation(
      session,
      'core.chat.create',
      params,
      CORE_INSTRUCTION_DEFINITIONS['core.chat.create'].result,
    ),
  chatInTask: async (session, scope, chatId) => {
    try {
      await callWebCoreOperation(
        session,
        'core.chat.snapshot.get',
        { scope, chatId },
        CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result,
      );
      return true;
    } catch (error) {
      if (error instanceof WebCoreError && error.payload.kind === 'not_found')
        return false;
      throw error;
    }
  },
  sendMessage: async (session, params, sender, signal, unattended) => {
    const method = 'core.chat.message.send';
    await servedWebCoreOperation(session, method);
    const definition = CORE_INSTRUCTION_DEFINITIONS[method];
    const parsed = definition.params.safeParse(params);
    if (!parsed.success)
      throw new AgentPortError(
        'validation_failed',
        `Invalid ${method} params.`,
      );
    const sent = await sendWebCoreChatMessage(session, parsed.data, {
      agentSender: sender,
      ...(signal === undefined ? {} : { signal }),
      ...(unattended === true ? { unattended: true } : {}),
    });
    return {
      receipt: definition.result.parse(sent.receipt),
      queued: sent.queued,
    };
  },
  uploadAttachment: async (session, params) => {
    const uploaded = await callWebCoreOperation(
      session,
      'core.chat.attachment.upload',
      params,
      CORE_CHAT_ATTACHMENT_DEFINITIONS['core.chat.attachment.upload'].result,
    );
    return { attachmentId: uploaded.attachment.attachmentId };
  },
  sendReceipt: (session, params) =>
    callWebCoreOperation(
      session,
      'core.chat.send.receipt',
      params,
      CORE_QUERY_DEFINITIONS['core.chat.send.receipt'].result,
    ),
  queuedTurnIds: async (session, scope, chatId) => {
    const snapshot = await callWebCoreOperation(
      session,
      'core.chat.snapshot.get',
      { scope, chatId },
      CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result,
    );
    return snapshot.queue
      .filter((queue) => queue.chatId === chatId)
      .flatMap((queue) => queue.entries.map((entry) => entry.id));
  },
};

export function agentPortErrorFromWebCore(
  payload: CanopyErrorPayload,
): AgentPortError {
  const retryable = payload.retry.kind !== 'never';
  switch (payload.kind) {
    case 'not_found':
    case 'permission_denied':
      return new AgentPortError('not_found', payload.message);
    case 'invalid_argument':
      return new AgentPortError('validation_failed', payload.message);
    case 'failed_precondition':
    case 'conflict':
    case 'already_exists':
      return new AgentPortError('invalid_target', payload.message, retryable);
    case 'capability_unavailable':
      return new AgentPortError('unsupported_action', payload.message);
    case 'unauthenticated':
      return new AgentPortError('authentication_failed', payload.message);
    case 'deadline_exceeded':
      return new AgentPortError('timeout', payload.message, true);
    case 'unavailable':
    case 'resource_exhausted':
      return new AgentPortError(
        'surface_unavailable',
        payload.message,
        retryable,
      );
    default:
      return new AgentPortError('execution_failed', payload.message);
  }
}

async function core<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError)
      throw agentPortErrorFromWebCore(error.payload);
    throw error;
  }
}

async function coreWrite<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await core(run);
  } catch (error) {
    if (error instanceof AgentPortError) throw error;
    logger.warn('Pipeline project write outcome unknown', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw new AgentPortError(
      'surface_unavailable',
      'The write may have taken effect. Retry the same step to confirm it.',
      true,
    );
  }
}

function projectNotFound(): AgentPortError {
  return new AgentPortError('not_found', 'The project was not found.');
}

function sameOwner(project: WebProject, owner: AgentProjectOwner): boolean {
  return owner.kind === 'personal'
    ? project.ownerOrganizationId === null
    : project.ownerOrganizationId === owner.organizationId;
}

async function ownedProject(
  coreOps: WebProjectCore,
  session: WebCoreSession,
  owner: AgentProjectOwner,
  projectId: string,
): Promise<WebProject> {
  if (!isUuid(projectId)) throw projectNotFound();
  const project = await core(() =>
    coreOps.getProject(session, canonicalizeUuid(projectId)),
  ).catch((error: unknown) => {
    if (error instanceof AgentPortError && error.code === 'not_found')
      throw projectNotFound();
    throw error;
  });
  if (!sameOwner(project, owner)) throw projectNotFound();
  return project;
}

async function liveTask(
  coreOps: WebProjectCore,
  session: WebCoreSession,
  projectId: string,
  taskId: string,
): Promise<string> {
  const unavailable = new AgentPortError(
    'not_found',
    'The task is not available.',
  );
  if (!isUuid(taskId)) throw unavailable;
  const task = canonicalizeUuid(taskId);
  let cursor: string | undefined;
  do {
    const page = await core(() =>
      coreOps.taskChats(
        session,
        { workspaceId: projectId, worktreeId: task },
        cursor,
      ),
    );
    const root = page.items.find((chat) => chat.chatId === task);
    if (root !== undefined) {
      if (root.state === 'archived') throw unavailable;
      return task;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  throw unavailable;
}

async function assertAgentOrigin(
  coreOps: WebProjectCore,
  session: WebCoreSession,
  caller: PipelineTrustedCaller,
): Promise<void> {
  const origin = caller.agentOrigin;
  if (origin === undefined) return;
  try {
    const project = await ownedProject(
      coreOps,
      session,
      caller.owner,
      origin.projectId,
    );
    if (
      !isUuid(origin.worktreeId) ||
      !isUuid(origin.chatId) ||
      !(await core(() =>
        coreOps.chatInTask(
          session,
          {
            workspaceId: project.projectId,
            worktreeId: canonicalizeUuid(origin.worktreeId),
          },
          canonicalizeUuid(origin.chatId),
        ),
      ))
    )
      throw projectNotFound();
  } catch (error) {
    if (error instanceof AgentPortError && error.code === 'not_found')
      throw new AgentPortError(
        'authorization_conflict',
        'The agent that started this run could not be verified.',
      );
    throw error;
  }
}

function assertCreated(receipt: CoreChatCommandReceipt): void {
  if (receipt.outcome === 'applied' || receipt.outcome === 'already_applied')
    return;
  if (receipt.outcome === 'conflict')
    throw new AgentPortError(
      'invalid_target',
      'Another chat already uses this ID.',
    );
  throw new AgentPortError(
    'not_found',
    receipt.reason ?? 'The task is not available.',
  );
}

function pipelineSenderTitle(
  name: string | undefined,
  fallback: string,
): string {
  const label = (name ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 256);
  return label.length > 0 ? label : fallback;
}

export function pipelineTurnSender(
  caller: PipelineTrustedCaller,
  pipelineName?: string,
): CloudPipelineTurnSender {
  const pipelineId = caller.pipelineId ?? caller.executionId;
  return {
    kind: 'pipeline',
    executionId: caller.executionId,
    pipelineId,
    stepId: caller.stepId,
    chatTitle: pipelineSenderTitle(pipelineName, pipelineId),
    projectLabel: '',
  };
}

export interface WebPipelineMessageOptions {
  readonly modelConfig?: {
    readonly thinkingLevel?: string;
    readonly fastMode?: boolean;
  };
  readonly attachments?: readonly WorkerPipelineHostAttachment[];
}

function messageFingerprint(
  message: WebPipelineMessageOptions,
): Record<string, unknown> {
  return {
    ...(message.modelConfig === undefined
      ? {}
      : { modelConfig: message.modelConfig }),
    ...(message.attachments === undefined
      ? {}
      : {
          attachments: message.attachments.map((file) => ({
            filename: file.filename,
            mediaType: file.mediaType,
            size: file.size,
            contentSha256: file.contentSha256,
          })),
        }),
  };
}

export interface WebPipelineProjectPortOptions {
  readonly core?: WebProjectCore;
  readonly idempotencyKey: string;
  readonly plannedTaskId?: string;
  readonly pipelineName?: string;
  readonly uncertain?: boolean;
  readonly message?: WebPipelineMessageOptions;
  readonly unattended?: boolean;
  readonly signal?: AbortSignal;
  readonly queuedByRun?: (
    session: WebCoreSession,
    executionId: string,
    address: ProjectReceiptAddress,
    queuedMessageId: string,
  ) => Promise<boolean>;
}

function acceptedInput(
  address: ProjectReceiptAddress,
  receipt: { messageId?: string; entityId?: string },
  queued: boolean,
): AcceptedInputReceipt {
  if (receipt.messageId === undefined)
    throw new AgentPortError(
      'surface_unavailable',
      'The message was sent, but its receipt was incomplete. Retry the same step to confirm it.',
      true,
    );
  const base = {
    address,
    acceptedAt: new Date().toISOString(),
    ...(receipt.entityId === undefined ? {} : { turnId: receipt.entityId }),
    watcherReceipts: [],
  };
  return queued && receipt.entityId !== undefined
    ? {
        ...base,
        disposition: 'queued',
        queuedMessageId: receipt.entityId,
        messageId: receipt.messageId,
      }
    : { ...base, disposition: 'started', messageId: receipt.messageId };
}

async function sendInput(
  coreOps: WebProjectCore,
  session: WebCoreSession,
  input: {
    readonly address: ProjectReceiptAddress;
    readonly text: string;
    readonly commandId: string;
    readonly sender: CloudPipelineTurnSender;
    readonly uncertain: boolean;
    readonly message?: WebPipelineMessageOptions;
    readonly signal?: AbortSignal;
    readonly unattended?: boolean;
  },
): Promise<AcceptedInputReceipt> {
  const { address, commandId, message } = input;
  const scope = { workspaceId: address.projectId, worktreeId: address.taskId };
  if (input.uncertain) {
    const found = await core(() =>
      coreOps.sendReceipt(session, {
        scope: { ...scope, chatId: address.chatId },
        commandId,
      }),
    ).catch((error: unknown) => {
      if (error instanceof AgentPortError && error.code === 'invalid_target')
        return null;
      throw error;
    });
    if (found?.outcome === 'matched') {
      const turnId = found.receipt.entityId;
      const queued =
        turnId !== undefined &&
        (
          await core(() =>
            coreOps.queuedTurnIds(session, scope, address.chatId),
          )
        ).includes(turnId);
      return acceptedInput(address, found.receipt, queued);
    }
  }
  const attachments: { attachmentId: string }[] = [];
  for (const [index, file] of (message?.attachments ?? []).entries())
    attachments.push(
      await coreWrite(() =>
        coreOps.uploadAttachment(session, {
          scope,
          chatId: address.chatId,
          filename: file.filename,
          mediaType: file.mediaType,
          size: file.size,
          contentSha256: file.contentSha256,
          data: file.data,
          _meta: {
            idempotencyKey: agentActionUuid(
              `pipeline-attachment:${commandId}:${String(index)}`,
            ),
          },
        }),
      ),
    );
  input.signal?.throwIfAborted();
  const modelConfig = message?.modelConfig;
  const sent = await coreWrite(() =>
    coreOps.sendMessage(
      session,
      {
        scope,
        chatId: address.chatId,
        commandId,
        messageId: commandId,
        text: input.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(modelConfig === undefined ||
        (modelConfig.thinkingLevel === undefined &&
          modelConfig.fastMode === undefined)
          ? {}
          : { modelConfig: { ...modelConfig } }),
        _meta: { idempotencyKey: commandId },
      },
      input.sender,
      input.signal,
      input.unattended,
    ),
  );
  if (
    sent.receipt.outcome !== 'applied' &&
    sent.receipt.outcome !== 'already_applied'
  )
    throw new AgentPortError(
      'invalid_target',
      sent.receipt.reason ?? 'The chat did not accept the message.',
    );
  return acceptedInput(address, sent.receipt, sent.queued);
}

export function createWebPipelineProjectPort(
  caller: PipelineTrustedCaller,
  options: WebPipelineProjectPortOptions,
): AgentProjectBotPort<WebCoreSession> {
  const coreOps = options.core ?? WEB_PROJECT_CORE;
  const queuedByRun =
    options.queuedByRun ??
    ((session, executionId, address, queuedMessageId): Promise<boolean> =>
      isPipelineQueuedInput({
        userId: session.user.id,
        executionId,
        address,
        queuedMessageId,
      }));
  const sender = pipelineTurnSender(caller, options.pipelineName);
  return {
    async dispatch(
      action,
      call,
    ): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
      const session = call.host;
      const user = String(session.user.id);
      const key = options.idempotencyKey;
      const send = (
        address: ProjectReceiptAddress,
        text: string,
        message: WebPipelineMessageOptions | undefined,
      ): Promise<AcceptedInputReceipt> =>
        sendInput(coreOps, session, {
          address,
          text,
          commandId: agentActionUuid(`pipeline-send:${user}:${key}`),
          sender,
          uncertain: options.uncertain === true,
          ...(message === undefined ? {} : { message }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.unattended === true ? { unattended: true } : {}),
        });
      if (
        action.type !== 'projects.create_task' &&
        action.type !== 'projects.create_task_chat' &&
        action.type !== 'projects.send_message' &&
        action.type !== 'projects.steer_queued_message'
      )
        throw new AgentPortError(
          'unsupported_action',
          action.type.startsWith('bots.')
            ? 'Bot chats are available only on desktop.'
            : `${action.type} isn't available to cloud pipelines.`,
        );
      if (action.type === 'projects.send_message') {
        if (action.watchers !== undefined && action.watchers.length > 0)
          throw new AgentPortError(
            'unsupported_action',
            "A cloud pipeline's message can't arm completion watchers.",
          );
        if (action.queueForSetup === true)
          throw new AgentPortError(
            'unsupported_action',
            "A cloud pipeline's message can't wait for task setup.",
          );
      }
      if (
        (action.type === 'projects.create_task' ||
          action.type === 'projects.create_task_chat') &&
        action.model !== undefined
      )
        throw new AgentPortError(
          'unsupported_action',
          "A pipeline can't choose a cloud chat's model yet.",
        );
      await assertAgentOrigin(coreOps, session, caller);
      const project = await ownedProject(
        coreOps,
        session,
        caller.owner,
        action.projectId,
      );
      if (action.type === 'projects.send_message') {
        const taskId = await liveTask(
          coreOps,
          session,
          project.projectId,
          action.taskId,
        );
        if (!isUuid(action.chatId))
          throw new AgentPortError('not_found', 'The chat was not found.');
        const receipt = await send(
          {
            projectId: project.projectId,
            taskId,
            chatId: canonicalizeUuid(action.chatId),
          },
          action.text,
          options.message,
        );
        return { ok: true, result: { ...receipt } };
      }
      if (action.type === 'projects.steer_queued_message') {
        const taskId = await liveTask(
          coreOps,
          session,
          project.projectId,
          action.taskId,
        );
        const missing = new AgentPortError(
          'not_found',
          'The queued message was not found.',
        );
        if (!isUuid(action.chatId) || !isUuid(action.queuedMessageId))
          throw missing;
        const address = {
          projectId: project.projectId,
          taskId,
          chatId: canonicalizeUuid(action.chatId),
        };
        const queuedMessageId = canonicalizeUuid(action.queuedMessageId);
        if (
          !(await queuedByRun(
            session,
            caller.executionId,
            address,
            queuedMessageId,
          ))
        )
          throw missing;
        throw new AgentPortError(
          'missing_capability',
          "The queued message can't be steered now. It stays queued.",
        );
      }
      const commandId = agentActionUuid(`pipeline-command:${user}:${key}`);
      let receipt: CreatedTaskChatReceipt;
      if (action.type === 'projects.create_task') {
        if (project.kind !== 'cowork')
          throw new AgentPortError(
            'unsupported_action',
            'Code tasks must be created through the existing worktree-creation workflow.',
          );
        if (options.plannedTaskId === undefined)
          throw new AgentPortError(
            'validation_failed',
            'A pipeline task creation needs its planned task ID.',
          );
        if (!isUuid(options.plannedTaskId))
          throw new AgentPortError(
            'validation_failed',
            'A cloud task ID must be a UUID.',
          );
        const taskId = canonicalizeUuid(options.plannedTaskId);
        options.signal?.throwIfAborted();
        assertCreated(
          await coreWrite(() =>
            coreOps.createChat(session, {
              projectId: project.projectId,
              worktreeId: taskId,
              commandId,
              action: {
                type: 'chat.create_tab',
                tabId: taskId,
                ...(action.title === undefined ? {} : { title: action.title }),
              },
              _meta: { idempotencyKey: commandId },
            }),
          ),
        );
        receipt = {
          address: { projectId: project.projectId, taskId, chatId: taskId },
          taskCreated: true,
          chatCreated: true,
        };
      } else {
        const taskId = await liveTask(
          coreOps,
          session,
          project.projectId,
          action.taskId,
        );
        const chatId = agentActionUuid(`pipeline-chat:${user}:${key}`);
        options.signal?.throwIfAborted();
        assertCreated(
          await coreWrite(() =>
            coreOps.createChat(session, {
              projectId: project.projectId,
              worktreeId: taskId,
              commandId,
              action: { type: 'chat.create_tab', tabId: chatId },
              _meta: { idempotencyKey: commandId },
            }),
          ),
        );
        receipt = {
          address: { projectId: project.projectId, taskId, chatId },
          taskCreated: false,
          chatCreated: true,
        };
      }
      if (action.initialMessage !== undefined) {
        const { address } = receipt;
        if (!('projectId' in address))
          throw new AgentPortError('execution_failed', 'Not a project chat.');
        let input: AcceptedInputReceipt;
        try {
          input = await send(address, action.initialMessage, options.message);
        } catch (error) {
          if (
            !(error instanceof AgentPortError) ||
            isUnknownWriteOutcome(error)
          )
            throw error;
          return {
            ok: false,
            error: {
              code: error.code,
              message: `Chat ${address.chatId} was created in task ${address.taskId}, but its first message was refused: ${error.message}`,
            },
          };
        }
        receipt = { ...receipt, input };
      }
      return { ok: true, result: { ...receipt } };
    },
  };
}

export interface WebPipelineProjectRequest {
  readonly action: ProjectAction | BotAction;
  readonly caller: PipelineTrustedCaller;
  readonly session: WebCoreSession;
  readonly idempotencyKey: string;
  readonly plannedTaskId?: string;
  readonly pipelineName?: string;
  readonly message?: WebPipelineMessageOptions;
  readonly signal?: AbortSignal;
  readonly unattended?: boolean;
}

export async function dispatchWebPipelineProjectAction(
  request: WebPipelineProjectRequest,
  deps: {
    readonly core?: WebProjectCore;
    readonly receipts?: AgentActionReceiptStore<WebCoreSession>;
    readonly queuedByRun?: WebPipelineProjectPortOptions['queuedByRun'];
  } = {},
): Promise<AgentActionToolResult> {
  const { action, caller, session } = request;
  const call: WebPipelineProjectCall = {
    actorKey: `pipeline:${caller.executionId}`,
    host: session,
  };
  try {
    return await runIdempotentWrite({
      receipts: deps.receipts ?? createWebAgentActionReceipts<WebCoreSession>(),
      limits: null,
      kind:
        action.type === 'projects.send_message' ||
        action.type === 'bots.send_message'
          ? 'chat.send_message'
          : 'chat.create',
      call,
      idempotencyKey: `pipeline:${caller.executionId}:${request.idempotencyKey}`,
      payload: {
        action,
        ...(request.plannedTaskId === undefined
          ? {}
          : { plannedTaskId: request.plannedTaskId }),
        ...(request.message === undefined
          ? {}
          : { message: messageFingerprint(request.message) }),
      },
      prepare: () =>
        Promise.resolve({
          ok: true,
          parentDepth: 0,
          write: async ({ uncertain }): Promise<AgentActionToolResult> => {
            const port = createWebPipelineProjectPort(caller, {
              ...(deps.core === undefined ? {} : { core: deps.core }),
              ...(deps.queuedByRun === undefined
                ? {}
                : { queuedByRun: deps.queuedByRun }),
              idempotencyKey: request.idempotencyKey,
              ...(request.plannedTaskId === undefined
                ? {}
                : { plannedTaskId: request.plannedTaskId }),
              ...(request.pipelineName === undefined
                ? {}
                : { pipelineName: request.pipelineName }),
              ...(request.message === undefined
                ? {}
                : { message: request.message }),
              ...(request.signal === undefined
                ? {}
                : { signal: request.signal }),
              ...(request.unattended === true ? { unattended: true } : {}),
              uncertain,
            });
            const response = await port.dispatch(action, call);
            return {
              text: JSON.stringify({ requestId: '', ...response }, null, 2),
              isError: response.ok !== true,
            };
          },
        }),
    });
  } catch (error) {
    if (!(error instanceof AgentPortError)) throw error;
    return agentActionToolResult({
      requestId: '',
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.retryable ? { retryable: true } : {}),
      },
    });
  }
}
