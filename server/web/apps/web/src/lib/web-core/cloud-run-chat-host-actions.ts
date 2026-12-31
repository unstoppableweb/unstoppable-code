import 'server-only';
import {
  PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS,
  cloudRunDelegatedChildAction,
  type CloudRunDelegatedChildPorts,
} from './cloud-run-delegated-children';
import { createHash } from 'node:crypto';
import type {
  PipelineTrustedCaller,
  ProjectAction,
} from '@canopy/agent-actions';
import {
  WorkerPipelineHostResultSchema,
  type WorkerPipelineHostActionRequest,
  type WorkerPipelineHostFile,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { ReviewPublishResult } from '@canopy/protocol/canopy-core';
import {
  emptyPublishReviewOutputs,
  publishReviewOutputs,
} from '@canopy/pipeline-interop/github-publish-review-outputs';
import { publishReview } from '@/lib/github/review-publisher';
import type { WebPipelineMessageOptions } from '@/lib/agent-actions/web-project-port';
import {
  CloudHostRefusal,
  cloudHostRequestKey,
  cloudRunHostActions,
  ownedCloudHostProject,
  type CloudHostPerson,
  type CloudRunHostPorts,
  type CloudRunHostRun,
} from './cloud-run-host-actions';
import {
  CLOUD_HOST_ACTIONS,
  type CloudHostAction,
} from './cloud-runner-host-requests';

type FailureReason = Exclude<
  Extract<WorkerPipelineHostResult, { status: 'failure' }>['failureReason'],
  null
>;
type Request<A extends WorkerPipelineHostActionRequest['action']> = Extract<
  WorkerPipelineHostActionRequest,
  { action: A }
>;

export const CLOUD_ORCHESTRATOR_REFUSAL = 'Bots only run in the desktop app.';

export const CLOUD_HOST_REPLY_POLL_MS = 10_000;
export const CLOUD_HOST_REPLY_READ_MARGIN_MS = 2 * 60_000;
export const CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS = 10_000;
export const CLOUD_HOST_IN_PROGRESS_RETRY_MS = 5_000;
export const CLOUD_HOST_REPLY_TEXT_MAX_CHARS = 8000;
export const CLOUD_HOST_REPLY_FILE_MAX_CHARS = 256 * 1024;

const REPLY_FILE = 'reply.md';
const BINDING_FILE = 'binding.json';

const DIFFERENT_INPUTS_MESSAGE = 'This step already ran with different inputs';
const AGENT_AUTHORITY_MESSAGE =
  "Agent-started pipelines can't change an existing chat's model, plan mode, approval mode, or plugins.";
const AGENT_FILE_REFERENCES_MESSAGE =
  'Agent-started pipelines can\'t send "file_references". Use "text_references" instead.';
const TURN_FAILED_MESSAGE =
  "Couldn't get a reply from this chat. The agent's turn failed before a reply was sent.";
const DESKTOP_FILES_MESSAGE =
  'This message attaches files from your computer. Put the text in text or text_file, attach files from the run folder with attachments, or run the workflow on This computer.';

export interface CloudHostProjectDispatch {
  readonly action: ProjectAction;
  readonly caller: PipelineTrustedCaller;
  readonly idempotencyKey: string;
  readonly plannedTaskId?: string;
  readonly pipelineName?: string;
  readonly message?: WebPipelineMessageOptions;
  readonly signal?: AbortSignal;
  readonly unattended?: boolean;
}

export type CloudHostProjectAnswer =
  | { readonly ok: true; readonly result: unknown }
  | {
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

export interface CloudHostChatAddress {
  readonly projectId: string;
  readonly taskId: string;
  readonly chatId: string;
}

export interface CloudHostTurn {
  readonly turnId: string;
  readonly userMessageId: string;
  readonly status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  readonly started: boolean;
  readonly endedAt: number | null;
}

export type CloudHostTurnSelector =
  | { readonly kind: 'message'; readonly id: string }
  | { readonly kind: 'turn'; readonly turnId: string }
  | { readonly kind: 'current' };

export type CloudHostTurnRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'none' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'turn'; readonly turn: CloudHostTurn };

export type CloudHostReplyRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'not_settled' }
  | { readonly kind: 'no_reply' }
  | {
      readonly kind: 'reply';
      readonly messageId: string;
      readonly text: string;
    };

export interface CloudHostWait {
  readonly chat: CloudHostChatAddress;
  readonly messageId: string | null;
  readonly turnId: string | null;
  readonly replyDeadlineAt: number;
  readonly stepDeadlineAt: number | null;
  readonly answer: WorkerPipelineHostResult | null;
}

export interface CloudRunChatHostPorts extends CloudRunHostPorts {
  dispatchProject(
    person: CloudHostPerson,
    dispatch: CloudHostProjectDispatch,
  ): Promise<CloudHostProjectAnswer>;
  emptyTaskChat(
    person: CloudHostPerson,
    projectId: string,
    taskId: string,
  ): Promise<string | null>;
  turn(
    person: CloudHostPerson,
    chat: CloudHostChatAddress,
    selector: CloudHostTurnSelector,
  ): Promise<CloudHostTurnRead>;
  turnReply(
    person: CloudHostPerson,
    chat: CloudHostChatAddress,
    turnId: string,
  ): Promise<CloudHostReplyRead>;
  openWait(
    executionId: string,
    key: string,
    wait: Omit<CloudHostWait, 'turnId' | 'answer'>,
  ): Promise<CloudHostWait>;
  pinWait(executionId: string, key: string, turnId: string): Promise<string>;
  answerWait(
    executionId: string,
    key: string,
    answer: WorkerPipelineHostResult,
  ): Promise<WorkerPipelineHostResult>;
}

export interface CloudRunChatHostRun extends CloudRunHostRun {
  readonly pipelineId: string | null;
  readonly pipelineName: string | null;
  readonly agentOrigin?: CloudHostChatAddress;
  readonly automation: boolean;
}

function failure(
  failureReason: FailureReason,
  message: string,
  outputs: Record<string, string>,
  extra: {
    readonly files?: readonly WorkerPipelineHostFile[];
    readonly chatSend?: Extract<
      WorkerPipelineHostResult,
      { status: 'failure' }
    >['chatSend'];
  } = {},
): WorkerPipelineHostResult {
  return {
    status: 'failure',
    failureReason,
    message,
    outputs: { ...outputs },
    ...(extra.files !== undefined && extra.files.length > 0
      ? { files: [...extra.files] }
      : {}),
    ...(extra.chatSend === undefined ? {} : { chatSend: extra.chatSend }),
  };
}

function trustedCaller(
  run: CloudRunChatHostRun,
  person: CloudHostPerson,
  request: WorkerPipelineHostRequest,
): PipelineTrustedCaller {
  const owner = run.owner === null ? null : parseWorkspaceContext(run.owner);
  if (owner === null)
    throw new CloudHostRefusal(
      'owner_context_unavailable',
      "This pipeline's owner can't be checked right now. Try again.",
    );
  const personal =
    owner.kind === 'organization' &&
    person.personalOrganizationExternalId !== null &&
    owner.organizationId.toLowerCase() ===
      person.personalOrganizationExternalId.toLowerCase();
  return {
    executionId: run.executionId,
    ...(run.pipelineId === null ? {} : { pipelineId: run.pipelineId }),
    stepId: request.stepId,
    owner:
      owner.kind === 'personal' || personal
        ? { kind: 'personal' }
        : { kind: 'organization', organizationId: owner.organizationId },
    ...(run.agentOrigin === undefined
      ? {}
      : {
          agentOrigin: {
            projectId: run.agentOrigin.projectId,
            worktreeId: run.agentOrigin.taskId,
            chatId: run.agentOrigin.chatId,
          },
        }),
  };
}

function uuidOf(value: string): string {
  const hex = createHash('sha256').update(value).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function projectUnavailable(projectId: string): string {
  return `Project \`${projectId}\` isn't available to this pipeline`;
}

function chatNotInTask(chatId: string, taskId: string): string {
  return `Chat \`${chatId}\` isn't in task \`${taskId}\``;
}

function taskUnavailable(taskId: string): string {
  return `Task \`${taskId}\` isn't available to this pipeline`;
}

function taskRootOf(
  ports: CloudRunChatHostPorts,
  person: CloudHostPerson,
  projectId: string,
  taskId: string,
): Promise<string | null> {
  return ports.taskItem(person, projectId, taskId);
}

async function settledDispatch(
  ports: CloudRunChatHostPorts,
  person: CloudHostPerson,
  dispatch: CloudHostProjectDispatch,
  hostRequest: WorkerPipelineHostRequest,
  signal: AbortSignal | undefined,
): Promise<CloudHostProjectAnswer> {
  const deadline =
    Date.parse(hostRequest.deadlineAt) - CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS;
  for (;;) {
    signal?.throwIfAborted();
    const answer = await ports.dispatchProject(person, dispatch);
    if (answer.ok || answer.error.code !== 'in_progress') return answer;
    if (ports.now() + CLOUD_HOST_IN_PROGRESS_RETRY_MS > deadline)
      throw new Error('An earlier attempt of this step still holds its write.');
    await ports.sleep(CLOUD_HOST_IN_PROGRESS_RETRY_MS);
  }
}

function mapRefusal(
  error: { readonly code: string; readonly message: string },
  notFound: string,
  outputs: Record<string, string>,
  label: string,
): WorkerPipelineHostResult {
  switch (error.code) {
    case 'not_found':
      return failure('not_found', notFound, outputs);
    case 'owner_context_unavailable':
      return failure(
        'owner_context_unavailable',
        "This pipeline's owner can't be checked right now. Try again.",
        outputs,
      );
    case 'validation_failed':
    case 'invalid_payload':
      return failure('validation_failed', error.message, outputs);
    case 'invalid_target':
    case 'stale_ui_state':
    case 'missing_capability':
      return failure('target_not_ready', error.message, outputs);
    case 'unsupported_action':
      return failure('unsupported_action', error.message, outputs);
    case 'authorization_conflict':
      return failure('authorization_conflict', error.message, outputs);
    case 'idempotency_conflict':
      return failure(
        'authorization_conflict',
        DIFFERENT_INPUTS_MESSAGE,
        outputs,
      );
    default:
      throw new Error(`${label} failed with an unexpected refusal.`);
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function addressOf(
  result: unknown,
  label: string,
): { projectId: string; taskId: string; chatId: string } {
  const address = record(record(result)?.address);
  const projectId = text(address?.projectId);
  const taskId = text(address?.taskId);
  const chatId = text(address?.chatId);
  if (projectId === undefined || taskId === undefined || chatId === undefined)
    throw new Error(`${label} got an unreadable receipt.`);
  return { projectId, taskId, chatId };
}

interface AcceptedInput {
  readonly disposition: 'started' | 'queued';
  readonly messageId: string;
  readonly queuedMessageId?: string;
  readonly turnId?: string;
  readonly acceptedAt: string;
}

function acceptedInputOf(value: unknown, label: string): AcceptedInput {
  const input = record(value);
  const disposition = input?.disposition;
  const messageId = text(input?.messageId);
  const acceptedAt = text(input?.acceptedAt);
  if (
    (disposition !== 'started' && disposition !== 'queued') ||
    messageId === undefined ||
    acceptedAt === undefined
  )
    throw new Error(`${label} got an unreadable send receipt.`);
  const queuedMessageId = text(input?.queuedMessageId);
  const turnId = text(input?.turnId);
  return {
    disposition,
    messageId,
    acceptedAt,
    ...(queuedMessageId === undefined ? {} : { queuedMessageId }),
    ...(turnId === undefined ? {} : { turnId }),
  };
}

const ENTRY_LABEL = 'create-project-entry';

function emptyEntryOutputs(): Record<string, string> {
  return {
    project_id: '',
    task_id: '',
    chat_id: '',
    task_created: 'false',
    chat_created: 'false',
    group_id: '',
    group_created: 'false',
    grouped: 'false',
    not_grouped_reason: '',
  };
}

async function createProjectEntry(
  ports: CloudRunChatHostPorts,
  run: CloudRunChatHostRun,
  hostRequest: WorkerPipelineHostRequest,
  request: Request<'create-project-entry'>,
  signal: AbortSignal | undefined,
): Promise<WorkerPipelineHostResult> {
  const { projectId, title, group } = request;
  const outputs = { ...emptyEntryOutputs(), project_id: projectId };
  const { person, project } = await ownedCloudHostProject(
    ports,
    run,
    projectId,
  );
  signal?.throwIfAborted();
  if (project.kind !== 'COWORK')
    return failure(
      'unsupported_action',
      `Project \`${projectId}\` uses worktrees. Use create-worktree.`,
      outputs,
    );
  const key = cloudHostRequestKey(hostRequest.requestId);
  const plannedTaskId = uuidOf(`${run.executionId}:${key}:task`);
  const answer = await settledDispatch(
    ports,
    person,
    {
      action: {
        type: 'projects.create_task',
        projectId,
        ...(title === undefined ? {} : { title }),
      },
      caller: trustedCaller(run, person, hostRequest),
      idempotencyKey: key,
      plannedTaskId,
      ...(run.pipelineName === null ? {} : { pipelineName: run.pipelineName }),
      ...(signal === undefined ? {} : { signal }),
    },
    hostRequest,
    signal,
  );
  if (!answer.ok)
    return mapRefusal(
      answer.error,
      projectUnavailable(projectId),
      outputs,
      ENTRY_LABEL,
    );
  const address = addressOf(answer.result, ENTRY_LABEL);
  if (address.taskId !== plannedTaskId)
    throw new Error(
      `${ENTRY_LABEL} created a task other than the one it planned.`,
    );
  const receipt = record(answer.result);
  const created = {
    ...outputs,
    task_id: address.taskId,
    chat_id: address.chatId,
    task_created: String(receipt?.taskCreated === true),
    chat_created: String(receipt?.chatCreated === true),
  };
  if (group === undefined) return { status: 'success', outputs: created };
  signal?.throwIfAborted();
  const itemId = await ports
    .taskItem(person, projectId, address.taskId)
    .catch(() => null);
  signal?.throwIfAborted();
  const grouping =
    itemId === null
      ? { grouped: false as const, reason: 'item_not_groupable' as const }
      : await ports
          .joinNamedGroup(person, projectId, itemId, group)
          .catch(() => ({
            grouped: false as const,
            reason: 'group_assignment_failed' as const,
          }));
  return {
    status: 'success',
    outputs: grouping.grouped
      ? {
          ...created,
          group_id: grouping.groupId,
          group_created: String(grouping.created),
          grouped: 'true',
          not_grouped_reason: '',
        }
      : { ...created, not_grouped_reason: grouping.reason },
  };
}

const SEND_LABEL = 'send-agent-message';

function emptySendOutputs(): Record<string, string> {
  return {
    chat_id: '',
    state: '',
    project_id: '',
    bot_id: '',
    task_id: '',
    chat_created: 'false',
    message_id: '',
    queued_message_id: '',
    turn_id: '',
    accepted_at: '',
    steer_unavailable_reason: '',
  };
}

function cloudMessageSettings(
  request: Request<'send-agent-message'>,
): WebPipelineMessageOptions['modelConfig'] | string {
  const { settings } = request;
  if (settings.model !== undefined)
    return `Cloud runs can't send a message with its own model yet. Remove ${SEND_LABEL} "model", or run the workflow on This computer.`;
  const desktopOnly: readonly [string, boolean][] = [
    ['plan_mode', settings.planMode === true],
    ['approval_mode', settings.approvalMode !== undefined],
    ['plugins', settings.plugins !== undefined],
    ['plugin_selections', settings.pluginSelections !== undefined],
    ['interface_mode', settings.interfaceMode !== undefined],
    ['text_references', (request.textReferences?.length ?? 0) > 0],
    ['speed', settings.speed === 'ultrafast'],
  ];
  const refused = desktopOnly.find(([, set]) => set)?.[0];
  if (refused !== undefined)
    return `${SEND_LABEL} "${refused}" only applies on This computer. Remove it, or run the workflow on This computer.`;
  const fastMode =
    settings.fastMode ??
    (settings.speed === undefined ? undefined : settings.speed === 'fast');
  const config = {
    ...(settings.thinkingEffort === undefined
      ? {}
      : { thinkingLevel: settings.thinkingEffort }),
    ...(fastMode === undefined ? {} : { fastMode }),
  };
  return Object.keys(config).length === 0 ? undefined : config;
}

function changesAuthority(request: Request<'send-agent-message'>): boolean {
  const { settings } = request;
  return (
    settings.approvalMode !== undefined ||
    settings.model !== undefined ||
    settings.planMode !== undefined ||
    settings.plugins !== undefined ||
    settings.pluginSelections !== undefined
  );
}

async function chosenEmptyChat(
  ports: CloudRunChatHostPorts,
  run: CloudRunChatHostRun,
  key: string,
  request: Request<'send-agent-message'>,
  choose: () => Promise<string | null>,
): Promise<string | null> {
  const recorded = await ports.once(
    run.executionId,
    `${key}:chat`,
    request,
    async () => ({
      status: 'success',
      outputs: { chat_id: (await choose()) ?? '' },
    }),
  );
  const chatId =
    recorded.status === 'success' ? recorded.outputs.chat_id : undefined;
  if (chatId === undefined)
    throw new Error(`${SEND_LABEL} recorded an unreadable chat choice.`);
  return chatId === '' ? null : chatId;
}

async function sendAgentMessage(
  ports: CloudRunChatHostPorts,
  run: CloudRunChatHostRun,
  hostRequest: WorkerPipelineHostRequest,
  request: Request<'send-agent-message'>,
  signal: AbortSignal | undefined,
): Promise<WorkerPipelineHostResult> {
  const { target } = request;
  if (target.kind === 'bot')
    return failure('unsupported_action', CLOUD_ORCHESTRATOR_REFUSAL, {
      ...emptySendOutputs(),
      bot_id: target.botId,
      task_id: target.taskId,
    });
  const outputs = {
    ...emptySendOutputs(),
    project_id: target.projectId,
    task_id: target.taskId,
    ...(target.chatId === undefined ? {} : { chat_id: target.chatId }),
  };
  const { person } = await ownedCloudHostProject(ports, run, target.projectId);
  if (run.agentOrigin !== undefined) {
    if (target.chatId !== undefined && changesAuthority(request))
      return failure(
        'authorization_conflict',
        AGENT_AUTHORITY_MESSAGE,
        outputs,
      );
    if (request.fileReferenceCount !== undefined)
      return failure(
        'authorization_conflict',
        AGENT_FILE_REFERENCES_MESSAGE,
        outputs,
      );
  }
  if (
    request.attachmentPathCount !== undefined ||
    request.attachmentPromptContextCount !== undefined ||
    request.fileReferenceCount !== undefined
  )
    return failure('validation_failed', DESKTOP_FILES_MESSAGE, outputs);
  if (
    request.attachmentCount !== undefined &&
    request.attachmentFiles === undefined
  )
    return failure(
      'validation_failed',
      `${SEND_LABEL} "attachments" didn't reach the cloud. Run the workflow again.`,
      outputs,
    );
  const settings = cloudMessageSettings(request);
  if (typeof settings === 'string')
    return failure('validation_failed', settings, outputs);
  const message: WebPipelineMessageOptions = {
    ...(settings === undefined ? {} : { modelConfig: settings }),
    ...(request.attachmentFiles === undefined
      ? {}
      : { attachments: request.attachmentFiles }),
  };
  const key = cloudHostRequestKey(hostRequest.requestId);
  const caller = trustedCaller(run, person, hostRequest);
  signal?.throwIfAborted();
  const taskRoot = await taskRootOf(
    ports,
    person,
    target.projectId,
    target.taskId,
  );
  if (taskRoot === null)
    return failure('not_found', taskUnavailable(target.taskId), outputs);
  const dispatch = (
    action: ProjectAction,
    sendKey: string,
  ): Promise<CloudHostProjectAnswer> =>
    settledDispatch(
      ports,
      person,
      {
        action,
        caller,
        idempotencyKey: sendKey,
        ...(run.pipelineName === null
          ? {}
          : { pipelineName: run.pipelineName }),
        ...(Object.keys(message).length === 0 ? {} : { message }),
        ...(signal === undefined ? {} : { signal }),
        ...(run.automation ? { unattended: true } : {}),
      },
      hostRequest,
      signal,
    );
  const chosenChat =
    target.chatId ??
    (request.newChat === true
      ? null
      : await chosenEmptyChat(ports, run, key, request, () =>
          ports.emptyTaskChat(person, target.projectId, taskRoot),
        ));
  signal?.throwIfAborted();
  let chatId: string;
  let chatCreated: boolean;
  let input: AcceptedInput;
  if (chosenChat !== null) {
    const answer = await dispatch(
      {
        type: 'projects.send_message',
        projectId: target.projectId,
        taskId: taskRoot,
        chatId: chosenChat,
        text: request.text,
      },
      key,
    );
    if (!answer.ok)
      return mapRefusal(
        answer.error,
        target.chatId !== undefined
          ? chatNotInTask(target.chatId, target.taskId)
          : projectUnavailable(target.projectId),
        outputs,
        SEND_LABEL,
      );
    chatId = addressOf(answer.result, SEND_LABEL).chatId;
    chatCreated = false;
    input = acceptedInputOf(answer.result, SEND_LABEL);
  } else {
    const answer = await dispatch(
      {
        type: 'projects.create_task_chat',
        projectId: target.projectId,
        taskId: taskRoot,
        initialMessage: request.text,
      },
      key,
    );
    if (!answer.ok)
      return mapRefusal(
        answer.error,
        projectUnavailable(target.projectId),
        outputs,
        SEND_LABEL,
      );
    chatId = addressOf(answer.result, SEND_LABEL).chatId;
    chatCreated = record(answer.result)?.chatCreated === true;
    input = acceptedInputOf(record(answer.result)?.input, SEND_LABEL);
  }
  const outcome = (
    state: 'sent' | 'queued' | 'steered',
    steerUnavailable?: 'missing_capability',
  ): {
    outputs: Record<string, string>;
    chatSend: NonNullable<
      Extract<WorkerPipelineHostResult, { status: 'success' }>['chatSend']
    >;
  } => ({
    outputs: {
      ...outputs,
      chat_id: chatId,
      state,
      chat_created: String(chatCreated),
      message_id: input.messageId,
      queued_message_id: input.queuedMessageId ?? '',
      turn_id: input.turnId ?? '',
      accepted_at: input.acceptedAt,
      steer_unavailable_reason: steerUnavailable ?? '',
    },
    chatSend: {
      version: 1,
      address: {
        kind: 'project',
        projectId: target.projectId,
        taskId: target.taskId,
        chatId,
      },
      userMessageId: input.messageId,
      ...(input.queuedMessageId === undefined
        ? {}
        : { queuedMessageId: input.queuedMessageId }),
      state,
      chatCreated,
      acceptedAt: input.acceptedAt,
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    },
  });
  if (input.disposition === 'started')
    return { status: 'success', ...outcome('sent') };
  if (request.mode === 'queue' || input.queuedMessageId === undefined)
    return { status: 'success', ...outcome('queued') };
  const steer = await dispatch(
    {
      type: 'projects.steer_queued_message',
      projectId: target.projectId,
      taskId: taskRoot,
      chatId,
      queuedMessageId: input.queuedMessageId,
    },
    `${key}:steer`,
  );
  if (steer.ok) return { status: 'success', ...outcome('steered') };
  if (steer.error.code === 'missing_capability')
    return { status: 'success', ...outcome('queued', 'missing_capability') };
  const queued = outcome('queued');
  const refused = mapRefusal(
    steer.error,
    `The queued message isn't waiting in chat \`${chatId}\` anymore`,
    queued.outputs,
    SEND_LABEL,
  );
  return refused.status === 'failure'
    ? { ...refused, chatSend: queued.chatSend }
    : refused;
}

function emptyWaitOutputs(): Record<string, string> {
  return {
    reply_state: '',
    reply_message_id: '',
    turn_id: '',
    reply_text: '',
    reply_truncated: 'false',
  };
}

function boundedReply(full: string): { text: string; truncated: boolean } {
  if (full.length <= CLOUD_HOST_REPLY_TEXT_MAX_CHARS)
    return { text: full, truncated: false };
  const suffix = `\n\n[truncated ${full.length - CLOUD_HOST_REPLY_TEXT_MAX_CHARS} chars]`;
  return {
    text: `${full.slice(0, Math.max(0, CLOUD_HOST_REPLY_TEXT_MAX_CHARS - suffix.length))}${suffix}`,
    truncated: true,
  };
}

function replyTimeoutMessage(chatId: string, minutes: number): string {
  return `No reply from chat \`${chatId}\` within ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function stepDeadlineMessage(chatId: string): string {
  return `No reply from chat \`${chatId}\` before the step deadline`;
}

function bindingFile(
  chatId: string,
  messageId: string | null,
  turnId: string | null,
): WorkerPipelineHostFile[] {
  if (turnId === null) return [];
  return [
    {
      name: BINDING_FILE,
      text: JSON.stringify({
        chatId,
        ...(messageId === null ? {} : { messageId }),
        turnId,
      }),
    },
  ];
}

const REPLY_STATES: Readonly<
  Record<
    Exclude<CloudHostTurn['status'], 'queued' | 'running'>,
    'completed' | 'failed' | 'cancelled' | 'interrupted'
  >
> = {
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

async function waitForAgentReply(
  ports: CloudRunChatHostPorts,
  run: CloudRunChatHostRun,
  hostRequest: WorkerPipelineHostRequest,
  request: Request<'wait-for-agent-reply'>,
  signal: AbortSignal | undefined,
  options: CloudRunHostStepOptions,
): Promise<WorkerPipelineHostResult> {
  const { chat } = request;
  if (chat.kind === 'bot')
    return failure(
      'unsupported_action',
      CLOUD_ORCHESTRATOR_REFUSAL,
      emptyWaitOutputs(),
    );
  const address: CloudHostChatAddress = {
    projectId: chat.projectId,
    taskId: chat.taskId,
    chatId: chat.chatId,
  };
  const messageId = request.messageId ?? null;
  const key = cloudHostRequestKey(hostRequest.requestId);
  const { person } = await ownedCloudHostProject(ports, run, chat.projectId);
  const wait = await ports.openWait(run.executionId, key, {
    chat: address,
    messageId,
    replyDeadlineAt: ports.now() + request.replyTimeoutMinutes * 60_000,
    stepDeadlineAt: Date.parse(hostRequest.deadlineAt),
  });
  if (wait.messageId !== null || wait.turnId !== null)
    options.onWaitBound?.(hostRequest.requestId);
  if (
    wait.chat.projectId !== address.projectId ||
    wait.chat.taskId !== address.taskId ||
    wait.chat.chatId !== address.chatId ||
    wait.messageId !== messageId
  )
    return failure(
      'authorization_conflict',
      DIFFERENT_INPUTS_MESSAGE,
      emptyWaitOutputs(),
    );
  if (wait.answer !== null) return wait.answer;
  let turnId = wait.turnId;
  const outputs = (): Record<string, string> => ({
    ...emptyWaitOutputs(),
    turn_id: turnId ?? '',
  });
  const answer = (
    result: WorkerPipelineHostResult,
  ): Promise<WorkerPipelineHostResult> => {
    signal?.throwIfAborted();
    return ports.answerWait(run.executionId, key, result);
  };
  const timedOut = (message: string): Promise<WorkerPipelineHostResult> =>
    answer(
      failure(
        'reply_timed_out',
        message,
        { ...outputs(), reply_state: 'timed_out' },
        { files: bindingFile(address.chatId, messageId, turnId) },
      ),
    );
  const firstStepDeadline = Math.min(
    Date.parse(hostRequest.deadlineAt),
    wait.stepDeadlineAt ?? Number.POSITIVE_INFINITY,
  );
  const stepDeadline = firstStepDeadline - CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS;
  const replyDeadline = wait.replyDeadlineAt;
  const readBound = replyDeadline + CLOUD_HOST_REPLY_READ_MARGIN_MS;
  const root = await taskRootOf(ports, person, chat.projectId, chat.taskId);
  if (root === null)
    return answer(
      failure(
        'not_found',
        chatNotInTask(address.chatId, address.taskId),
        outputs(),
      ),
    );
  const read: CloudHostChatAddress = { ...address, taskId: root };
  let settled: (typeof REPLY_STATES)[keyof typeof REPLY_STATES] | null = null;
  let settledAt = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (turnId === null) {
      const found = await ports.turn(
        person,
        read,
        messageId === null
          ? { kind: 'current' }
          : { kind: 'message', id: messageId },
      );
      switch (found.kind) {
        case 'missing':
          return answer(
            failure(
              'not_found',
              chatNotInTask(address.chatId, address.taskId),
              outputs(),
            ),
          );
        case 'unsupported':
          return answer(
            failure(
              'target_not_ready',
              `Chat \`${address.chatId}\` can't be waited on from a cloud run`,
              outputs(),
            ),
          );
        case 'none':
          if (messageId !== null)
            return answer(
              failure(
                'not_found',
                `Message \`${messageId}\` isn't in chat \`${address.chatId}\`. Pass message_id from send-agent-message.`,
                outputs(),
              ),
            );
          return answer({
            status: 'success',
            outputs: { ...outputs(), reply_state: 'none' },
          });
        case 'pending':
          break;
        case 'turn':
          if (found.turn.status === 'cancelled' && !found.turn.started)
            return answer({
              status: 'success',
              outputs: { ...outputs(), reply_state: 'cancelled' },
            });
          if (found.turn.status !== 'queued') {
            turnId = await ports.pinWait(
              run.executionId,
              key,
              found.turn.turnId,
            );
            options.onWaitBound?.(hostRequest.requestId);
          }
      }
    }
    if (turnId !== null && settled === null) {
      const bound = await ports.turn(person, read, {
        kind: 'turn',
        turnId,
      });
      if (bound.kind === 'missing')
        return answer(
          failure(
            'not_found',
            chatNotInTask(address.chatId, address.taskId),
            outputs(),
          ),
        );
      if (
        bound.kind === 'turn' &&
        bound.turn.status !== 'queued' &&
        bound.turn.status !== 'running'
      ) {
        settled = REPLY_STATES[bound.turn.status];
        settledAt = bound.turn.endedAt ?? ports.now();
      }
    }
    if (
      settled !== null &&
      (settledAt > replyDeadline || settledAt > firstStepDeadline)
    )
      return timedOut(
        firstStepDeadline < replyDeadline
          ? stepDeadlineMessage(address.chatId)
          : replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
      );
    if (turnId !== null && settled === 'failed')
      return answer(
        failure(
          'turn_failed',
          TURN_FAILED_MESSAGE,
          { ...outputs(), reply_state: 'failed' },
          { files: bindingFile(address.chatId, messageId, turnId) },
        ),
      );
    if (turnId !== null && settled !== null) {
      const reply = await ports.turnReply(person, read, turnId);
      const files = bindingFile(address.chatId, messageId, turnId);
      if (reply.kind === 'missing')
        return answer(
          failure(
            'not_found',
            chatNotInTask(address.chatId, address.taskId),
            outputs(),
          ),
        );
      if (reply.kind === 'no_reply')
        return answer({
          status: 'success',
          outputs: { ...outputs(), reply_state: settled },
          files,
        });
      if (reply.kind === 'reply') {
        const bounded = boundedReply(reply.text);
        return answer({
          status: 'success',
          outputs: {
            ...outputs(),
            reply_state: settled,
            reply_message_id: reply.messageId,
            reply_text: bounded.text,
            reply_truncated: String(bounded.truncated),
          },
          files: [
            ...files,
            {
              output: 'reply_file',
              name: REPLY_FILE,
              text: reply.text.slice(0, CLOUD_HOST_REPLY_FILE_MAX_CHARS),
            },
          ],
        });
      }
      if (ports.now() >= readBound)
        return timedOut(
          replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
        );
    } else if (ports.now() >= replyDeadline)
      return timedOut(
        replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
      );
    if (ports.now() + CLOUD_HOST_REPLY_POLL_MS > stepDeadline)
      return timedOut(
        stepDeadline < replyDeadline
          ? stepDeadlineMessage(address.chatId)
          : replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
      );
    signal?.throwIfAborted();
    await ports.sleep(CLOUD_HOST_REPLY_POLL_MS);
  }
}

function checked(result: WorkerPipelineHostResult): WorkerPipelineHostResult {
  if (!WorkerPipelineHostResultSchema.safeParse(result).success)
    throw new Error('The cloud host step answered an invalid result.');
  return result;
}

function onceAction(
  ports: CloudRunChatHostPorts,
  run: CloudRunChatHostRun,
  emptyOutputs: () => Record<string, string>,
  answer: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal | undefined,
  ) => Promise<WorkerPipelineHostResult>,
): CloudHostAction {
  return (request, signal) =>
    ports.once(
      run.executionId,
      cloudHostRequestKey(request.requestId),
      request.request,
      async () => {
        try {
          return checked(await answer(request, signal));
        } catch (error) {
          if (!(error instanceof CloudHostRefusal)) throw error;
          return checked(
            failure(error.failureReason, error.message, emptyOutputs()),
          );
        }
      },
    );
}

async function githubPublishReview(
  run: CloudRunChatHostRun,
  request: WorkerPipelineHostRequest,
  action: Request<'github-publish-review'>,
  publish: CloudRunReviewPublisher,
): Promise<WorkerPipelineHostResult> {
  const result: ReviewPublishResult =
    run.person === null || run.owner === null
      ? run.person === null
        ? { status: 'unavailable', reason: 'not_signed_in' }
        : { status: 'unavailable', reason: 'no_org_connection' }
      : await publish({
          actor: { userId: run.person.userId },
          runOwner: run.owner,
          pr: action.pr,
          reviewedHead: action.reviewedHead,
          reviewedUncommitted: action.reviewedUncommitted,
          payload: action.payload,
          approvalFacts: action.approvalFacts,
          executionRef: run.executionId,
          idempotencyKey: request.requestId,
        });
  return { status: 'success', outputs: publishReviewOutputs(result) };
}

export type CloudRunReviewPublisher = (
  input: Parameters<typeof publishReview>[0],
) => Promise<ReviewPublishResult>;

export interface CloudRunHostStepOptions {
  readonly onWaitBound?: (requestId: string) => void;
  readonly delegatedChildren?: CloudRunDelegatedChildPorts;
  readonly checkpointing?: () => boolean;
  readonly publishReview?: CloudRunReviewPublisher;
}

export function cloudRunHostStepActions(
  run: CloudRunChatHostRun,
  ports: CloudRunChatHostPorts,
  options: CloudRunHostStepOptions = {},
): Readonly<
  Record<
    | 'create-worktree'
    | 'move-to-group'
    | 'create-project-entry'
    | 'create-bot-entry'
    | 'send-agent-message'
    | 'wait-for-agent-reply'
    | 'github-publish-review'
    | 'run-pipeline',
    CloudHostAction
  >
> {
  return {
    ...cloudRunHostActions(run, ports),
    'create-project-entry': onceAction(
      ports,
      run,
      emptyEntryOutputs,
      async (request, signal) => {
        const action = request.request;
        if (action.action !== 'create-project-entry')
          throw new Error('Not a create-project-entry request.');
        return createProjectEntry(ports, run, request, action, signal);
      },
    ),
    'create-bot-entry': (request) => {
      const refuse = CLOUD_HOST_ACTIONS['create-bot-entry'];
      if (refuse === undefined) throw new Error('No Orchestrator refusal.');
      return refuse(request);
    },
    'send-agent-message': onceAction(
      ports,
      run,
      emptySendOutputs,
      async (request, signal) => {
        const action = request.request;
        if (action.action !== 'send-agent-message')
          throw new Error('Not a send-agent-message request.');
        return sendAgentMessage(ports, run, request, action, signal);
      },
    ),
    'github-publish-review': onceAction(
      ports,
      run,
      emptyPublishReviewOutputs,
      async (request) => {
        const action = request.request;
        if (action.action !== 'github-publish-review')
          throw new Error('Not a github-publish-review request.');
        return githubPublishReview(
          run,
          request,
          action,
          options.publishReview ?? publishReview,
        );
      },
    ),
    'run-pipeline': cloudRunDelegatedChildAction(
      run,
      options.delegatedChildren ?? PRISMA_CLOUD_RUN_DELEGATED_CHILD_PORTS,
      options.checkpointing === undefined
        ? {}
        : { checkpointing: options.checkpointing },
    ),
    'wait-for-agent-reply': async (request, signal) => {
      const action = request.request;
      if (action.action !== 'wait-for-agent-reply')
        throw new Error('Not a wait-for-agent-reply request.');
      try {
        return checked(
          await waitForAgentReply(ports, run, request, action, signal, options),
        );
      } catch (error) {
        if (!(error instanceof CloudHostRefusal)) throw error;
        return checked(
          failure(error.failureReason, error.message, emptyWaitOutputs()),
        );
      }
    },
  };
}
