import {
  listCloudChatInteractions,
  respondToCloudChatInteraction,
} from '@/lib/cloud/cloud-chat-interactions';
import type { CloudInteractionAnswer } from '@/lib/cloud/agent-interaction-wire';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { creditCeilingRefusal } from '../../limits/connection-limits';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import {
  hostTaskChatRespondResultSchema,
  type HostTaskChatRespondInput,
  type HostTaskChatRespondResult,
} from '../../host-wire/task-chat';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { resolveCloudTaskChat } from './task-identities';
import {
  authorizeManagedWriteProject,
  parseManagedWriteScope,
  readManagedWriteReceipt,
} from './lifecycle-write';
import { managedWriteReceipt } from './write-receipt';
import { cloudQuestionId } from './chat-question';
import { releaseRemoteWriteClaim } from '../remote/remote-write';

const TOOL_NAME = 'task_chat_respond';

type AnswerResolution =
  | {
      ok: true;
      interactionId: string;
      answer: Extract<CloudInteractionAnswer, { kind: 'answer' }>;
    }
  | { ok: false; error: ToolError };

type ResolvedChat = Extract<
  Awaited<ReturnType<typeof resolveCloudTaskChat>>,
  { ok: true }
>;

function unavailable(): ToolError {
  return toolError('unavailable', 'The question could not be answered.', {
    keyedMutation: true,
  });
}

function argumentsHash(input: HostTaskChatRespondInput): string {
  return cloudWriteArgumentsHash({
    host: input.host,
    taskId: input.taskId,
    chatId: input.chatId,
    questionId: input.questionId,
    selectedOptionIndexes: input.selectedOptionIndexes,
    freeformText: input.freeformText,
  });
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskChatRespondResult> {
  const parsed = hostTaskChatRespondResultSchema.safeParse(result);
  return parsed.success
    ? { ok: true, output: parsed.data, text: 'Answered the question.' }
    : { ok: false, error: unavailable() };
}

async function authorizeStoredResult(
  result: unknown,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatRespondResult>> {
  const saved = storedResult(result);
  if (!saved.ok) return saved;
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) return { ok: false, error: unavailable() };
  const authorized = await authorizeManagedWriteProject(context, projectId);
  return authorized.ok ? saved : authorized;
}

type ReceiptInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pending';
      readonly scope: ReturnType<typeof parseManagedWriteScope>;
    }
  | {
      readonly kind: 'return';
      readonly outcome: ToolServiceOutcome<HostTaskChatRespondResult>;
    };

async function inspectReceipt(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
): Promise<ReceiptInspection> {
  let row: Awaited<ReturnType<typeof readManagedWriteReceipt>>;
  try {
    row = await readManagedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
    });
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  if (row === null) return { kind: 'none' };
  if (row.argumentsHash !== argumentsHash(input)) {
    return {
      kind: 'return',
      outcome: {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different answer.',
        ),
      },
    };
  }
  if (row.status === 'PENDING') {
    const scope = parseManagedWriteScope(row.resultJson, TOOL_NAME);
    if (
      scope === null ||
      scope.taskId !== input.taskId ||
      scope.chatId !== input.chatId
    ) {
      return { kind: 'pending', scope: null };
    }
    try {
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      return authorized.ok
        ? { kind: 'pending', scope }
        : { kind: 'return', outcome: authorized };
    } catch {
      return { kind: 'return', outcome: { ok: false, error: unavailable() } };
    }
  }
  return {
    kind: 'return',
    outcome: await authorizeStoredResult(row.resultJson, context),
  };
}

function responseUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The earlier answer may have been accepted. Read the chat before retrying with the same key.',
  );
}

async function resolveAnswer(
  input: HostTaskChatRespondInput,
  target: ResolvedChat,
): Promise<AnswerResolution> {
  const interaction = (await listCloudChatInteractions(target.chat)).find(
    (candidate) =>
      cloudQuestionId(input.chatId, candidate.id) === input.questionId,
  );
  if (interaction === undefined) {
    return {
      ok: false,
      error: toolError('not_found', 'This question was not found.'),
    };
  }
  if (interaction.kind !== 'question') {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Tool approvals cannot be answered with this tool.',
      ),
    };
  }
  if (interaction.questions.length !== 1) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'This question requires several answers. Answer it in the chat.',
      ),
    };
  }
  const question = interaction.questions[0];
  if (question === undefined) {
    return {
      ok: false,
      error: toolError('not_found', 'This question was not found.'),
    };
  }
  const selectedOptions: string[] = [];
  for (const index of input.selectedOptionIndexes) {
    const label = question.options[index];
    if (label === undefined || selectedOptions.includes(label)) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The selected answer is not valid.',
        ),
      };
    }
    selectedOptions.push(label);
  }
  const freeform = input.freeformText?.trim();
  if (
    (selectedOptions.length > 1 && !question.multiSelect) ||
    (freeform && question.allowOther === false) ||
    (selectedOptions.length === 0 && !freeform)
  ) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'The selected answer is not valid.'),
    };
  }
  return {
    ok: true,
    interactionId: interaction.id,
    answer: {
      kind: 'answer',
      answers: [
        {
          questionId: question.id ?? '0',
          question: question.question,
          selectedOptions,
          ...(freeform ? { freeformText: freeform } : {}),
        },
      ],
    },
  };
}

async function run(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatRespondResult>> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') return inspection.outcome;
  if (inspection.kind === 'pending' && inspection.scope === null) {
    return { ok: false, error: unavailable() };
  }

  let claimToken: string | undefined;
  let resumedClaim = false;
  let dispatchStarted = false;
  let answered = false;
  const releaseClaim = async () => {
    if (claimToken === undefined) return;
    if (resumedClaim) {
      await releaseRemoteWriteClaim(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
      }).catch(() => undefined);
    } else {
      await abandonCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
      }).catch(() => undefined);
    }
  };
  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      argumentsHash: argumentsHash(input),
    });
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different answer.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      return await authorizeStoredResult(claim.result, context);
    }
    if (claim.kind === 'in_progress') {
      const latest =
        inspection.kind === 'pending'
          ? inspection
          : await inspectReceipt(input, context);
      if (latest.kind === 'return') return latest.outcome;
      if (latest.kind !== 'pending' || latest.scope === null) {
        return { ok: false, error: unavailable() };
      }
      return {
        ok: false,
        error: toolError(
          'host_in_progress',
          'This answer is still being processed. Retry with the same key.',
          { details: { task_id: input.taskId } },
        ),
      };
    }
    claimToken = claim.claimToken;
    resumedClaim = claim.kind === 'resume';
    if (resumedClaim) {
      let progress: unknown | null;
      try {
        progress = await readCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        await releaseClaim();
        return { ok: false, error: responseUnknown() };
      }
      const scope = parseManagedWriteScope(progress, TOOL_NAME);
      if (
        scope === null ||
        scope.taskId !== input.taskId ||
        scope.chatId !== input.chatId
      ) {
        await releaseClaim();
        return { ok: false, error: responseUnknown() };
      }
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      if (!authorized.ok) {
        await releaseClaim();
        return authorized;
      }
    }
    const target = await resolveCloudTaskChat(context, input, {
      mode: 'write',
      ...(resumedClaim ? { includeArchived: true } : {}),
    });
    if (!target.ok) {
      if (resumedClaim) {
        await releaseClaim();
        return { ok: false, error: responseUnknown() };
      }
      await releaseClaim();
      return target;
    }
    const answer = await resolveAnswer(input, target);
    if (!answer.ok) {
      if (resumedClaim) {
        await releaseClaim();
        return { ok: false, error: responseUnknown() };
      }
      await releaseClaim();
      return answer;
    }
    const ceilingRefusal = creditCeilingRefusal(context);
    if (ceilingRefusal !== null) {
      await releaseClaim();
      return { ok: false, error: ceilingRefusal };
    }
    if (!resumedClaim) {
      try {
        await writeCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
          progress: {
            operation: TOOL_NAME,
            projectId: target.workspace.externalId,
            taskId: input.taskId,
            chatId: input.chatId,
          },
        });
      } catch {
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
    }
    dispatchStarted = true;
    const result = await respondToCloudChatInteraction(
      target.chat,
      answer.interactionId,
      answer.answer,
      context.user.id,
    );
    if (result.kind !== 'answered') {
      dispatchStarted = false;
      if (resumedClaim) {
        await releaseClaim();
        return { ok: false, error: responseUnknown() };
      }
      await releaseClaim();
      return {
        ok: false,
        error: toolError(
          result.kind === 'not-found'
            ? 'not_found'
            : result.kind === 'invalid'
              ? 'invalid_argument'
              : 'failed_precondition',
          result.kind === 'already-resolved'
            ? 'This question was already answered.'
            : 'This question could not accept that answer.',
        ),
      };
    }
    answered = true;
    const output: HostTaskChatRespondResult = {
      host: 'linux-managed',
      receipt: managedWriteReceipt(context, {
        operation: TOOL_NAME,
        operationKey: input.idempotencyKey,
        projectId: target.workspace.externalId,
        taskId: input.taskId,
        chatId: input.chatId,
      }),
    };
    try {
      const saved = await completeCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
        result: output,
      });
      return storedResult(saved);
    } catch {
      // The service accepted the answer. A receipt-storage failure cannot
      // turn that known outcome into an unknown dispatch.
      return storedResult(output);
    }
  } catch {
    if (claimToken !== undefined && !dispatchStarted) {
      await releaseClaim();
      return { ok: false, error: unavailable() };
    }
    if (claimToken !== undefined && !answered) {
      // A service/network error may have answered the question. Keep its
      // claim pending; retries must not claim a proved no-effect outcome.
      return {
        ok: false,
        error: toolError(
          'host_outcome_unknown',
          'The answer may have been accepted. Read the chat before retrying with the same key.',
        ),
      };
    }
    return { ok: false, error: unavailable() };
  }
}

export const managedTaskChatRespondRoute: ManagedHostRoute<
  HostTaskChatRespondInput,
  HostTaskChatRespondResult
> = {
  managed: run,
  managedPrepare: async (input, context) => {
    try {
      const inspection = await inspectReceipt(input, context);
      if (inspection.kind === 'return') {
        if (!inspection.outcome.ok) {
          return { ok: false, error: inspection.outcome.error };
        }
        return {
          ok: true,
          resolvedTargets: [{ resourceKind: 'task_chat', displayName: 'Chat' }],
        };
      }
      if (inspection.kind === 'pending') {
        return inspection.scope === null
          ? { ok: false, error: unavailable() }
          : {
              ok: true,
              resolvedTargets: [
                { resourceKind: 'task_chat', displayName: 'Chat' },
              ],
            };
      }
      const ceilingRefusal = creditCeilingRefusal(context);
      if (ceilingRefusal !== null) return { ok: false, error: ceilingRefusal };
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
      });
      if (!target.ok) return target;
      return {
        ok: true,
        resolvedTargets: [{ resourceKind: 'task_chat', displayName: 'Chat' }],
      };
    } catch {
      return { ok: false, error: unavailable() };
    }
  },
  managedReconcile: async (input, context) => {
    try {
      const inspection = await inspectReceipt(input, context);
      if (inspection.kind === 'return') {
        return inspection.outcome.ok
          ? toolSuccessResult(
              inspection.outcome.output,
              inspection.outcome.text,
            )
          : toolErrorResult(inspection.outcome.error);
      }
      if (inspection.kind === 'pending') {
        return inspection.scope === null
          ? toolErrorResult(unavailable())
          : null;
      }
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
      });
      if (!target.ok) return toolErrorResult(target.error);
      return null;
    } catch {
      return toolErrorResult(unavailable());
    }
  },
};
