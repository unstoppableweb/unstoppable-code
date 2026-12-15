import { taskChatRespondResultSchema } from '@canopy/protocol/portable-tasks';
import { cloudWriteArgumentsHash } from '../../cloud-write-receipts';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatRespondInput,
  HostTaskChatRespondResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  abandonConnectedChatWrite,
  claimConnectedChatWrite,
  completeConnectedChatWrite,
  connectedChatAddress,
  connectedChatOrganizationReconcile,
  connectedChatWriteInProgressError,
  connectedChatWriteReceiptId,
  connectedChatWriteStep,
  connectedChatWriteUnknownError,
  isRecord,
  nonEmptyString,
  reconcileConnectedChatWrite,
  readConnectedChatWritePreparation,
  readConnectedChatWriteStepProgress,
  releaseConnectedChatWriteClaim,
  resolveConnectedChatEntityLocalId,
  resolveConnectedChatWriteTarget,
  writeConnectedChatWritePreparation,
} from './chat-write-support';
import type { ConnectedChatWriteTarget } from './chat-write-support';
import { remoteNotFound } from './projection';
import { connectedReceipt } from './connected-receipt';
import { authorizeConnectedChatCollection } from './collection-authorization';
import { connectedOrganizationError } from './connected-organization';

const OPERATION = 'task_chat_respond';
const SUCCESS_TEXT = 'Answered the chat question.';
const QUESTION_NOT_PENDING =
  'This chat question is no longer awaiting an answer.';

type PreparedAnswer = {
  target: Record<string, string>;
  payload: Record<string, unknown>;
};

function sameStringRecord(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const entries = Object.entries(left);
  return (
    entries.length === Object.keys(right).length &&
    entries.every(([key, value]) => right[key] === value)
  );
}

function canonicalArguments(
  input: HostTaskChatRespondInput,
  remote: ResolvedRemote,
) {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    chatId: input.chatId,
    questionId: input.questionId,
    selectedOptionIndexes: [...input.selectedOptionIndexes].sort(
      (left, right) => left - right,
    ),
    freeformText: input.freeformText?.trim() || null,
  };
}

function questionRequestId(
  question: Readonly<Record<string, unknown>>,
): string | null {
  return (
    nonEmptyString(question.requestId) ??
    nonEmptyString(question.questionId) ??
    nonEmptyString(question.id)
  );
}

function buildAnswer(
  input: HostTaskChatRespondInput,
  target: ConnectedChatWriteTarget,
  requestId: string,
):
  | { ok: true; answer: PreparedAnswer }
  | { ok: false; error: ReturnType<typeof toolError> } {
  const pending = target.loaded.local.pendingQuestion;
  if (
    pending === null ||
    pending.answered === true ||
    questionRequestId(pending) !== requestId
  ) {
    return {
      ok: false,
      error: toolError('failed_precondition', QUESTION_NOT_PENDING),
    };
  }
  const address = connectedChatAddress(target.loaded);
  if (address === null) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'This question cannot be answered with this tool.',
      ),
    };
  }
  const questions = Array.isArray(pending.questions) ? pending.questions : [];
  if (questions.length > 1) {
    return {
      ok: false,
      error: toolError(
        'failed_precondition',
        'This question has several parts and cannot be answered with one response.',
      ),
    };
  }
  const first = questions[0];
  if (!isRecord(first)) {
    return {
      ok: false,
      error: toolError('failed_precondition', QUESTION_NOT_PENDING),
    };
  }
  // A computer connected for agents takes their answers to ordinary
  // questions only (the hosted profile's effect review), never a secret.
  if (first.secret === true) {
    return {
      ok: false,
      error: toolError(
        'host_unsupported',
        "Agents can't answer approvals or secret questions on a computer connected for agents. Answer it on the computer.",
      ),
    };
  }
  const prompt = nonEmptyString(first.question) ?? nonEmptyString(first.prompt);
  if (prompt === null) {
    return {
      ok: false,
      error: toolError('failed_precondition', QUESTION_NOT_PENDING),
    };
  }
  const rawOptions: unknown[] = Array.isArray(first.options)
    ? first.options
    : [];
  const optionLabels = rawOptions.map((option) =>
    typeof option === 'string'
      ? option
      : isRecord(option)
        ? nonEmptyString(option.label)
        : null,
  );
  const indexes = [...input.selectedOptionIndexes].sort(
    (left, right) => left - right,
  );
  if (first.multiSelect !== true && indexes.length > 1) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'This question accepts only one selected option.',
      ),
    };
  }
  const selectedOptions: string[] = [];
  for (const index of indexes) {
    const label = optionLabels[index];
    if (label === undefined || label === null) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'A selected option is not available for this question.',
        ),
      };
    }
    selectedOptions.push(label);
  }
  const trimmedFreeformText = input.freeformText?.trim() ?? '';
  const freeformText =
    trimmedFreeformText.length > 0 ? trimmedFreeformText : null;
  if (freeformText !== null && first.allowOther === false) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'This question does not allow a freeform answer.',
      ),
    };
  }
  if (selectedOptions.length === 0 && freeformText === null) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Select an option or provide a freeform answer.',
      ),
    };
  }
  const childQuestionId = nonEmptyString(first.id);
  const answer = {
    ...(childQuestionId === null ? {} : { questionId: childQuestionId }),
    question: prompt,
    selectedOptions,
    ...(freeformText === null ? {} : { freeformText }),
  };
  return {
    ok: true,
    answer: {
      target: address.target,
      payload: {
        ...address.payload,
        requestId,
        answers: [answer],
      },
    },
  };
}

function outputFor(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
  projectId: string,
  operationKey: string,
): HostTaskChatRespondResult {
  return taskChatRespondResultSchema.parse({
    host: input.host,
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey,
      receiptId: connectedChatWriteReceiptId(context, OPERATION, operationKey),
      projectId,
      taskId: input.taskId,
      chatId: input.chatId,
    }),
  });
}

function storedResult(value: unknown): HostTaskChatRespondResult | null {
  const parsed = taskChatRespondResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function confirmationTargets(
  target: ConnectedChatWriteTarget,
): ResolvedConfirmationTarget[] {
  const question = target.loaded.local.pendingQuestion;
  const prompt =
    question === null
      ? null
      : (nonEmptyString(question.prompt) ?? nonEmptyString(question.question));
  return [
    {
      resourceKind: 'remote_task',
      displayName: safeDisplayName(target.loaded.task.title),
    },
    {
      resourceKind: 'remote_task_chat',
      displayName: safeDisplayName(target.loaded.chat.title),
    },
    {
      resourceKind: 'remote_task_question',
      displayName: safeDisplayName(prompt ?? 'the requested question'),
    },
  ];
}

async function prepare(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const authorization = await authorizeConnectedChatCollection(
    input,
    context,
    remote,
  );
  if (!authorization.ok) return authorization;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    input.idempotencyKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return {
      ok: false,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    };
  }
  if (receipt.kind === 'completed' || receipt.kind === 'pending') {
    if (receipt.kind === 'completed' && storedResult(receipt.result) === null) {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The saved chat answer receipt could not be read.',
        ),
      };
    }
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'remote_task', displayName: 'Task' },
        { resourceKind: 'remote_task_chat', displayName: 'Chat' },
        {
          resourceKind: 'remote_task_question',
          displayName: 'the requested question',
        },
      ],
    };
  }
  const resolved = await resolveConnectedChatWriteTarget(
    context,
    remote,
    input,
  );
  if (!resolved.ok) return resolved;
  const requestId = await resolveConnectedChatEntityLocalId(
    context,
    resolved.target.remote,
    resolved.target.loaded,
    'QUESTION',
    input.questionId,
  );
  if (requestId === null) return remoteNotFound();
  const answer = buildAnswer(input, resolved.target, requestId);
  if (!answer.ok) return answer;
  return {
    ok: true,
    resolvedTargets: confirmationTargets(resolved.target),
  };
}

async function reconcile(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organizationResult = connectedChatOrganizationReconcile(input);
  if (organizationResult !== null) return organizationResult;
  const operationKey = input.idempotencyKey;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    operationKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    );
  }
  if (receipt.kind !== 'completed') return null;
  const output = storedResult(receipt.result);
  return output === null
    ? toolErrorResult(
        toolError(
          'internal_error',
          'The saved chat answer receipt could not be read.',
        ),
      )
    : toolSuccessResult(output, SUCCESS_TEXT);
}

async function releasePending(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  error: ReturnType<typeof toolError>,
) {
  try {
    await releaseConnectedChatWriteClaim(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    return { ok: false as const, error };
  } catch {
    return {
      ok: false as const,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function abandon(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<boolean> {
  try {
    await abandonConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    return true;
  } catch {
    return false;
  }
}

async function complete(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
  projectId: string,
  operationKey: string,
  claimToken: string,
): Promise<
  | { ok: true; output: HostTaskChatRespondResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const output = outputFor(input, context, projectId, operationKey);
  try {
    const result = await completeConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
      output,
    );
    const stored = storedResult(result);
    return stored === null
      ? {
          ok: false,
          error: connectedChatWriteUnknownError(
            context,
            OPERATION,
            operationKey,
          ),
        }
      : { ok: true, output: stored, text: SUCCESS_TEXT };
  } catch {
    return {
      ok: false,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function run(
  input: HostTaskChatRespondInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<
  | { ok: true; output: HostTaskChatRespondResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  const operationKey = input.idempotencyKey;
  let claimToken: string | null = null;
  let liveTarget: ConnectedChatWriteTarget | null = null;
  try {
    const hash = cloudWriteArgumentsHash(canonicalArguments(input, remote));
    const receipt = await reconcileConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      hash,
    );
    if (receipt.kind !== 'missing') {
      const authorization = await authorizeConnectedChatCollection(
        input,
        context,
        remote,
      );
      if (!authorization.ok) return authorization;
      if (receipt.kind === 'conflict') {
        return {
          ok: false,
          error: toolError(
            'idempotency_conflict',
            'This idempotency key was used for a different chat operation.',
          ),
        };
      }
      if (receipt.kind === 'completed') {
        const output = storedResult(receipt.result);
        return output === null
          ? {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            }
          : { ok: true, output, text: SUCCESS_TEXT };
      }
    } else {
      const resolved = await resolveConnectedChatWriteTarget(
        context,
        remote,
        input,
      );
      if (!resolved.ok) return resolved;
      liveTarget = resolved.target;
    }

    const claim = await claimConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      canonicalArguments(input, remote),
    );
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat operation.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      const output = storedResult(claim.result);
      return output === null
        ? {
            ok: false,
            error: connectedChatWriteUnknownError(
              context,
              OPERATION,
              operationKey,
            ),
          }
        : { ok: true, output, text: SUCCESS_TEXT };
    }
    if (claim.kind === 'in_progress') {
      return {
        ok: false,
        error: connectedChatWriteInProgressError(
          context,
          OPERATION,
          operationKey,
          input.taskId,
        ),
      };
    }
    claimToken = claim.claimToken;
    let preparation =
      claim.kind === 'resume'
        ? await readConnectedChatWritePreparation(
            context,
            OPERATION,
            operationKey,
            claimToken,
          )
        : null;
    if (
      preparation !== null &&
      (preparation.type !== 'portal.chat.answer_question' ||
        preparation.stepKey !== 'answer_question')
    ) {
      preparation = null;
    }

    let payload: Record<string, unknown> = {};
    let reconcileOnly = false;
    if (preparation !== null) {
      const savedStep = await readConnectedChatWriteStepProgress(
        context,
        OPERATION,
        operationKey,
        claimToken,
        preparation.stepKey,
      );
      if (savedStep.kind === 'invalid') {
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      if (
        savedStep.kind === 'missing' ||
        (savedStep.kind === 'saved' && savedStep.status === 'prepared')
      ) {
        const resolved = await resolveConnectedChatWriteTarget(
          context,
          remote,
          input,
        );
        if (!resolved.ok) {
          const released = await abandon(context, operationKey, claimToken);
          return {
            ok: false,
            error: released
              ? resolved.error
              : connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
          };
        }
        liveTarget = resolved.target;
        const requestId = await resolveConnectedChatEntityLocalId(
          context,
          liveTarget.remote,
          liveTarget.loaded,
          'QUESTION',
          input.questionId,
        );
        if (requestId === null) {
          const released = await abandon(context, operationKey, claimToken);
          return {
            ok: false,
            error: released
              ? toolError('failed_precondition', QUESTION_NOT_PENDING)
              : connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
          };
        }
        const answer = buildAnswer(input, liveTarget, requestId);
        if (!answer.ok) {
          const released = await abandon(context, operationKey, claimToken);
          return {
            ok: false,
            error: released
              ? answer.error
              : connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
          };
        }
        const currentAddress = connectedChatAddress(liveTarget.loaded);
        if (
          preparation.projectId !== liveTarget.loaded.task.projectId ||
          currentAddress === null ||
          !sameStringRecord(preparation.target, currentAddress.target) ||
          !sameStringRecord(preparation.target, answer.answer.target)
        ) {
          const released = await abandon(context, operationKey, claimToken);
          return {
            ok: false,
            error: released
              ? toolError(
                  'failed_precondition',
                  'The chat question could not be safely answered.',
                )
              : connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
          };
        }
        payload = answer.answer.payload;
      } else {
        // A submitted, pending, completed or failed step may have reached the
        // host. Reconcile only; an empty payload must never be submitted.
        reconcileOnly = true;
      }
    } else {
      if (liveTarget === null) {
        const resolved = await resolveConnectedChatWriteTarget(
          context,
          remote,
          input,
        );
        if (!resolved.ok) {
          return await releasePending(
            context,
            operationKey,
            claimToken,
            connectedChatWriteUnknownError(context, OPERATION, operationKey),
          );
        }
        liveTarget = resolved.target;
      }
      const requestId = await resolveConnectedChatEntityLocalId(
        context,
        liveTarget.remote,
        liveTarget.loaded,
        'QUESTION',
        input.questionId,
      );
      if (requestId === null) {
        const error = remoteNotFound().error;
        if (claim.kind === 'new') {
          const released = await abandon(context, operationKey, claimToken);
          return released
            ? { ok: false, error }
            : {
                ok: false,
                error: connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
              };
        }
        return await releasePending(context, operationKey, claimToken, error);
      }
      const answer = buildAnswer(input, liveTarget, requestId);
      if (!answer.ok) {
        if (claim.kind === 'new') {
          const released = await abandon(context, operationKey, claimToken);
          return released
            ? answer
            : {
                ok: false,
                error: connectedChatWriteUnknownError(
                  context,
                  OPERATION,
                  operationKey,
                ),
              };
        }
        return await releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
      }
      preparation = {
        projectId: liveTarget.loaded.task.projectId,
        stepKey: 'answer_question',
        type: 'portal.chat.answer_question',
        target: answer.answer.target,
      };
      payload = answer.answer.payload;
      await writeConnectedChatWritePreparation(
        context,
        OPERATION,
        operationKey,
        claimToken,
        preparation,
      );
    }
    const step = await connectedChatWriteStep(
      context,
      liveTarget?.remote ?? remote,
      {
        operation: OPERATION,
        operationKey,
        claimToken,
        stepKey: preparation.stepKey,
        type: 'portal.chat.answer_question',
        target: preparation.target,
        payload,
        deadline: new Date(Date.now() + 25_000),
        retryFailedAttempts: !reconcileOnly,
        reconcileOnly,
      },
    );
    if (step.kind === 'pending') {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        step.outcomeUnknown
          ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
          : connectedChatWriteInProgressError(
              context,
              OPERATION,
              operationKey,
              input.taskId,
            ),
      );
    }
    if (
      step.kind === 'undelivered' ||
      step.kind === 'failed' ||
      (step.kind === 'completed' &&
        isRecord(step.response) &&
        step.response.ok === false)
    ) {
      const released = await abandon(context, operationKey, claimToken);
      return {
        ok: false,
        error: released
          ? toolError(
              'failed_precondition',
              'The host could not accept the chat answer.',
            )
          : connectedChatWriteUnknownError(context, OPERATION, operationKey),
      };
    }
    return await complete(
      input,
      context,
      preparation.projectId,
      operationKey,
      claimToken,
    );
  } catch {
    return claimToken === null
      ? {
          ok: false,
          error: toolError(
            'unavailable',
            'The chat question could not be answered.',
            { keyedMutation: true },
          ),
        }
      : releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
  }
}

export const connectedTaskChatRespondRoute: ConnectedHostRoute<
  HostTaskChatRespondInput,
  HostTaskChatRespondResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
};
