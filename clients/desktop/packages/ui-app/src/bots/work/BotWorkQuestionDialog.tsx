'use client';

import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type {
  BotWorkItem,
  BotWorkQuestion,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlAskUserQuestionAnswer } from '@canopy/protocol/remote-control/shell';
import {
  AskUserQuestionCard,
  Button,
  DialogModal,
  FieldError,
  StatusGlyph,
  TextArea,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotWorkItemMenu, type BotWorkItemActions } from './BotWorkItemView';
import { BOT_WORK_COPY as copy } from './bot-work-copy';
import { botWorkStatusView, formatBotWorkTime } from './bot-work-model';

export type AnswerBotWorkQuestion = (
  pending: BotWorkQuestion,
  answer: RemoteControlAskUserQuestionAnswer,
) => Promise<boolean>;

export function BotWorkQuestionDialog({
  item,
  pending,
  offline,
  actions,
  taskBusy,
  problem,
  testIdPrefix,
  onAnswer,
  onClose,
  onLateReply,
}: {
  readonly item: BotWorkItem;
  readonly pending: BotWorkQuestion;
  readonly offline: boolean;
  readonly actions?: BotWorkItemActions;
  readonly taskBusy: boolean;
  readonly problem: string | null;
  readonly testIdPrefix: string;
  readonly onAnswer: AnswerBotWorkQuestion;
  readonly onClose: () => void;
  readonly onLateReply: () => void;
}): JSX.Element {
  const promptId = useId();
  const errorId = useId();
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const busy = submitting || taskBusy;
  const [failed, setFailed] = useState(false);
  const sending = useRef(false);
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return (): void => {
      open.current = false;
    };
  }, []);
  const { question } = pending;
  const status = botWorkStatusView(item.status);
  const approval =
    question.options.length === 1 &&
    question.options[0] === copy.approve &&
    !question.multiSelect &&
    question.allowOther !== false &&
    (!question.control || question.control === 'buttons');
  const plain =
    approval ||
    (!question.options.length &&
      (!question.control ||
        question.control === 'textarea' ||
        question.control === 'text'));
  const showApproval = approval && draft.length === 0;
  const reply = draft.trim();
  const [prompt, ...details] = question.question.split(/\r?\n\r?\n/);

  async function send(
    answer: RemoteControlAskUserQuestionAnswer,
  ): Promise<void> {
    if (offline || taskBusy || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    setFailed(false);
    const sent = await onAnswer(pending, answer).catch(() => false);
    if (sent) {
      if (open.current) onClose();
      else onLateReply();
      return;
    }
    sending.current = false;
    setSubmitting(false);
    setFailed(true);
  }

  function submit(): void {
    if (!reply && !showApproval) return;
    void send({
      ...(question.id ? { questionId: question.id } : {}),
      question: question.question,
      selectedOptions: showApproval ? [copy.approve] : [],
      ...(reply ? { freeformText: reply } : {}),
    });
  }

  return (
    <DialogModal
      maxWidth="sm"
      dataTestId="bot-work-question"
      title={<span className={REPLAY_BLOCK_CLASS}>{item.title}</span>}
      subtitle={
        <span className="flex items-center gap-1.5">
          <StatusGlyph state={status.glyph} size={14} />
          <span>
            {status.word} · {formatBotWorkTime(item.updatedAt, Date.now())}
          </span>
        </span>
      }
      onClose={onClose}
      closeButtonDisabled={busy}
      closeOnBackdrop={!busy}
      topRightActions={
        actions && !offline ? (
          <BotWorkItemMenu
            key={item.itemId}
            item={item}
            actions={actions}
            busy={busy}
            showPause
            testIdPrefix={testIdPrefix}
          />
        ) : null
      }
      footer={
        plain ? (
          <>
            <Button
              size="compact"
              variant="secondary"
              disabled={busy}
              onClick={onClose}
            >
              {copy.cancel}
            </Button>
            <Button
              size="compact"
              variant="primary"
              disabled={offline || busy || (!reply && !showApproval)}
              onClick={submit}
            >
              {showApproval ? copy.approve : copy.sendReply}
            </Button>
          </>
        ) : null
      }
    >
      {problem && (
        <p role="status" className="text-pretty text-xs fg-warning">
          {problem}
        </p>
      )}
      {offline && (
        <p role="status" className="text-pretty text-xs fg-secondary">
          Reconnect to send your reply.
        </p>
      )}
      {plain ? (
        <div className={`flex flex-col gap-4 text-s ${REPLAY_BLOCK_CLASS}`}>
          <div
            id={promptId}
            className="flex flex-col gap-2 whitespace-pre-wrap text-pretty wrap-anywhere"
          >
            <p>{prompt}</p>
            {details.length > 0 && (
              <p className="fg-secondary">{details.join('\n\n')}</p>
            )}
          </div>
          <TextArea
            rows={2}
            autoGrow
            data-dialog-initial-focus=""
            aria-label={copy.reply}
            aria-describedby={failed ? `${promptId} ${errorId}` : promptId}
            placeholder={
              question.placeholder ||
              (approval ? copy.feedback : copy.writeReply)
            }
            disabled={busy}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key !== 'Enter' ||
                !(event.metaKey || event.ctrlKey) ||
                event.nativeEvent.isComposing
              )
                return;
              event.preventDefault();
              if (!event.repeat && reply) submit();
            }}
          />
          {failed && (
            <FieldError id={errorId} announce>
              {copy.replyFailed}
            </FieldError>
          )}
        </div>
      ) : (
        <AskUserQuestionCard
          embedded
          state={{
            requestId: pending.requestId,
            questions: [question],
            answered: false,
          }}
          busy={busy || offline ? 'answer' : null}
          errorKind={failed ? 'submit' : null}
          onSubmit={([answer]) => {
            if (answer) void send(answer);
          }}
          onDismiss={onClose}
        />
      )}
    </DialogModal>
  );
}
