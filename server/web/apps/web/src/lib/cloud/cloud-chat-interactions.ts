/**
 * Questions and tool approvals a cloud chat's agent waits on (CAN-4162).
 * Core holds each as an agent session interaction (REG-3105) and owns its
 * lifecycle: the first answer wins, later ones get 409, and a timeout or a
 * cancellation settles it without running the tool. Core trusts its caller,
 * so the route authorizes the user and this module only ever answers an
 * interaction of the chat's own session, building Core's payload itself from
 * the stored request.
 */
import { z } from 'zod';
import {
  approvalFileChangeForClaudeTool,
  type ApprovalRequestDetails,
} from '@canopy/protocol/approvals';
import type { RemoteControlAskUserQuestion } from '@canopy/protocol/remote-control/shell';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import {
  INTERACTION_ALREADY_RESOLVED,
  parseSecretRequestPayload,
  type CloudChatInteraction,
  type CloudInteractionAnswer,
  type CoreAgentSessionInteraction,
} from './agent-interaction-wire';
import type { OwnedChat } from './cloud-service';
import { cloudAccountForMcpServer } from '@/lib/capabilities/account-mcp-server-naming';
import { listConnectionStatuses } from '@/lib/mcp-connections/service';

const logger = loggerFor('cloud/chat-interactions');

type ChatSession = Pick<
  OwnedChat,
  'chatId' | 'accountId' | 'coreAgentSessionId'
> &
  Partial<Pick<OwnedChat, 'userId'>>;

/** Harness `askUserQuestions` input (REG-3105). */
const harnessQuestionsSchema = z.object({
  allowPartialAnswers: z.boolean().optional(),
  questions: z
    .array(
      z.object({
        id: z.string().min(1),
        question: z.string(),
        header: z.string().optional(),
        options: z.array(
          z.object({
            id: z.string().min(1),
            label: z.string(),
            description: z.string().optional(),
          }),
        ),
        allowMultiple: z.boolean().optional(),
        allowFreeForm: z.boolean().optional(),
        // REG-3133: desktop's typed controls; absent on built-in questions.
        control: z
          .enum(['buttons', 'select', 'text', 'textarea', 'number', 'date'])
          .optional(),
        required: z.boolean().optional(),
        placeholder: z.string().optional(),
      }),
    )
    .min(1),
});

/** Tool-loop `ask_user_question` input, wrapped as `{ args }`. */
const toolLoopQuestionsSchema = z.object({
  args: z.object({
    questions: z
      .array(
        z.object({
          question: z.string(),
          header: z.string().optional(),
          options: z.array(
            z.object({ label: z.string(), description: z.string().optional() }),
          ),
          multiSelect: z.boolean().optional(),
        }),
      )
      .min(1),
  }),
});

type ParsedQuestions =
  | {
      readonly harness: true;
      readonly allowPartialAnswers: boolean;
      readonly questions: z.infer<typeof harnessQuestionsSchema>['questions'];
    }
  | {
      readonly harness: false;
      readonly questions: z.infer<
        typeof toolLoopQuestionsSchema
      >['args']['questions'];
    };

function isHarness(interaction: CoreAgentSessionInteraction): boolean {
  return interaction.runnerInteractionKey.startsWith('harness:');
}

function parseQuestions(
  interaction: CoreAgentSessionInteraction,
): ParsedQuestions | undefined {
  if (isHarness(interaction)) {
    const parsed = harnessQuestionsSchema.safeParse(interaction.requestPayload);
    return parsed.success
      ? {
          harness: true,
          allowPartialAnswers: parsed.data.allowPartialAnswers ?? false,
          questions: parsed.data.questions,
        }
      : undefined;
  }
  const parsed = toolLoopQuestionsSchema.safeParse(interaction.requestPayload);
  return parsed.success
    ? { harness: false, questions: parsed.data.args.questions }
    : undefined;
}

function presentQuestions(
  parsed: ParsedQuestions,
): RemoteControlAskUserQuestion[] {
  if (parsed.harness) {
    return parsed.questions.map((question) => ({
      id: question.id,
      ...(question.header ? { header: question.header } : {}),
      question: question.question,
      options: question.options.map((option) => option.label),
      optionDescriptions: question.options.map(
        (option) => option.description ?? '',
      ),
      multiSelect: question.allowMultiple ?? false,
      allowOther: question.allowFreeForm ?? false,
      ...(question.control ? { control: question.control } : {}),
      ...(question.required !== undefined
        ? { required: question.required }
        : {}),
      ...(question.placeholder !== undefined
        ? { placeholder: question.placeholder }
        : {}),
    }));
  }
  // Tool-loop questions carry no ids; their answers are keyed by text.
  return parsed.questions.map((question, index) => ({
    id: String(index),
    ...(question.header ? { header: question.header } : {}),
    question: question.question,
    options: question.options.map((option) => option.label),
    optionDescriptions: question.options.map(
      (option) => option.description ?? '',
    ),
    multiSelect: question.multiSelect ?? false,
    allowOther: true,
  }));
}

/** The approved tool call's input: harness `{ input }`, tool-loop `{ args }`. */
function approvalInput(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null) return payload;
  if ('input' in payload) return payload.input;
  if ('args' in payload) return payload.args;
  return payload;
}

function approvalText(interaction: CoreAgentSessionInteraction): string {
  return (
    JSON.stringify(approvalInput(interaction.requestPayload), null, 2) ?? ''
  );
}

/**
 * What the approval card shows for a Claude Code tool call: the command, the
 * file and its proposed change, the MCP tool, or the site, as the desktop
 * adapter presents them, and the input as text otherwise.
 */
function approvalDetails(
  toolName: string,
  interaction: CoreAgentSessionInteraction,
): ApprovalRequestDetails {
  const input = approvalInput(interaction.requestPayload);
  const record: Record<string, unknown> =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? { ...input }
      : {};
  if (
    (toolName === 'Bash' || toolName === 'Monitor') &&
    typeof record.command === 'string'
  )
    return { kind: 'command', command: record.command };
  const path =
    toolName === 'NotebookEdit'
      ? record.notebook_path
      : toolName === 'Edit' || toolName === 'Write'
        ? record.file_path
        : undefined;
  if (typeof path === 'string') {
    const change = approvalFileChangeForClaudeTool(toolName, record);
    return { kind: 'file-write', path, ...(change ? { change } : {}) };
  }
  if (
    toolName === 'WebFetch' &&
    typeof record.url === 'string' &&
    URL.canParse(record.url)
  )
    return { kind: 'network', host: new URL(record.url).hostname };
  // Read targets show as the agent named them: the cloud has no worktree
  // root to project a relative path against, nor a cwd for a missing `path`.
  const readPath =
    toolName === 'Read'
      ? record.file_path
      : toolName === 'NotebookRead'
        ? record.notebook_path
        : toolName === 'Grep' || toolName === 'Glob'
          ? record.path
          : undefined;
  if (typeof readPath === 'string') {
    const pattern =
      typeof record.pattern === 'string' ? record.pattern : undefined;
    const inputSummary =
      pattern &&
      toolName === 'Grep' &&
      typeof record.glob === 'string' &&
      record.glob
        ? `${pattern} in ${record.glob}`
        : pattern;
    return {
      kind: 'tool',
      toolName,
      path: readPath,
      ...(inputSummary ? { inputSummary } : {}),
    };
  }
  const text = approvalText(interaction);
  // `mcp__<server>__<tool>`; a second separator is ambiguous, so it stays a tool.
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp?.[1] && mcp[2] && !mcp[2].includes('__'))
    return {
      kind: 'mcp',
      server: mcp[1],
      tool: mcp[2],
      ...(text ? { paramsDisplay: text } : {}),
    };
  return { kind: 'tool', toolName, ...(text ? { inputSummary: text } : {}) };
}

/**
 * Names the account each MCP approval acts as when the chat's owner holds
 * several accounts of its connector (CAN-6228), by the config digest its
 * server name ends with, under the account's current name. Display only;
 * read only when an MCP approval is pending, and an unreadable list leaves
 * the server name.
 */
async function withMcpServerAccounts(
  chat: ChatSession,
  details: readonly ApprovalRequestDetails[],
): Promise<(details: ApprovalRequestDetails) => ApprovalRequestDetails> {
  const unchanged = (value: ApprovalRequestDetails): ApprovalRequestDetails =>
    value;
  if (
    chat.userId === undefined ||
    !details.some((value) => value.kind === 'mcp')
  )
    return unchanged;
  let connections: Awaited<ReturnType<typeof listConnectionStatuses>>;
  try {
    connections = await listConnectionStatuses(chat.userId);
  } catch (error) {
    logger.warn('cloud chat approval accounts unavailable', {
      chatId: chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return unchanged;
  }
  return (value) => {
    if (value.kind !== 'mcp') return value;
    const account = cloudAccountForMcpServer(value.server, connections);
    return account
      ? { ...value, connector: account.connector, account: account.account }
      : value;
  };
}

function present(
  interaction: CoreAgentSessionInteraction,
): CloudChatInteraction | undefined {
  if (interaction.type === 'SECRET_REQUEST') {
    // Names, labels and the reason only: Core's request never holds a value.
    const request = parseSecretRequestPayload(interaction.requestPayload);
    return request === undefined
      ? undefined
      : {
          kind: 'secret_request',
          id: interaction.id,
          toolCallId: interaction.toolCallId,
          reason: request.reason,
          secrets: request.secrets,
        };
  }
  if (interaction.type === 'APPROVAL_REQUEST') {
    const toolName = interaction.toolName ?? 'tool';
    return {
      kind: 'approval',
      id: interaction.id,
      toolCallId: interaction.toolCallId,
      toolName,
      // The session names no provider, so the title names none either.
      title: `Agent wants to use ${toolName}`,
      details: approvalDetails(toolName, interaction),
      explainable: isHarness(interaction),
    };
  }
  const parsed = parseQuestions(interaction);
  if (!parsed) return undefined;
  return {
    kind: 'question',
    id: interaction.id,
    toolCallId: interaction.toolCallId,
    questions: presentQuestions(parsed),
  };
}

/** The chat session's pending questions, approvals and secret requests, oldest first. */
export async function listCloudChatInteractions(
  chat: ChatSession,
): Promise<CloudChatInteraction[]> {
  if (chat.coreAgentSessionId === '') return [];
  const pending = await getCoreFacade().listAgentSessionInteractions(
    chat.accountId,
    chat.coreAgentSessionId,
    'PENDING',
  );
  const presented: CloudChatInteraction[] = [];
  // Core lists newest first.
  for (const interaction of [...pending].reverse()) {
    const shown = present(interaction);
    // Core never defers a secret request, so its card keeps its shape.
    if (shown)
      presented.push(
        shown.kind === 'secret_request'
          ? shown
          : { ...shown, deferredAt: interaction.deferredAt ?? null },
      );
    else
      logger.warn('cloud chat interaction has an unknown request shape', {
        chatId: chat.chatId,
        interactionId: interaction.id,
      });
  }
  const named = await withMcpServerAccounts(
    chat,
    presented.flatMap((shown) =>
      shown.kind === 'approval' ? [shown.details] : [],
    ),
  );
  return presented.map((shown) =>
    shown.kind === 'approval'
      ? { ...shown, details: named(shown.details) }
      : shown,
  );
}

/** A tool approval of the chat session in any state. */
export interface CloudChatApproval {
  readonly id: string;
  readonly status: CoreAgentSessionInteraction['status'];
  readonly createdAt: string;
  readonly toolName: string;
  /** The tool call's input as JSON text. */
  readonly input: string;
  /** As the interactions route presents it (CAN-6092). */
  readonly toolCallId: string | null;
  readonly details: ApprovalRequestDetails;
  readonly explainable: boolean;
  /** When Core deferred it past its turn (REG-3134). */
  readonly deferredAt: string | null;
}

/** The chat session's tool approvals in every state, oldest first. */
export async function listCloudChatApprovals(
  chat: ChatSession,
): Promise<CloudChatApproval[]> {
  if (chat.coreAgentSessionId === '') return [];
  const interactions = await getCoreFacade().listAgentSessionInteractions(
    chat.accountId,
    chat.coreAgentSessionId,
  );
  // Core lists newest first.
  const approvals = interactions
    .filter((interaction) => interaction.type === 'APPROVAL_REQUEST')
    .reverse()
    .map((interaction) => {
      const toolName = interaction.toolName ?? 'tool';
      return {
        id: interaction.id,
        status: interaction.status,
        createdAt: interaction.createdAt,
        toolName,
        input: approvalText(interaction),
        toolCallId: interaction.toolCallId,
        details: approvalDetails(toolName, interaction),
        explainable: isHarness(interaction),
        deferredAt: interaction.deferredAt ?? null,
      };
    });
  const named = await withMcpServerAccounts(
    chat,
    approvals.map((approval) => approval.details),
  );
  return approvals.map((approval) => ({
    ...approval,
    details: named(approval.details),
  }));
}

export type CloudInteractionRespondResult =
  | { readonly kind: 'answered' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'already-resolved' }
  | { readonly kind: 'invalid'; readonly message: string };

class InvalidAnswer extends Error {}

function harnessAnswerPayload(
  parsed: Extract<ParsedQuestions, { harness: true }>,
  answers: Extract<CloudInteractionAnswer, { kind: 'answer' }>['answers'],
): Record<string, unknown> {
  const byId = new Map(parsed.questions.map((q) => [q.id, q]));
  // Only desktop's question tool sends these fields (REG-3133); its runner
  // reads the chosen options from their ids, so free text is the value alone.
  const typed = parsed.questions.some(
    (q) =>
      q.control !== undefined ||
      q.required !== undefined ||
      q.placeholder !== undefined,
  );
  const out: Record<string, { optionIds: string[]; freeform?: string }> = {};
  for (const answer of answers) {
    const question = byId.get(answer.questionId);
    if (!question || answer.questionId in out)
      throw new InvalidAnswer('unknown question');
    const optionIds = answer.selectedOptions.map((label) => {
      const option = question.options.find((o) => o.label === label);
      if (!option) throw new InvalidAnswer('unknown option');
      return option.id;
    });
    if (optionIds.length > 1 && !question.allowMultiple)
      throw new InvalidAnswer('one option only');
    const freeform = answer.freeformText?.trim();
    if (freeform && !question.allowFreeForm)
      throw new InvalidAnswer('free text is not allowed');
    // A skipped question is no answer, so it cannot complete the set.
    if (optionIds.length === 0 && !freeform) continue;
    // The built-in question's Claude Code bridge takes free text as the whole
    // answer, so it carries the chosen labels too.
    out[answer.questionId] = {
      optionIds,
      ...(freeform
        ? {
            freeform: typed
              ? freeform
              : [...answer.selectedOptions, freeform].join(', '),
          }
        : {}),
    };
  }
  const complete = Object.keys(out).length === parsed.questions.length;
  if (!complete && !parsed.allowPartialAnswers)
    throw new InvalidAnswer('every question needs an answer');
  return {
    action: complete ? 'answered' : 'partially-answered',
    answers: out,
  };
}

function toolLoopAnswerPayload(
  parsed: Extract<ParsedQuestions, { harness: false }>,
  answers: Extract<CloudInteractionAnswer, { kind: 'answer' }>['answers'],
): Record<string, unknown> {
  const out: Record<string, string | string[]> = {};
  for (const answer of answers) {
    const question = parsed.questions[Number(answer.questionId)];
    if (
      !question ||
      String(Number(answer.questionId)) !== answer.questionId ||
      question.question in out
    )
      throw new InvalidAnswer('unknown question');
    if (
      answer.selectedOptions.some(
        (label) => !question.options.some((o) => o.label === label),
      )
    )
      throw new InvalidAnswer('unknown option');
    const freeform = answer.freeformText?.trim();
    const values = [...answer.selectedOptions, ...(freeform ? [freeform] : [])];
    if (values.length === 0) continue;
    if (question.multiSelect) out[question.question] = values;
    // One value per question: a picked option keeps its typed note beside it.
    else if (answer.selectedOptions.length <= 1)
      out[question.question] = values.join(', ');
    else throw new InvalidAnswer('one option only');
  }
  if (Object.keys(out).length !== parsed.questions.length)
    throw new InvalidAnswer('every question needs an answer');
  return { answers: out };
}

/**
 * Why a secret request takes no question answer: its values go only over
 * `core.chat.secretRequest.submit`, never in an interaction's response, which
 * Core also refuses for it. A client that predates secret requests sends one.
 */
export const SECRET_REQUEST_ANSWER_REFUSAL =
  'Update to respond to this secret request.';

function corePayload(
  interaction: CoreAgentSessionInteraction,
  answer: CloudInteractionAnswer,
): Record<string, unknown> {
  if (interaction.type === 'SECRET_REQUEST')
    throw new InvalidAnswer(SECRET_REQUEST_ANSWER_REFUSAL);
  if (interaction.type === 'APPROVAL_REQUEST') {
    if (answer.kind !== 'approval')
      throw new InvalidAnswer('this is a tool approval');
    // Core ends a harness turn as interrupted, as Stop does (REG-3132).
    const stop = answer.interrupt ? { interrupt: true } : {};
    if (answer.interrupt && answer.approved)
      throw new InvalidAnswer('only a denial can stop the turn');
    // A tool-loop agent drops the reason and the stop, so both are refused
    // rather than lost.
    if (answer.interrupt && !isHarness(interaction))
      throw new InvalidAnswer('this approval cannot stop the turn');
    const reason = answer.reason?.trim();
    if (!reason) return { approved: answer.approved, ...stop };
    if (answer.approved)
      throw new InvalidAnswer('only a denial takes a reason');
    if (!isHarness(interaction))
      throw new InvalidAnswer('this approval takes no reason');
    return { approved: false, reason, ...stop };
  }
  if (answer.kind === 'approval') throw new InvalidAnswer('this is a question');
  const parsed = parseQuestions(interaction);
  if (!parsed) throw new InvalidAnswer('unknown question shape');
  if (answer.kind === 'dismiss')
    return parsed.harness ? { action: 'declined' } : { declined: true };
  return parsed.harness
    ? harnessAnswerPayload(parsed, answer.answers)
    : toolLoopAnswerPayload(parsed, answer.answers);
}

function decisionOf(answer: CloudInteractionAnswer): string {
  if (answer.kind === 'approval')
    return answer.approved ? 'approved' : 'denied';
  return answer.kind === 'answer' ? 'answered' : 'dismissed';
}

/**
 * Answers one interaction of the chat's own session. An id from any other
 * session is `not-found`; one that is no longer pending (answered elsewhere,
 * expired or cancelled) is `already-resolved`, which is also what a retry
 * after a lost response gets.
 */
export async function respondToCloudChatInteraction(
  chat: ChatSession,
  interactionId: string,
  answer: CloudInteractionAnswer,
  userId: number,
): Promise<CloudInteractionRespondResult> {
  if (chat.coreAgentSessionId === '') return { kind: 'not-found' };
  const facade = getCoreFacade();
  const interaction = (
    await facade.listAgentSessionInteractions(
      chat.accountId,
      chat.coreAgentSessionId,
    )
  ).find((candidate) => candidate.id === interactionId);
  if (!interaction) return { kind: 'not-found' };
  if (interaction.status !== 'PENDING') return { kind: 'already-resolved' };
  let payload: Record<string, unknown>;
  try {
    payload = corePayload(interaction, answer);
  } catch (error) {
    if (error instanceof InvalidAnswer)
      return { kind: 'invalid', message: error.message };
    throw error;
  }
  try {
    await facade.respondToAgentSessionInteraction(
      chat.accountId,
      chat.coreAgentSessionId,
      interactionId,
      payload,
    );
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status === 409 &&
      error.code === INTERACTION_ALREADY_RESOLVED
    )
      return { kind: 'already-resolved' };
    // Core refused the answer, e.g. a required question left empty (REG-3133).
    if (
      error instanceof CoreApiError &&
      error.status === 400 &&
      error.code === 'VALIDATION_FAILED'
    ) {
      const body = error.body;
      return {
        kind: 'invalid',
        message:
          typeof body === 'object' &&
          body !== null &&
          'message' in body &&
          typeof body.message === 'string'
            ? body.message
            : error.message,
      };
    }
    throw error;
  }
  // Audit identifiers and the decision only: answers and tool input can hold secrets.
  logger.info('cloud chat interaction answered', {
    userId,
    chatId: chat.chatId,
    interactionId,
    kind: interaction.type === 'APPROVAL_REQUEST' ? 'approval' : 'question',
    decision: decisionOf(answer),
  });
  return { kind: 'answered' };
}
