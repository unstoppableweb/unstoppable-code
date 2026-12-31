import type { RemoteControlAskUserQuestionState } from '@canopy/protocol/remote-control/shell';
import {
  answersToDisplay,
  isCodexAskUserToolUseId,
  type AnsweredQuestionDisplay,
} from './AskUserQuestionCard';
import { redactToolCallInputText } from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import { parseAskUserQuestionAnswers } from './ask-user-question-answers';
import type { ToolCallResult } from './ToolCallCard';

export interface AskUserQuestionRecordIdentity {
  toolUseId?: string;
  questionTexts: readonly string[];
}

export interface AskUserQuestionBlockIdentity {
  toolUseId?: string;
  questionTexts?: readonly string[];
  requireExactToolUseId: boolean;
}

function sameTexts(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (text, i) =>
        redactToolCallInputText(text) === redactToolCallInputText(right[i]),
    )
  );
}

function hasId(id: string | undefined): id is string {
  return typeof id === 'string' && id.length > 0;
}

export function matchAskUserQuestionRecord<TRecord>(
  records: readonly TRecord[],
  identify: (record: TRecord) => AskUserQuestionRecordIdentity,
  block: AskUserQuestionBlockIdentity,
): TRecord | undefined {
  const { toolUseId, questionTexts, requireExactToolUseId } = block;
  if (hasId(toolUseId)) {
    const exact = records.filter(
      (record) => identify(record).toolUseId === toolUseId,
    );
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return undefined;
  }
  if (requireExactToolUseId) return undefined;
  if (!questionTexts || questionTexts.length === 0) return undefined;

  const byText = records.filter((record) => {
    const identity = identify(record);
    return (
      !hasId(identity.toolUseId) &&
      sameTexts(identity.questionTexts, questionTexts)
    );
  });
  return byText.length === 1 ? byText[0] : undefined;
}

export type AskUserQuestionResultEvidence =
  | { kind: 'none' }
  | { kind: 'error' }
  | { kind: 'answers'; answers: readonly AnsweredQuestionDisplay[] }
  | { kind: 'other' };

export type AskUserQuestionRecordState<TRecord> =
  | { kind: 'none' }
  | { kind: 'unanswered'; record: TRecord }
  | { kind: 'answered'; answers: readonly AnsweredQuestionDisplay[] }
  | { kind: 'dismissed' };

export type AskUserQuestionPresentation<TRecord> =
  | { kind: 'preparing' }
  | { kind: 'awaiting'; record: TRecord }
  | {
      kind: 'answered';
      answers: readonly AnsweredQuestionDisplay[];
      status?: 'success';
    }
  | { kind: 'settled'; status?: 'success' }
  | { kind: 'result' };

function settledStatus(result: AskUserQuestionResultEvidence): {
  status?: 'success';
} {
  return result.kind === 'none' ? { status: 'success' } : {};
}

export function resolveAskUserQuestionPresentation<TRecord>(
  result: AskUserQuestionResultEvidence,
  record: AskUserQuestionRecordState<TRecord>,
  live?: boolean,
): AskUserQuestionPresentation<TRecord> {
  if (result.kind === 'error') return { kind: 'result' };
  if (result.kind === 'answers' && result.answers.length > 0) {
    return { kind: 'answered', answers: result.answers };
  }
  if (record.kind === 'answered') {
    const answers = record.answers.filter(
      (answer) =>
        answer.answer.trim().length > 0 ||
        (answer.additional?.trim().length ?? 0) > 0,
    );
    return answers.length > 0
      ? { kind: 'answered', answers, ...settledStatus(result) }
      : { kind: 'settled', ...settledStatus(result) };
  }
  if (record.kind === 'dismissed') {
    return { kind: 'settled', ...settledStatus(result) };
  }
  if (result.kind === 'none') {
    if (record.kind === 'unanswered') {
      return { kind: 'awaiting', record: record.record };
    }
    return live === false
      ? { kind: 'settled', ...settledStatus(result) }
      : { kind: 'preparing' };
  }
  return { kind: 'result' };
}

export function askUserQuestionResultEvidence(
  result: ToolCallResult | null,
  input?: string,
): AskUserQuestionResultEvidence {
  if (result === null) return { kind: 'none' };
  if (result.kind !== 'text') return { kind: 'error' };
  const answers = input
    ? parseAskUserQuestionAnswers(input, result.content)
    : null;
  return answers && answers.length > 0
    ? { kind: 'answers', answers }
    : { kind: 'other' };
}

export function remoteControlAskUserQuestionRecordState(
  states: readonly RemoteControlAskUserQuestionState[],
  block: {
    toolName?: string;
    toolUseId?: string;
    questionTexts?: readonly string[];
  },
): AskUserQuestionRecordState<RemoteControlAskUserQuestionState> {
  const state = matchAskUserQuestionRecord(
    states,
    (candidate) => ({
      toolUseId: candidate.toolUseId,
      questionTexts: candidate.questions.map((question) => question.question),
    }),
    {
      ...block,
      requireExactToolUseId:
        block.toolName === 'canopy_ask_user_question' ||
        block.toolName === 'request_user_input' ||
        isCodexAskUserToolUseId(block.toolUseId),
    },
  );
  if (!state) return { kind: 'none' };
  return state.answered
    ? {
        kind: 'answered',
        answers: answersToDisplay(state.answers ?? [], state.questions),
      }
    : { kind: 'unanswered', record: state };
}
