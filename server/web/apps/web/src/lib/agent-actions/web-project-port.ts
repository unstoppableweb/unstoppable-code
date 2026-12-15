// ---------------------------------------------------------------------------
// The explicit-target project actions for a pipeline run on cloud projects
// (CAN-6086). The cloud run's host steps (CP-32) dispatch through this port,
// as desktop's do through `createDesktopPipelineProjectBotPort`.
//
// Messages are sent as the run's step (a `pipeline` sender), so the target
// chat attributes them to the run, as desktop's pipeline sends are.
//
// Every write runs as the run owner's web core principal, through the web
// core operations a client would call, never Core directly. A project the
// principal cannot see, or whose saved owner is not the run's, reads as
// `not_found`. Bots are desktop-only (Orchestrator runs on desktop).
// ---------------------------------------------------------------------------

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

/** A pipeline's project write runs as its owner's web core principal. */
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

/** A cloud project as the run owner sees it. */
export interface WebProject {
  readonly projectId: string;
  readonly kind: 'git' | 'cowork';
  /** The owning organization's external ID; null for Personal. */
  readonly ownerOrganizationId: string | null;
}

/** A chat of a task, as `core.chat.list` lists it. */
export interface WebTaskChat {
  readonly chatId: string;
  readonly state: string;
}

/**
 * The web core operations the port composes, each run as `session`.
 * Injectable for tests; production calls the served handlers in process.
 */
export interface WebProjectCore {
  /** `core.workspace.get`; throws `not_found` for a project not the principal's. */
  getProject(session: WebCoreSession, projectId: string): Promise<WebProject>;
  /**
   * `core.chat.list`: one page of a task's chats, archived ones included,
   * and the cursor of the next page. Each listed chat costs a Core status
   * read.
   */
  taskChats(
    session: WebCoreSession,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    cursor?: string,
  ): Promise<{
    readonly items: readonly WebTaskChat[];
    readonly nextCursor: string | null;
  }>;
  /** `core.chat.create`: idempotent by its tab ID. */
  createChat(
    session: WebCoreSession,
    params: CoreChatCreateParams,
  ): Promise<CoreChatCommandReceipt>;
  /**
   * `core.chat.snapshot.get` for one chat: whether the principal can see it
   * in the task, found by ID however many chats the task holds.
   */
  chatInTask(
    session: WebCoreSession,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    chatId: string,
  ): Promise<boolean>;
  /**
   * `core.chat.message.send`, sent as `sender`, which only a trusted server
   * caller supplies: idempotent by its command ID. `queued` says Core queued
   * the turn behind another. `signal` is the step's withdrawal: a send
   * withdrawn while it is prepared posts no turn.
   */
  sendMessage(
    session: WebCoreSession,
    params: CoreChatMessageSendParams,
    sender: CloudPipelineTurnSender,
    signal?: AbortSignal,
    /** A scheduled run sends it (CAN-10104). */
    unattended?: boolean,
  ): Promise<{ receipt: CoreChatCommandReceipt; queued: boolean }>;
  /**
   * `core.chat.attachment.upload` (CAN-5988): one file into the chat,
   * keyed by its idempotency key, for the message that attaches it.
   */
  uploadAttachment(
    session: WebCoreSession,
    params: CoreChatAttachmentUploadParams,
  ): Promise<{ readonly attachmentId: string }>;
  /** `core.chat.send.receipt`: the turn a command ID was accepted as, if any. */
  sendReceipt(
    session: WebCoreSession,
    params: CoreChatSendReceiptParams,
  ): Promise<CoreChatSendReceiptResult>;
  /**
   * `core.chat.snapshot.get`: the turns Core still holds queued in a chat,
   * by ID. A conversation v1 chat queues none.
   */
  queuedTurnIds(
    session: WebCoreSession,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    chatId: string,
  ): Promise<readonly string[]>;
}

/** Chats a task's root lookup reads per `core.chat.list` page. */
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
    // The operation's own gates and params, then its handler body with the
    // trusted sender the wire cannot carry.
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

/**
 * A web core refusal as the port refusal an agent action answers. A write
 * the web core asks to retry under the same key may have happened, so it is
 * an unknown outcome (`isUnknownWriteOutcome`) and keeps its key uncertain.
 */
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

/** Runs a web core call, its refusal rethrown as a port refusal. */
async function core<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError)
      throw agentPortErrorFromWebCore(error.payload);
    throw error;
  }
}

/**
 * A write through the web core. A refusal maps as `core` maps it; any other
 * failure (a chat's provisioning failing after Core made its session, or a
 * socket reset after Core accepted a turn) may have come after the write
 * took effect, so it is an unknown outcome: the key stays uncertain, and only
 * the same request may retry it, which finds what was written.
 */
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

/**
 * The run owner's project. One the principal cannot see, or whose saved
 * owner is not the run's, reads as missing: a run never learns that another
 * owner's project exists.
 */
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

/** The task's root chat, unless it is missing or archived. */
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
  // The root is the chat the task is named by. It need not be the oldest:
  // closing a task's root promotes a surviving chat, which then names the
  // task while the archived former root still lists before it.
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

/**
 * D11: an agent-originated run acts only while its agent's chat is still
 * the run owner's, in a project with the run's owner. Cloud chats have no
 * approval settings to admit against, so this is the whole check.
 */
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

/** A created chat's receipt outcome, or the refusal it stands for. */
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

/** A captured display name, normalized like a chat title (desktop D3). */
function pipelineSenderTitle(
  name: string | undefined,
  fallback: string,
): string {
  const label = (name ?? '')
    // Captured names are display text; control characters never reach the UI.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 256);
  return label.length > 0 ? label : fallback;
}

/**
 * The run's step as a turn's sender, from the trusted caller, never from
 * step inputs: a send is attributed to the run, as desktop's pipeline sends.
 */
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

/**
 * A run's own settings for the message a step sends (CAN-6857): the turn's
 * thinking and fast mode, which apply to that message only, as desktop's
 * per-turn override applies only to a pipeline-attributed send, and copies
 * of the files it attaches, uploaded to the chat before it is sent.
 */
export interface WebPipelineMessageOptions {
  readonly modelConfig?: {
    readonly thinkingLevel?: string;
    readonly fastMode?: boolean;
  };
  readonly attachments?: readonly WorkerPipelineHostAttachment[];
}

/** What a message's options are fingerprinted by: files by digest, not bytes. */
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
  /** The host step's idempotency key, which names what it creates and sends. */
  readonly idempotencyKey: string;
  /** The step's journaled task ID, which a created Cowork task takes. */
  readonly plannedTaskId?: string;
  /** The pipeline's display name, the title its sends show. */
  readonly pipelineName?: string;
  /**
   * An earlier attempt under the key may have sent its message, so a send
   * first asks `core.chat.send.receipt` for the turn Core accepted.
   */
  readonly uncertain?: boolean;
  /** The run's own settings for the message the step sends. */
  readonly message?: WebPipelineMessageOptions;
  /**
   * A schedule started the run (CAN-10104): its messages run without the
   * accounts an "All projects" fill added.
   */
  readonly unattended?: boolean;
  /**
   * The step's withdrawal: a step withdrawn while its files upload sends no
   * message.
   */
  readonly signal?: AbortSignal;
  /** Whether the run's own recorded sends queued an input; production reads the receipts. */
  readonly queuedByRun?: (
    session: WebCoreSession,
    executionId: string,
    address: ProjectReceiptAddress,
    queuedMessageId: string,
  ) => Promise<boolean>;
}

/**
 * The receipt of a message Core accepted: queued behind a running turn
 * (`queuedMessageId` is the turn a steer names) or started.
 */
function acceptedInput(
  address: ProjectReceiptAddress,
  receipt: { messageId?: string; entityId?: string },
  queued: boolean,
): AcceptedInputReceipt {
  if (receipt.messageId === undefined)
    // Core accepted the turn, so this is an unknown outcome a retry confirms.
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

/**
 * The run's message to a chat, sent as the run's step. A retry after an
 * unknown outcome first finds the turn Core may have accepted, so it is
 * confirmed without passing the send gates again; Core dedups by the command
 * ID either way.
 */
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
      // A v1 chat keeps no send receipts: its resend is deduplicated instead.
      if (error instanceof AgentPortError && error.code === 'invalid_target')
        return null;
      throw error;
    });
    if (found?.outcome === 'matched') {
      // The receipt keeps no turn status: a turn Core still queues keeps
      // its queued disposition, so the run can name it later.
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
  // Each file goes into the chat first, keyed by the message and its place
  // in it, so a retry uploads none of them twice.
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
  // A step withdrawn while its files uploaded sends nothing; the uploads
  // stay keyed, so its retry finds them.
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

/**
 * The explicit-target actions for a pipeline host step on cloud projects,
 * bound to its trusted caller at construction; the call's own scope is
 * ignored and its host is the run owner's web core session. Every message
 * is sent as the run's step.
 */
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
        // A run waits for a reply with its own step, not an inline watcher.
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
        // A chat outside the task is refused by the send as missing.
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
        // A run steers only an input it queued itself (desktop's rule).
        if (
          !(await queuedByRun(
            session,
            caller.executionId,
            address,
            queuedMessageId,
          ))
        )
          throw missing;
        // A cloud session can't take input into a running turn: promoting a
        // queued turn interrupts the running one instead. So the run's own
        // queued input stays queued, with desktop's refusal for a session
        // that can't steer, as the cloud chat tools report it.
        throw new AgentPortError(
          'missing_capability',
          "The queued message can't be steered now. It stays queued.",
        );
      }
      const commandId = agentActionUuid(`pipeline-command:${user}:${key}`);
      let receipt: CreatedTaskChatReceipt;
      if (action.type === 'projects.create_task') {
        // The shared contract: code tasks come from the worktree workflow.
        if (project.kind !== 'cowork')
          throw new AgentPortError(
            'unsupported_action',
            'Code tasks must be created through the existing worktree-creation workflow.',
          );
        // A task ID this caller has not pinned could not be found again on
        // a replay, so a pipeline never creates a task without one.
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
        // The task is its founding chat: the tab ID is the task ID.
        const taskId = canonicalizeUuid(options.plannedTaskId);
        // A step withdrawn while its project and task were read creates
        // nothing.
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
        // Named by the step's key, so a replay reaches the same chat.
        const chatId = agentActionUuid(`pipeline-chat:${user}:${key}`);
        // A step withdrawn while its project and task were read creates
        // nothing.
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
      // The first message goes to the chat the step created, as the run.
      if (action.initialMessage !== undefined) {
        const { address } = receipt;
        if (!('projectId' in address))
          throw new AgentPortError('execution_failed', 'Not a project chat.');
        let input: AcceptedInputReceipt;
        try {
          // A new chat's first message takes the run's settings and its
          // files, as desktop's first message takes the step's attachments.
          input = await send(address, action.initialMessage, options.message);
        } catch (error) {
          // The chat exists, so a refusal of its first message is this
          // step's answer, recorded under its key like any result: a replay
          // returns it, and the key cannot create another task. An unknown
          // outcome still throws and keeps the key uncertain.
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
  /** The run owner's web core session: every operation runs as it. */
  readonly session: WebCoreSession;
  /** The host step's idempotency key; a retry under it replays the receipt. */
  readonly idempotencyKey: string;
  /** The step's journaled task ID, which a created Cowork task takes. */
  readonly plannedTaskId?: string;
  /** The pipeline's display name, the title its sends show. */
  readonly pipelineName?: string;
  /** The run's own settings for the message the step sends (CAN-6857). */
  readonly message?: WebPipelineMessageOptions;
  /** The step's withdrawal; not part of the request's fingerprint. */
  readonly signal?: AbortSignal;
  /** A schedule started the run (CAN-10104); fixed for the run. */
  readonly unattended?: boolean;
}

/**
 * A pipeline host step's project write on cloud projects, behind the
 * durable receipts: a retry under the step's key replays the recorded
 * receipt without writing again, a reuse of the key for another request is
 * `idempotency_conflict`, and a write whose outcome is unknown keeps the key
 * uncertain, so only the same request may retry it, and that retry confirms
 * a send Core may have accepted. A refusal is answered, not recorded, so a
 * retry after it runs the write again.
 */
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
      // Pipeline keys never meet a chat agent's tool-use keys, and a run
      // finds its own sends by this prefix (`isPipelineQueuedInput`).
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
