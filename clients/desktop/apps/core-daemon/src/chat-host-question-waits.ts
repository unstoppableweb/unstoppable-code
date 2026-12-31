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
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CanopyJsonValueSchema,
  WorkerAgentTurnControlParamsSchema,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { validateQuestionControlAnswers } from '@canopy/protocol/remote-control/shell';
import type { DaemonChatQuestionWaits } from './chat-host-live-turns';
import { daemonTurnCancelSummary } from './chat-host-turn-cancel';

// Question waits of daemon-hosted turns (CAN-9908 L2-Q1 over CAN-9909 S2a).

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
  /** Registered on the host's turn runs; see `observeWaits`. */
  readonly observer: ChatTurnWaitObserver;
  /** Removes the rows of waits still open when the host stops. */
  close(): Promise<void>;
}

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

/** A question the window can show whole in a snapshot, else undefined. */
function readQuestion(value: unknown): Question | undefined {
  // Main masks a secret prompt and redacts its answer; this host does not.
  if (!isRecord(value) || value.secretRequest !== undefined) return undefined;
  if (value.secret !== undefined && value.secret !== false) return undefined;
  const { question, options, control, optionDescriptions } = value;
  // A choice is an answer value: main's answer bound (1,024) bounds it.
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
  // A required choice with no option and no typed answer cannot be answered.
  const choice = control === 'buttons' || control === 'select';
  if (row.required && choice && !options.length && row.allowOther === false)
    return undefined;
  return CanopyJsonValueSchema.safeParse(row).success ? row : undefined;
}

// Main's answersInStoredOrder (core-chat-question-adapter.ts), then its
// control check: a question's key is its id, else its index.
function answersInStoredOrder(
  question: PendingQuestion,
  answers: Readonly<Record<string, unknown>>,
): NonNullable<PendingQuestion['answers']> {
  const keys = question.questions.map((item, i) => item.id ?? String(i));
  if (
    Object.keys(answers).some((key) => !keys.includes(key)) ||
    keys.some((key) => !Object.prototype.hasOwnProperty.call(answers, key))
  )
    throw canopyInvalidArgumentError(ANSWER_SHAPE);
  const ordered = question.questions.map((stored, index) => {
    // Main's AnswerValueSchema: at most 64 choices, text up to 16 KiB.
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
): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.question.invalidState',
    message,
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
  /** The scope deletion fence the observer's own writes go through. */
  readonly admit?: <T>(scope: ScopeKey, run: () => Promise<T>) => Promise<T>;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}): DaemonChatQuestionWaitsAdapter {
  // `owned` once its open write put its row in (only then it removes one);
  // `settling` from a control until its save; `sent`, the only answer its key
  // carries; `closed`, how the run closed it (kept while a row is undecided).
  type Wait = {
    readonly id: string;
    readonly run: Run;
    owned?: boolean;
    settling?: boolean;
    sent?: string;
    closed?: Resolution;
  };
  const open = new Map<string, Wait>();
  let stopped = false;
  const scopeOf = ({ scope }: Run): ScopeKey => ({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
  });
  /** `admitted`: inside a response's admission, which a fence waits on. */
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
  /** Closes the wait: its own unanswered row goes, else it stays owed. */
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
  /** Sends the response; the ledger replays a keyed control's outcome. */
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
      // A timeout, or an answer's run gone unresolved, may have taken it.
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
  /** A wait no row shows is dismissed, never left hidden. */
  const dismiss = async (run: Run, waitId: string): Promise<void> => {
    const dismissal = { kind: 'dismiss' } as const;
    let outcome = await control(run, waitId, dismissal);
    // A refused or lost dismissal is tried once more under a new key.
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
      // After the host's stop, a wait opens no row.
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
      // A missing chat or another question's row dismisses the wait; so does
      // a failed write, which may still land: the dismissal's close clears it.
      void write(run, `question-open:${waitId}`, (current) => {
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
        // A closed wait's close decides its row.
        if ((wrote && wait.owned) || wait.closed) return;
        if (wrote) open.delete(waitId);
        void dismiss(run, waitId);
      });
    },
    resolved: (run, { waitId, resolution }) => {
      const wait = open.get(waitId);
      if (wait?.run.turnRunId !== run.turnRunId) return;
      wait.closed = resolution;
      // A settlement in flight decides the row; forget keeps a held answer.
      if (!wait.settling) void forget(wait);
    },
  };
  /** Whether the run that holds the wait took the response. */
  const send = async (wait: Wait, response: Response): Promise<boolean> => {
    const { id: waitId, run } = wait;
    // Individually valid answers can exceed the worker's total limit.
    if (
      !WorkerAgentTurnControlParamsSchema.safeParse({
        turnRunId: run.turnRunId,
        control: { kind: 'answerWait', waitId, response },
      }).success
    )
      throw canopyInvalidArgumentError(ANSWER_SHAPE);
    if (response.kind === 'answer') {
      const sent = stableStringify(response.answers);
      if ((wait.sent ??= sent) !== sent) throw invalidState();
    }
    const outcome = await control(run, waitId, response);
    if (outcome === 'took') return true;
    // `answered` vouches only for the sent answer; a later dismissal refuses.
    if (
      wait.closed === 'answered' ||
      (wait.sent && !wait.closed && response.kind === 'dismiss')
    ) {
      if (response.kind === 'answer') return true;
      throw invalidState('An answer the turn may have taken was not saved.');
    }
    if (outcome === 'gone' || wait.closed) return false;
    if (outcome === 'lost')
      throw retryable('The turn did not answer; try again.');
    throw invalidState('The turn did not take the response.');
  };
  const settle: Settle = async ({ scope, chatId, question, response }) => {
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
    // The wait stays held until its save lands: a second response refuses.
    if (wait) wait.settling = true;
    let decided = false;
    try {
      const took =
        !!wait && question.delivery !== 'async' && (await send(wait, response));
      decided = took || !answers;
      if (!decided) {
        // D7: an answer never commits for a provider that stopped listening.
        if (wait) await forget(wait, true);
        throw invalidState();
      }
      const saved: { stored?: PendingQuestion } = {};
      await repository
        .transactWith(
          scope,
          (current): Mutation[] => {
            const stored = (saved.stored = rowOf(current, waitId, chatId));
            if (!stored || stored.answeredAt !== undefined) return [];
            if (!answers && stored.delivery !== 'async')
              return [removal(waitId, chatId)];
            const at = (options.now ?? Date.now)();
            const row = { ...stored, answers: answers ?? [], answeredAt: at };
            if (!answers) row.dismissedAt = at;
            return [{ type: 'pending_question.upserted', question: row }];
          },
          {
            source: 'renderer-command',
            mutationId: `question:${waitId}:${response.kind}`,
            chatIds: [chatId],
          },
        )
        .catch((error: unknown) => {
          // A taken answer stays held; its exact retry saves it.
          if (took && answers && wait) {
            wait.closed = 'answered';
            decided = false;
          }
          if (error instanceof CanopyOperationError) throw error;
          options.onError?.(error, 'chat-host:question-save');
          throw took
            ? invalidState('The turn took the response, but it was not saved.')
            : retryable('The response was not saved; try again.');
        });
      if (!saved.stored) throw notFound();
      if (saved.stored.answeredAt !== undefined) throw invalidState();
    } finally {
      if (wait) wait.settling = false;
      if (decided && open.get(waitId) === wait) open.delete(waitId);
      else if (open.get(waitId) === wait && wait?.closed && !held(wait))
        await forget(wait, true); // closed while it was settling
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
    // A closed wait takes only its sent answer's retry; an owed one cleans up.
    isOpen: (questionId) => {
      const wait = open.get(questionId);
      if (wait?.closed && !wait.settling && !held(wait)) void forget(wait);
      return !!wait && (!wait.closed || held(wait));
    },
    liveScope: (questionId) => {
      const run = open.get(questionId)?.run;
      return run && { scope: scopeOf(run), chatId: run.scope.chatId };
    },
    settle,
  };
}
