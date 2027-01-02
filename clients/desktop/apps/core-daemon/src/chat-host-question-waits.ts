import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  canopyUnavailableError,
} from '@canopy/core-runtime';
import type {
  ChatTurnRunRef as Run,
  ChatTurnWaitObserver,
  CoreChatTurnRuns,
} from '@canopy/core-runtime/node/agent/turns';
import {
  planRemoteAnswer,
  type RefusedRemoteAnswer,
  remoteAnswerTurn,
} from '@canopy/core-runtime/node/chat/state/lib/remote-turn-input';
import { ChatStateRevisionConflictError } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CanopyJsonValueSchema,
  WorkerAgentTurnControlParamsSchema,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  validateQuestionControlAnswers,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell';
import type { chatStateChangedEventFromCommit } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import type { DaemonChatQuestionWaits } from './chat-host-live-turns';
import {
  alreadySettled,
  asyncAnswerRefusal,
} from './chat-host-question-refusals';
import { questionIdIsShared, REASON_QUESTION_SHARED } from './chat-host-queue';
import { daemonTurnCancelSummary } from './chat-host-turn-cancel';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PendingQuestion = NonNullable<
  ChatState['tabsFile']['pendingQuestions']
>[number];
type Question = PendingQuestion['questions'][number];
type Settle = NonNullable<DaemonChatQuestionWaits['settle']>;
type Response = Parameters<Settle>[0]['response'];
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Resolution = Parameters<ChatTurnWaitObserver['resolved']>[1]['resolution'];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface DaemonChatQuestionWaitsAdapter extends DaemonChatQuestionWaits {
  readonly observer: ChatTurnWaitObserver;
  close(): Promise<void>;
}

export const daemonQuestionOpenMutationId = (requestId: string): string =>
  `question-open:${requestId}`;

const ANSWER_SHAPE = 'Send answers keyed by question ID, or dismissed: true.';
const CONTROLS: readonly unknown[] =
  'buttons select text textarea number date'.split(' ');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = Infinity): value is string =>
  typeof value === 'string' && value.length <= max;
const isTexts = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) && value.every((item) => isText(item, max));
const isControl = (value: unknown): value is NonNullable<Question['control']> =>
  CONTROLS.includes(value);

export const QUESTION_NOT_OPEN_REASON = 'question_not_open';

export type DaemonStoredQuestion = PendingQuestion & {
  agentAnswered?: {
    readonly agentSent: ExternalAgentSender;
    readonly commandId: string;
  };
};

export function withoutDaemonQuestionFields(
  row: DaemonStoredQuestion,
): PendingQuestion {
  if (!Object.prototype.hasOwnProperty.call(row, 'agentAnswered')) return row;
  const { agentAnswered: _hostOnly, ...shown } = row;
  void _hostOnly;
  return shown;
}

type ChatStateChangedEvent = ReturnType<typeof chatStateChangedEventFromCommit>;

export function withoutDaemonQuestionFieldsInEvent(
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  const carries = event.changes.some(
    (change) =>
      change.type === 'pending_question.upserted' &&
      Object.prototype.hasOwnProperty.call(change.question, 'agentAnswered'),
  );
  if (!carries) return event;
  return {
    ...event,
    changes: event.changes.map((change) =>
      change.type === 'pending_question.upserted'
        ? { ...change, question: withoutDaemonQuestionFields(change.question) }
        : change,
    ),
  };
}

class AgentAnswerNotSaved extends Error {}

function readQuestion(value: unknown): Question | undefined {
  if (!isRecord(value) || value.secretRequest !== undefined) return undefined;
  if (value.secret !== undefined && value.secret !== false) return undefined;
  const { question, options, control, optionDescriptions } = value;
  if (!isText(question) || !isTexts(options, 1_024)) return undefined;
  const row: Question = { question, options };
  for (const key of [
    'multiSelect',
    'allowOther',
    'required',
    'keepTextOnPick',
  ] as const) {
    const flag = value[key];
    if (typeof flag === 'boolean') row[key] = flag;
    else if (flag !== undefined) return undefined;
  }
  for (const key of ['id', 'header', 'placeholder'] as const) {
    const text = value[key];
    if (text !== undefined && !isText(text)) return undefined;
    if (isText(text) && text !== '') row[key] = text;
  }
  if (isControl(control)) row.control = control;
  else if (control !== undefined) return undefined;
  if (isTexts(optionDescriptions, 4_096))
    row.optionDescriptions = optionDescriptions;
  else if (optionDescriptions !== undefined) return undefined;
  const choice = control === 'buttons' || control === 'select';
  if (row.required && choice && !options.length && row.allowOther === false)
    return undefined;
  return CanopyJsonValueSchema.safeParse(row).success ? row : undefined;
}

export function answersInStoredOrder(
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>>,
  control = true,
): NonNullable<PendingQuestion['answers']> {
  const keys = question.questions.map((item, i) => item.id ?? String(i));
  if (
    Object.keys(answers).some((key) => !keys.includes(key)) ||
    keys.some((key) => !Object.prototype.hasOwnProperty.call(answers, key))
  )
    throw canopyInvalidArgumentError(ANSWER_SHAPE);
  const ordered = question.questions.map((stored, index) => {
    const answer = answers[keys[index] ?? ''];
    if (!isRecord(answer)) throw canopyInvalidArgumentError(ANSWER_SHAPE);
    const { selectedOptions, freeformText, ...rest } = answer;
    if (
      Object.keys(rest).length > 0 ||
      !isTexts(selectedOptions, 1_024) ||
      selectedOptions.length > 64 ||
      (freeformText !== undefined && !isText(freeformText, 16_384))
    )
      throw canopyInvalidArgumentError(ANSWER_SHAPE);
    return {
      ...(stored.id ? { questionId: stored.id } : {}),
      question: stored.question,
      selectedOptions: [...selectedOptions],
      ...(isText(freeformText) ? { freeformText } : {}),
    };
  });
  if (!control) return ordered;
  const invalid = validateQuestionControlAnswers(question.questions, ordered);
  if (invalid !== undefined) throw canopyInvalidArgumentError(invalid);
  return ordered;
}

const notFound = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.question.notFound',
    message: 'The question was not found.',
    retry: { kind: 'never' },
  });
const invalidState = (
  message = 'The question is already settled.',
  reason?: typeof QUESTION_NOT_OPEN_REASON,
): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.question.invalidState',
    message,
    ...(reason && { details: { reason } }),
    retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
  });
const retryable = (message: string): CanopyOperationError =>
  canopyUnavailableError(message, { kind: 'same_request', delayMs: 1_000 });
const removal = (requestId: string, chatId: string): Mutation => ({
  type: 'pending_question.removed',
  requestId,
  chatId,
});
const rowOf = (
  current: ChatState,
  requestId: string,
  chatId: string,
): PendingQuestion | undefined =>
  current.tabsFile.pendingQuestions?.find(
    (row) => row.requestId === requestId && row.chatId === chatId,
  );

export function createDaemonChatQuestionWaits(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getTurns: () => Pick<CoreChatTurnRuns, 'answerWait'> | undefined;
  readonly admit?: <T>(scope: ScopeKey, run: () => Promise<T>) => Promise<T>;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}): DaemonChatQuestionWaitsAdapter {
  type Wait = {
    readonly id: string;
    readonly run: Run;
    owned?: boolean;
    settling?: boolean;
    sent?: string;
    dismissed?: boolean;
    closed?: Resolution;
  };
  const open = new Map<string, Wait>();
  let stopped = false;
  const scopeOf = ({ scope }: Run): ScopeKey => ({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
  });
  const write = async (
    run: Run,
    mutationId: string,
    build: (current: ChatState) => Mutation[],
    admitted = false,
  ): Promise<boolean> => {
    const transact = async (): Promise<unknown> =>
      options.getRepository()?.transactWith(scopeOf(run), build, {
        source: 'automation',
        mutationId,
        chatIds: [run.scope.chatId],
      });
    try {
      const admit = admitted ? undefined : options.admit;
      await (admit?.(scopeOf(run), transact) ?? transact());
      return true;
    } catch (error) {
      options.onError?.(error, 'chat-host:question-wait');
      return false;
    }
  };
  const held = (wait: Wait): boolean =>
    wait.sent !== undefined && (wait.closed ?? 'answered') === 'answered';
  const forget = async (wait: Wait, admitted = false): Promise<void> => {
    if (!admitted && (held(wait) || wait.settling)) return;
    const { id, run } = wait;
    wait.closed ??= 'cancelled';
    const build = (current: ChatState): Mutation[] => {
      const row = rowOf(current, id, run.scope.chatId);
      const unanswered = row && row.answeredAt === undefined;
      return unanswered ? [removal(id, run.scope.chatId)] : [];
    };
    const mutationId = `question-close:${id}`;
    if (!wait.owned || (await write(run, mutationId, build, admitted)))
      if (open.get(id) === wait) open.delete(id);
  };
  const control = async (
    run: Run,
    waitId: string,
    response: Response,
    key = `question:${waitId}:${response.kind}`,
  ): Promise<'took' | 'gone' | 'failed' | 'lost'> => {
    try {
      const dispatched = options
        .getTurns()
        ?.answerWait(run.turnRunId, waitId, response, key);
      if (!dispatched) return 'gone';
      const { operation, result } = await dispatched;
      const outcome =
        operation.status === 'completed' && isRecord(result)
          ? result.outcome
          : undefined;
      if (outcome === 'settled') return 'took';
      const gone = operation.error?.code === 'worker.agent.runNotFound';
      if (
        operation.error?.kind === 'unavailable' ||
        (gone && response.kind === 'answer')
      )
        return 'lost';
      return outcome === 'not_open' || gone ? 'gone' : 'failed';
    } catch (error) {
      options.onError?.(error, 'chat-host:question-wait-answer');
      return 'lost';
    }
  };
  const dismiss = async (run: Run, waitId: string): Promise<void> => {
    const dismissal = { kind: 'dismiss' } as const;
    let outcome = await control(run, waitId, dismissal);
    if (outcome === 'failed' || outcome === 'lost')
      outcome = await control(run, waitId, dismissal, `question:${waitId}:re`);
    if (outcome === 'failed' || outcome === 'lost')
      options.onError?.(
        new Error(`A hidden question wait was not dismissed: ${outcome}.`),
        'chat-host:question-wait-open',
      );
  };
  const observer: ChatTurnWaitObserver = {
    opened: (run, { waitId, waitKind, question: body }) => {
      if (waitKind !== 'question') return;
      const questions = body?.questions.map(readQuestion) ?? [];
      if (stopped || !body || open.has(waitId) || !questions.every(Boolean))
        return void dismiss(run, waitId);
      const wait: Wait = { id: waitId, run };
      open.set(waitId, wait);
      const question: PendingQuestion = {
        requestId: waitId,
        chatId: run.scope.chatId,
        questions: questions.filter((item): item is Question => !!item),
        ...(body.toolUseId !== undefined && { toolUseId: body.toolUseId }),
      };
      void write(run, daemonQuestionOpenMutationId(waitId), (current) => {
        wait.owned =
          !wait.closed &&
          current.tabsFile.tabs.some(({ id }) => id === run.scope.chatId) &&
          !current.tabsFile.pendingQuestions?.some(
            ({ requestId }) => requestId === waitId,
          );
        return wait.owned
          ? [{ type: 'pending_question.upserted', question }]
          : [];
      }).then((wrote) => {
        if ((wrote && wait.owned) || wait.closed) return;
        if (wrote) open.delete(waitId);
        void dismiss(run, waitId);
      });
    },
    resolved: (run, { waitId, resolution }) => {
      const wait = open.get(waitId);
      if (wait?.run.turnRunId !== run.turnRunId) return;
      wait.closed = resolution;
      if (!wait.settling) void forget(wait);
    },
  };
  type AnswerMark = {
    readonly setBy: string;
    readonly before: RefusedRemoteAnswer['before'];
    readonly users: Set<string>;
    kept?: boolean;
  };
  const answerMarks = new Map<string, AnswerMark>();
  const tabOf = (
    state: ChatState,
    chatId: string,
  ): ChatState['tabsFile']['tabs'][number] | undefined =>
    state.tabsFile.tabs.find(({ id }) => id === chatId);
  const answerMarkOf = (latch: string): AnswerMark | undefined =>
    [...answerMarks.values()].find(({ setBy }) => latch === `answer:${setBy}`);
  const forgetMark = (mark: AnswerMark | undefined): void => {
    if (mark && answerMarks.get(mark.setBy) === mark)
      answerMarks.delete(mark.setBy);
  };
  const NOT_MARKED = 'The response was not saved; try again.';
  const staysRemote = async ({ run }: Wait): Promise<boolean> => {
    try {
      const repository = options.getRepository();
      if (!repository) throw retryable('The chat host has not started.');
      const tab = tabOf(
        await repository.getState(scopeOf(run), { chatIds: [] }),
        run.scope.chatId,
      );
      return (
        tab?.remoteTurnLatch !== undefined &&
        tab.remoteTurnPendingBind === undefined &&
        !answerMarkOf(tab.remoteTurnLatch)
      );
    } catch (error) {
      options.onError?.(error, 'chat-host:question-remote');
      throw retryable(NOT_MARKED);
    }
  };
  const releaseMark = async (
    mark: AnswerMark,
    { id, run }: Wait,
  ): Promise<void> => {
    mark.users.delete(id);
    if (mark.kept || mark.users.size > 0) return;
    const { chatId } = run.scope;
    const refusedAnswer = {
      chatId,
      requestId: mark.setBy,
      before: mark.before,
      keepsLatch: false,
    };
    try {
      await options.getRepository()?.transactWith(
        scopeOf(run),
        () => {
          refusedAnswer.keepsLatch = !!mark.kept || mark.users.size > 0;
          if (!refusedAnswer.keepsLatch) forgetMark(mark);
          return [];
        },
        {
          source: 'automation',
          mutationId: `question-refused:${id}:${randomUUID()}`,
          chatIds: [chatId],
          refusedAnswer,
        },
      );
    } catch (error) {
      if (mark.users.size === 0) forgetMark(mark);
      options.onError?.(error, 'chat-host:question-refused');
    }
  };
  const keepMark = (mark: AnswerMark): void => {
    mark.kept = true;
    forgetMark(mark);
  };
  const markRemote = async (wait: Wait): Promise<AnswerMark | undefined> => {
    const { id, run } = wait;
    const { chatId } = run.scope;
    const own: { mark?: AnswerMark; missing?: boolean } = {};
    try {
      const repository = options.getRepository();
      if (!repository) throw retryable('The chat host has not started.');
      await repository.transactWith(
        scopeOf(run),
        (current) => {
          own.mark?.users.delete(id);
          if (own.mark?.setBy === id) forgetMark(own.mark);
          own.mark = undefined;
          const tab = tabOf(current, chatId);
          const remoteTurnLatch = tab?.remoteTurnLatch;
          const remoteTurnPendingBind = tab?.remoteTurnPendingBind;
          if (
            remoteTurnLatch !== undefined &&
            remoteTurnPendingBind === undefined
          ) {
            own.mark = answerMarkOf(remoteTurnLatch);
            own.mark?.users.add(id);
            return [];
          }
          const planned = planRemoteAnswer(current, chatId, id);
          own.missing = planned === undefined;
          if (!planned) return [];
          own.mark = {
            setBy: id,
            before: {
              ...(remoteTurnLatch !== undefined && { remoteTurnLatch }),
              ...(remoteTurnPendingBind !== undefined && {
                remoteTurnPendingBind,
              }),
            },
            users: new Set([id]),
          };
          answerMarks.set(id, own.mark);
          return planned;
        },
        {
          source: 'automation',
          mutationId: `question-remote:${id}:${randomUUID()}`,
          chatIds: [chatId],
        },
      );
      if (!own.missing) return own.mark;
    } catch (error) {
      options.onError?.(error, 'chat-host:question-remote');
      if (own.mark) await releaseMark(own.mark, wait);
    }
    throw retryable(NOT_MARKED);
  };
  const send = async (
    wait: Wait,
    response: Response,
    pairedCheck?: () => Promise<void>,
  ): Promise<boolean> => {
    const { id: waitId, run } = wait;
    if (
      !WorkerAgentTurnControlParamsSchema.safeParse({
        turnRunId: run.turnRunId,
        control: { kind: 'answerWait', waitId, response },
      }).success
    )
      throw canopyInvalidArgumentError(ANSWER_SHAPE);
    const sent =
      response.kind === 'answer'
        ? stableStringify(response.answers)
        : undefined;
    if (sent !== undefined && (wait.sent ?? sent) !== sent)
      throw invalidState();
    const repeats = sent !== undefined && wait.sent === sent;
    const taken = (): boolean => repeats && wait.closed === 'answered';
    const over = (): boolean =>
      open.get(waitId) !== wait || (!!wait.closed && !held(wait));
    let mark: AnswerMark | undefined;
    const refused = async (): Promise<void> => {
      if (mark) await releaseMark(mark, wait);
    };
    if (pairedCheck && !taken()) {
      const ask = async (): Promise<void> => {
        try {
          await pairedCheck();
        } catch (error) {
          if (!taken()) throw error;
        }
      };
      const marks = sent !== undefined && !(await staysRemote(wait));
      await ask();
      if (over()) return false;
      if (marks) {
        mark = await markRemote(wait);
        try {
          if (!over()) await ask();
        } catch (error) {
          await refused();
          throw error;
        }
        if (over()) {
          await refused();
          return false;
        }
      }
    }
    if (sent !== undefined) wait.sent = sent;
    const outcome = await control(run, waitId, response);
    if (mark && (outcome === 'took' || outcome === 'lost')) keepMark(mark);
    if (outcome === 'took') return true;
    if (
      wait.closed === 'answered' ||
      (wait.sent && !wait.closed && response.kind === 'dismiss')
    ) {
      if (mark) keepMark(mark);
      if (response.kind === 'answer') return true;
      throw invalidState('An answer the turn may have taken was not saved.');
    }
    if (outcome === 'lost' && !wait.closed)
      throw retryable('The turn did not answer; try again.');
    await refused();
    if (outcome === 'gone' || wait.closed) return false;
    throw invalidState('The turn did not take the response.');
  };
  const settle: Settle = async ({
    scope,
    chatId,
    question,
    response,
    pairedCheck,
    beforePublish,
    named = false,
    expectedRevision,
    agent,
  }) => {
    const waitId = question.requestId;
    const repository = options.getRepository();
    if (!repository) throw retryable('The chat host has not started.');
    const answers =
      response.kind === 'answer'
        ? answersInStoredOrder(question, response.answers)
        : undefined;
    const wait = open.get(waitId);
    const run = wait?.run;
    if (
      wait?.settling ||
      (run &&
        (run.scope.chatId !== chatId ||
          run.scope.workspaceId !== scope.projectId ||
          run.scope.worktreeId !== scope.worktreeId))
    )
      throw invalidState();
    if (wait) wait.settling = true;
    let decided = false;
    try {
      const asks = !!wait && !wait.dismissed && question.delivery !== 'async';
      const took = asks && (await send(wait, response, pairedCheck));
      if (took && !answers) wait.dismissed = true;
      decided = took || !answers;
      if (!decided) {
        if (wait) await forget(wait, true);
        throw invalidState(undefined, QUESTION_NOT_OPEN_REASON);
      }
      const saved: { stored?: PendingQuestion; shared?: boolean } = {};
      await repository
        .transactWith(
          scope,
          (current): Mutation[] => {
            const stored = (saved.stored = rowOf(current, waitId, chatId));
            if (!stored || stored.answeredAt !== undefined) {
              if (agent) throw new AgentAnswerNotSaved();
              return [];
            }
            saved.shared = questionIdIsShared(
              current.tabsFile.pendingQuestions,
              waitId,
            );
            if (saved.shared) {
              if (agent) throw new AgentAnswerNotSaved();
              return [];
            }
            if (!answers && stored.delivery !== 'async')
              return [removal(waitId, chatId)];
            const at = (options.now ?? Date.now)();
            const row: DaemonStoredQuestion = {
              ...stored,
              answers: answers ?? [],
              answeredAt: at,
              ...(answers &&
                (agent || pairedCheck) &&
                remoteAnswerTurn(current.runtimeByChatId[chatId])),
              ...(agent &&
                answers && {
                  agentAnswered: {
                    agentSent: agent.agentSent,
                    commandId: agent.commandId,
                  },
                }),
            };
            if (!answers) row.dismissedAt = at;
            return [{ type: 'pending_question.upserted', question: row }];
          },
          {
            source: 'renderer-command',
            mutationId: `question:${waitId}:${response.kind}`,
            chatIds: [chatId],
            ...(expectedRevision !== undefined && { expectedRevision }),
            ...(pairedCheck && !asks && { preparePublish: pairedCheck }),
            ...(beforePublish && !took && { beforePublish }),
            ...(agent && {
              commandResult: {
                commandId: agent.commandId,
                outcome: 'applied' as const,
                entityId: waitId,
                queueRequestFingerprint: agent.fingerprint,
              },
            }),
          },
        )
        .catch((error: unknown) => {
          if (error instanceof AgentAnswerNotSaved) return;
          if (!answers) decided = false;
          if (took && answers && wait) {
            wait.closed = 'answered';
            decided = false;
          }
          if (error instanceof CanopyOperationError) throw error;
          if (error instanceof ChatStateRevisionConflictError)
            throw asyncAnswerRefusal(
              'chat_changed',
              'The chat changed before the response was saved.',
            );
          options.onError?.(error, 'chat-host:question-save');
          throw took
            ? invalidState('The turn took the response, but it was not saved.')
            : retryable('The response was not saved; try again.');
        });
      if (saved.shared) throw invalidState(REASON_QUESTION_SHARED);
      saved.stored ??= rowOf(
        await repository.getState(scope, { chatIds: [chatId] }),
        waitId,
        chatId,
      );
      if (!saved.stored) throw notFound();
      if (saved.stored.answeredAt !== undefined)
        throw alreadySettled(saved.stored, named);
    } finally {
      if (wait) wait.settling = false;
      if (decided && open.get(waitId) === wait) open.delete(waitId);
      else if (open.get(waitId) === wait && wait?.closed && !held(wait))
        await forget(wait, true);
    }
    const state = await repository.getState(scope, { chatIds: [chatId] });
    const summary = daemonTurnCancelSummary(state, scope, chatId);
    if (!summary) throw notFound();
    return summary;
  };
  return {
    observer,
    close: async (): Promise<void> => {
      stopped = true;
      await Promise.all([...open.values()].map((wait) => forget(wait)));
    },
    isOpen: (questionId) => {
      const wait = open.get(questionId);
      if (wait?.closed && !wait.settling && !held(wait)) void forget(wait);
      return !!wait && (!wait.closed || held(wait));
    },
    liveScope: (questionId) => {
      const run = open.get(questionId)?.run;
      return (
        run && {
          scope: scopeOf(run),
          chatId: run.scope.chatId,
          turnId: run.turnId,
        }
      );
    },
    settle,
  };
}
