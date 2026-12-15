// ---------------------------------------------------------------------------
// The project and chat host steps a cloud run's web core runs (CAN-6857,
// plan CP-32): create-project-entry, send-agent-message and
// wait-for-agent-reply, settled with desktop's inputs, outputs, state and
// failure_reason codes (#6547, #6561, #6867, #6551 on CAN-5077's wire).
//
// - `create-project-entry` creates a task and its founding chat in a cloud
//   Cowork project through the web projects port (CAN-6086,
//   `dispatchWebPipelineProjectAction`). The task id is derived from the
//   request id before dispatch, so a replay finds the same task.
// - `send-agent-message` sends as the run's step (a `pipeline` sender). Its
//   thinking and fast mode apply to that message only, as desktop's per-turn
//   override applies only to a pipeline-attributed send; its attachments
//   arrive as copies (`attachmentFiles`, G6) and are uploaded to the chat
//   first. A steer the cloud can't make leaves the message queued (D7), and
//   an agent-started run can't change an existing chat's authority (D11).
//   The answer carries the `chat_send` record.
// - `wait-for-agent-reply` waits on cloud chat state: it binds the turn of
//   the message (or the chat's current turn) once, keeps that binding, the
//   reply deadline and its answer in the web core
//   (`WebCoreCloudRunHostWait`), and reads the bound turn's final message
//   by turn id. The full reply goes back as `reply.md` (`reply_file`) with
//   the binding as `binding.json`, which the runner writes into the step's
//   folder, so both stay with the execution directory. A wait that outlives
//   its runner incarnation is asked again on the next one and answers from
//   the same record.
// - `create-bot-entry`, and every step that names a `bot_id`, is refused:
//   the Orchestrator only runs in the desktop app (R4).
//
// Message text, file contents, titles and group names are user data: never
// logged and never echoed in an error.
// ---------------------------------------------------------------------------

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

/** The Orchestrator's refusal (R4), as desktop's cloud parity words it. */
export const CLOUD_ORCHESTRATOR_REFUSAL =
  'The Orchestrator only runs in the desktop app.';

/** How often a wait reads its chat again while the reply hasn't come. */
export const CLOUD_HOST_REPLY_POLL_MS = 10_000;
/**
 * How long past a reply's own deadline a settled turn's final message may
 * take to be read (desktop's `REPLY_READ_MARGIN_MINUTES`).
 */
export const CLOUD_HOST_REPLY_READ_MARGIN_MS = 2 * 60_000;
/**
 * How long before the step's deadline a wait answers that it timed out, so
 * the runner has its answer while it still waits for one.
 */
export const CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS = 10_000;
/**
 * How long a step waits before asking again while an earlier attempt (a
 * lost incarnation's) still holds its write.
 */
export const CLOUD_HOST_IN_PROGRESS_RETRY_MS = 5_000;
/** `reply_text`'s bound (`PROJECT_READ_MESSAGE_MAX_CHARS`). */
export const CLOUD_HOST_REPLY_TEXT_MAX_CHARS = 8000;
/** The longest `reply.md` one answer carries (a host file's own bound). */
export const CLOUD_HOST_REPLY_FILE_MAX_CHARS = 256 * 1024;

const REPLY_FILE = 'reply.md';
const BINDING_FILE = 'binding.json';

const DIFFERENT_INPUTS_MESSAGE = 'This step already ran with different inputs';
const AGENT_AUTHORITY_MESSAGE =
  "Agent-started pipelines can't change an existing chat's model, plan mode, approval mode, or plugins.";
const AGENT_FILE_REFERENCES_MESSAGE =
  'Agent-started pipelines can\'t send "file_references". Use "text_references" instead.';
/** Desktop's wording: no reply exists, so it names the failed turn. */
const TURN_FAILED_MESSAGE =
  "Couldn't get a reply from this chat. The agent's turn failed before a reply was sent.";
/** R11: a desktop task's files never leave it. */
const DESKTOP_FILES_MESSAGE =
  'This message attaches files from your computer. Put the text in text or text_file, attach files from the run folder with attachments, or run the workflow on This computer.';

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** One project action a step dispatches through the web projects port. */
export interface CloudHostProjectDispatch {
  readonly action: ProjectAction;
  /** The run's step, from its recorded start: the send's sender. */
  readonly caller: PipelineTrustedCaller;
  /** The step's key: what it creates and sends is named by it. */
  readonly idempotencyKey: string;
  /** The task a created Cowork task takes, chosen before dispatch. */
  readonly plannedTaskId?: string;
  /** The pipeline's display name, the title its sends show. */
  readonly pipelineName?: string;
  readonly message?: WebPipelineMessageOptions;
  /** The step's withdrawal: a send withdrawn mid-upload sends nothing. */
  readonly signal?: AbortSignal;
  /** A schedule started the run (CAN-10104). */
  readonly unattended?: boolean;
}

/** The port's answer: its receipt, or the refusal it stands for. */
export type CloudHostProjectAnswer =
  | { readonly ok: true; readonly result: unknown }
  | {
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

/** A cloud chat as a step names it. */
export interface CloudHostChatAddress {
  readonly projectId: string;
  readonly taskId: string;
  readonly chatId: string;
}

/** A turn of a cloud chat (a protocol v2 conversation turn). */
export interface CloudHostTurn {
  readonly turnId: string;
  /** The message the turn runs; a queued turn's too. */
  readonly userMessageId: string;
  readonly status:
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  /** Whether the turn ever ran; a queued turn cancelled before is not. */
  readonly started: boolean;
  /** When the turn ended (epoch ms); null while it runs, or when unknown. */
  readonly endedAt: number | null;
}

/**
 * Which turn a read finds: the turn running a message (by its message id or
 * its own id), a turn by id, or the chat's current turn (the running one,
 * else the newest that ended, never one only queued).
 */
export type CloudHostTurnSelector =
  | { readonly kind: 'message'; readonly id: string }
  | { readonly kind: 'turn'; readonly turnId: string }
  | { readonly kind: 'current' };

export type CloudHostTurnRead =
  /** The chat isn't the person's, or isn't in that task and project. */
  | { readonly kind: 'missing' }
  /** A conversation v1 chat, which keeps no turns. */
  | { readonly kind: 'unsupported' }
  /** No turn matches; a current read finds no turn at all. */
  | { readonly kind: 'none' }
  /** A current read finds only queued turns. */
  | { readonly kind: 'pending' }
  | { readonly kind: 'turn'; readonly turn: CloudHostTurn };

export type CloudHostReplyRead =
  | { readonly kind: 'missing' }
  /** Core hasn't recorded the turn's end with its messages yet. */
  | { readonly kind: 'not_settled' }
  | { readonly kind: 'no_reply' }
  | {
      readonly kind: 'reply';
      readonly messageId: string;
      readonly text: string;
    };

/** A wait as the web core keeps it (`WebCoreCloudRunHostWait`). */
export interface CloudHostWait {
  readonly chat: CloudHostChatAddress;
  readonly messageId: string | null;
  readonly turnId: string | null;
  readonly replyDeadlineAt: number;
  /**
   * The step deadline its first request carried (epoch ms): a wait asked
   * again on a later incarnation, after its run was parked, keeps it.
   */
  readonly stepDeadlineAt: number | null;
  readonly answer: WorkerPipelineHostResult | null;
}

/** What the project and chat steps do in the cloud, beside CAN-6780's. */
export interface CloudRunChatHostPorts extends CloudRunHostPorts {
  /** `dispatchWebPipelineProjectAction` as the person, keyed by the step. */
  dispatchProject(
    person: CloudHostPerson,
    dispatch: CloudHostProjectDispatch,
  ): Promise<CloudHostProjectAnswer>;
  /**
   * A live chat of the task with nothing sent to it yet, the root first, or
   * null: a send that names no chat goes there, as desktop reuses an empty
   * chat (CAN-4551).
   */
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
  /** The bound turn's final assistant message, by turn id. */
  turnReply(
    person: CloudHostPerson,
    chat: CloudHostChatAddress,
    turnId: string,
  ): Promise<CloudHostReplyRead>;
  /** The step's wait, recorded on its first request; later ones read it. */
  openWait(
    executionId: string,
    key: string,
    wait: Omit<CloudHostWait, 'turnId' | 'answer'>,
  ): Promise<CloudHostWait>;
  /** Binds the wait's turn; the first binding stands and is returned. */
  pinWait(executionId: string, key: string, turnId: string): Promise<string>;
  /** Records the wait's answer; the first answer stands and is returned. */
  answerWait(
    executionId: string,
    key: string,
    answer: WorkerPipelineHostResult,
  ): Promise<WorkerPipelineHostResult>;
}

/** The run a request belongs to, with the start facts these steps read. */
export interface CloudRunChatHostRun extends CloudRunHostRun {
  readonly pipelineId: string | null;
  readonly pipelineName: string | null;
  /**
   * The cloud chat whose agent started the run (`agentOrigin`), whose rules
   * apply to it (D11); undefined for any other run.
   */
  readonly agentOrigin?: CloudHostChatAddress;
  /** A schedule started the run (its initiator is an automation). */
  readonly automation: boolean;
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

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

/** The run's step as the projects port's trusted caller. */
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
  // The person's Personal organization is their Personal owner, as the
  // run's owner check reads it (D10): the projects port compares a
  // Personal project's owner as Personal.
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

/** A UUID named by `value`, as the projects port names what it writes. */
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

/**
 * The id the cloud names a step's task by: its root chat. A worktree's
 * task id (create-worktree's `task_id`) differs from its root chat's; a
 * Cowork task is its own root chat. Null when the person has no such task.
 */
function taskRootOf(
  ports: CloudRunChatHostPorts,
  person: CloudHostPerson,
  projectId: string,
  taskId: string,
): Promise<string | null> {
  return ports.taskItem(person, projectId, taskId);
}

/**
 * The projects port's answer to a step's write, once no earlier attempt
 * holds it. An earlier attempt whose incarnation was lost keeps its write's
 * claim a while: the step waits and asks again, so it finds that attempt's
 * receipt, never recording that it was busy. Past the step's deadline it
 * throws, so nothing is recorded and a later attempt asks again.
 */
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

/**
 * A projects port refusal as the step's typed failure, as desktop maps it;
 * an unexpected refusal throws, so it settles as a redacted host error.
 */
function mapRefusal(
  error: { readonly code: string; readonly message: string },
  notFound: string,
  outputs: Record<string, string>,
  label: string,
): WorkerPipelineHostResult {
  switch (error.code) {
    case 'not_found':
      // Worded like a missing target, so an owner boundary reveals nothing.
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

/** A port receipt's address, or a thrown error for an unreadable one. */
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

/** An accepted input receipt (`AcceptedInputReceipt`), read defensively. */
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

// ---------------------------------------------------------------------------
// create-project-entry
// ---------------------------------------------------------------------------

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
  // A withdrawn step creates nothing.
  signal?.throwIfAborted();
  if (project.kind !== 'COWORK')
    return failure(
      'unsupported_action',
      `Project \`${projectId}\` uses worktrees. Use create-worktree.`,
      outputs,
    );
  const key = cloudHostRequestKey(hostRequest.requestId);
  // Chosen before dispatch: a replay creates under the same task id, which
  // the task's founding chat shares, so it finds the task it made.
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
  // The task exists now; a step withdrawn meanwhile joins no group, and its
  // replay finds the task it made.
  signal?.throwIfAborted();
  // A group problem never fails the step (D12); creation reports its group
  // as desktop's does, without group_name.
  const itemId = await ports
    .taskItem(person, projectId, address.taskId)
    .catch(() => null);
  // Withdrawn while the task's item was looked up: no group is joined.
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

// ---------------------------------------------------------------------------
// send-agent-message
// ---------------------------------------------------------------------------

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

/**
 * The settings a cloud message takes, as its own model config, or a
 * refusal naming the first input the cloud has no equivalent for. A
 * message's own model and plugin collection are refused at preflight
 * (`host_inputs`) and again here.
 */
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

/** D11's authority inputs, as the step's settings name them. */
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

/**
 * The task's empty chat a send that names none goes to, chosen once per
 * step and recorded under its own key (`<key>:chat`), so every attempt of
 * the step sends the same action to the same chat; null for a new chat.
 */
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
  // D11: an agent-started run never changes an existing chat's authority.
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
  // R11: a desktop task's files never leave it.
  if (
    request.attachmentPathCount !== undefined ||
    request.attachmentPromptContextCount !== undefined ||
    request.fileReferenceCount !== undefined
  )
    return failure('validation_failed', DESKTOP_FILES_MESSAGE, outputs);
  // The step's own files arrive as copies (G6); a host that sent none
  // can't attach them here.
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
  // A send that names no chat goes to the task's chat that holds nothing
  // yet (the founding chat a create-project-entry made, or a person's empty
  // one) unless it asks for a new chat. The cloud applies the run's
  // settings to the message itself, so an empty chat takes them as a new
  // one would; in a run a schedule started, that is how the task keeps one
  // chat (replace_empty_chat). The choice is recorded before anything is
  // sent: once the message lands the chat is no longer empty, so a replay
  // must not choose again, or it would send another action under the same
  // key.
  const chosenChat =
    target.chatId ??
    (request.newChat === true
      ? null
      : await chosenEmptyChat(ports, run, key, request, () =>
          ports.emptyTaskChat(person, target.projectId, taskRoot),
        ));
  // A withdrawn step sends nothing.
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
  // mode: steer. The message is already accepted, so every answer below
  // keeps it (desktop's decision E).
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
  // D7: a cloud session can't steer into a running turn; the message stays
  // queued, which is not a failure.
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

// ---------------------------------------------------------------------------
// wait-for-agent-reply
// ---------------------------------------------------------------------------

function emptyWaitOutputs(): Record<string, string> {
  return {
    reply_state: '',
    reply_message_id: '',
    turn_id: '',
    reply_text: '',
    reply_truncated: 'false',
  };
}

/** The reply as `reply_text` bounds it (desktop's project read bound). */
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

/** `binding.json`, as desktop writes it once the wait binds its turn. */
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
  // The run's owner is checked on every request, so a project the person
  // lost meanwhile reads as missing (D10).
  const { person } = await ownedCloudHostProject(ports, run, chat.projectId);
  // The first request sets the reply's deadline; a replay on a later
  // incarnation keeps it.
  const wait = await ports.openWait(run.executionId, key, {
    chat: address,
    messageId,
    replyDeadlineAt: ports.now() + request.replyTimeoutMinutes * 60_000,
    stepDeadlineAt: Date.parse(hostRequest.deadlineAt),
  });
  // A wait on a message, or one whose turn is recorded, finds the same turn
  // on any later request, so its run may be parked.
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
  // A withdrawn attempt never saves an answer: a later one would replay it,
  // such as a timeout the withdrawal's late read reached (CAN-6857).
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
  // The first request's step deadline stands: a run parked and resumed asks
  // again with a later one, but its step would have timed out by then.
  const firstStepDeadline = Math.min(
    Date.parse(hostRequest.deadlineAt),
    wait.stepDeadlineAt ?? Number.POSITIVE_INFINITY,
  );
  const stepDeadline = firstStepDeadline - CLOUD_HOST_REPLY_DEADLINE_MARGIN_MS;
  const replyDeadline = wait.replyDeadlineAt;
  // The final message may take a little longer to read than the turn to end.
  const readBound = replyDeadline + CLOUD_HOST_REPLY_READ_MARGIN_MS;
  // The chat is read under the id the cloud names its task by (a
  // worktree's root chat); the step's outputs keep the task_id it was given.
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
  // When the bound turn ended: a wait asked again after its deadline still
  // answers a turn that ended in time, and times out on one that didn't.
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
            // The input left the chat before any turn ran it.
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
    // A turn that ended after the step's own deadline came too late as
    // well: the step would have timed out first, waiting live.
    if (
      settled !== null &&
      (settledAt > replyDeadline || settledAt > firstStepDeadline)
    )
      return timedOut(
        firstStepDeadline < replyDeadline
          ? stepDeadlineMessage(address.chatId)
          : replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
      );
    // A failed turn fails the wait before any reply is read, as on desktop.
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
      // Read again on each pass, as the person, so a chat they lost reads
      // as missing.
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
      // The messages haven't caught up with the turn's end: read again.
      if (ports.now() >= readBound)
        return timedOut(
          replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
        );
    } else if (ports.now() >= replyDeadline)
      return timedOut(
        replyTimeoutMessage(address.chatId, request.replyTimeoutMinutes),
      );
    // The step's own deadline, before the runner gives up on the answer.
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

// ---------------------------------------------------------------------------
// The actions
// ---------------------------------------------------------------------------

/** An answer the runner takes, or a thrown error for one it would refuse. */
function checked(result: WorkerPipelineHostResult): WorkerPipelineHostResult {
  if (!WorkerPipelineHostResultSchema.safeParse(result).success)
    throw new Error('The cloud host step answered an invalid result.');
  return result;
}

/** A step settled once under its request id, as CAN-6780's are. */
function onceAction(
  ports: CloudRunChatHostPorts,
  run: CloudRunChatHostRun,
  emptyOutputs: () => Record<string, string>,
  answer: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal | undefined,
  ) => Promise<WorkerPipelineHostResult>,
): CloudHostAction {
  // A withdrawn request's abort is thrown, so nothing is recorded for it.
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

// ---------------------------------------------------------------------------
// github-publish-review
// ---------------------------------------------------------------------------

/**
 * A packaged code review posted as the GitHub App by the web core's
 * publisher, acting as the run's person for the run's owner. The publisher
 * authorizes, decides the approval and keys its writes by the request's own
 * idempotency key. A publish result is always a successful step; a run with
 * no person answers `unavailable: not_signed_in`, so its `gh` step posts.
 */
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

/** The publisher a cloud run's review step calls; `publishReview` by default. */
export type CloudRunReviewPublisher = (
  input: Parameters<typeof publishReview>[0],
) => Promise<ReviewPublishResult>;

/** What the run's supervisor learns from the steps it settles. */
export interface CloudRunHostStepOptions {
  /**
   * A wait-for-agent-reply request's turn is now fixed: by its message, or
   * by the turn recorded on its wait. Until then a parked wait could bind a
   * later turn, so the run is not parked (CAN-6857).
   */
  readonly onWaitBound?: (requestId: string) => void;
  /**
   * Where a `run-pipeline` child on another target starts and is read
   * (CAN-6868 part 3b); the run service and records by default.
   */
  readonly delegatedChildren?: CloudRunDelegatedChildPorts;
  /**
   * Whether the run's runner is being checkpointed: a delegated child whose
   * request is withdrawn then is kept for the step that resumes.
   */
  readonly checkpointing?: () => boolean;
  /** The review publisher; `publishReview` by default. Injected in tests. */
  readonly publishReview?: CloudRunReviewPublisher;
}

/**
 * The host actions the web core runs for one cloud run: CAN-6780's
 * create-worktree and move-to-group, and the project and chat steps. A
 * wait is not settled under the request store: its own record keeps its
 * binding and answer, so a replay on a later incarnation waits on.
 */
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
    // R4: the Orchestrator only runs in the desktop app. Nothing is
    // recorded: the same refusal answers every attempt.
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
