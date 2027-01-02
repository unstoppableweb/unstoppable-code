'use client';

import {
  useEffect,
  useId,
  useRef,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { CheckIcon, ChevronRightMediumIcon } from '../../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { Markdown } from '../Markdown';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import { TextInput } from '../../primitives/Field';
import {
  COMPOSER_PROMPT_ROW_GLYPH_CLASS,
  COMPOSER_PROMPT_ROWS_CLASS,
  isTypingOutside,
} from './ComposerPrompt';
import { ComposerIconButton } from './ComposerIconButton';
import {
  ComposerPromptHeader,
  closeComposerPromptOnEscape,
} from './ComposerPromptHeader';
import { ComposerPromptTextRow } from './ComposerPromptTextRow';
import { ComposerPromptRowButton } from './PlanApprovalPrompt';
import { QuestionOptionText } from './QuestionOptionText';
import type { QuestionPromptState } from './useQuestionPrompt';

const CHECK_SIZE = 12;

const ROW_GLYPH_CHECKED_CLASS =
  'flex size-8 shrink-0 items-center justify-center rounded-full bg-fg-primary [color:var(--bg-base)]';

const QUESTION_PROSE_CLASS =
  'prose prose-sm leading-5 prose-p:leading-5 [--tw-prose-body:var(--fg-primary)] [--tw-prose-invert-body:var(--fg-primary)] dark:prose-invert max-w-none break-words prose-p:my-0 prose-code:fg-accent prose-code:before:content-none prose-code:after:content-none prose-a:fg-accent prose-strong:fg-primary';

export interface QuestionPromptProps {
  readonly prompt: QuestionPromptState;
  readonly expanded?: boolean;
  readonly busy: 'answer' | 'dismiss' | null;
  readonly errorKind: 'submit' | 'dismiss' | null;
  readonly errorReason?: string | undefined;
  readonly disconnected?: boolean;
  readonly locked?: boolean;
  readonly readOnlyHint?: string;
  readonly plainTextQuestion?: boolean;
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly takeText?: () => string;
  readonly children: ReactNode;
}

export function QuestionPrompt({
  prompt,
  expanded = true,
  busy,
  errorKind,
  errorReason,
  disconnected = false,
  locked: answersLocked = false,
  readOnlyHint,
  plainTextQuestion = false,
  onClose,
  onRetry,
  takeText,
  children,
}: QuestionPromptProps): JSX.Element {
  const titleId = useId();
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const { question, kind, step, stepCount } = prompt;
  const answersReadOnly = readOnlyHint !== undefined;
  const locked =
    busy !== null || disconnected || answersLocked || answersReadOnly;
  const navigationLocked =
    busy !== null || (!answersReadOnly && (disconnected || answersLocked));
  const rows = kind === 'choice' || kind === 'multi' ? question.options : [];

  const focusRow = (index: number): void => {
    rowRefs.current[index]?.focus();
  };

  const choose = (option: string): void => {
    if (locked) return;
    if (kind === 'multi') prompt.toggle(option);
    else
      prompt.pick(
        option,
        prompt.acceptsText && !question.keepTextOnPick
          ? takeText?.()
          : undefined,
      );
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const stepBy = event.key === 'ArrowDown' ? 1 : -1;
      focusRow((index + stepBy + rows.length) % rows.length);
      return;
    }
    const picked = Number.parseInt(event.key, 10);
    if (Number.isInteger(picked) && picked >= 1 && picked <= rows.length) {
      event.preventDefault();
      const option = rows[picked - 1];
      if (option !== undefined) choose(option);
    }
  };

  const notice = readOnlyHint
    ? {
        intent: 'neutral' as const,
        title: undefined,
        message: readOnlyHint,
        retry: false,
      }
    : disconnected
      ? {
          intent: 'neutral' as const,
          title: undefined,
          message: 'Reconnect to answer this question.',
          retry: false,
        }
      : errorKind === 'submit'
        ? {
            intent: 'destructive' as const,
            title: "Couldn't send your answer",
            message: errorReason
              ? `${errorReason} Your answer is kept.`
              : 'Your answer is kept.',
            retry: true,
          }
        : errorKind === 'dismiss'
          ? {
              intent: 'destructive' as const,
              title: "Couldn't skip this question",
              message: "It's still waiting.",
              retry: true,
            }
          : prompt.validationError
            ? {
                intent: 'destructive' as const,
                title: undefined,
                message: prompt.validationError,
                retry: false,
              }
            : null;

  const optional = question.control !== undefined && !question.required;

  useEffect(() => {
    if (!expanded || kind !== 'field') return;
    if (!isTypingOutside(rootRef.current)) fieldRef.current?.focus();
  }, [expanded, kind, step]);

  return (
    <div
      ref={rootRef}
      data-testid={expanded ? 'chat-question-prompt' : undefined}
      data-question-kind={expanded ? kind : undefined}
      className={
        expanded
          ? `${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-pretty`
          : 'contents'
      }
      onKeyDown={(event): void => {
        if (expanded) closeComposerPromptOnEscape(event, onClose);
      }}
    >
      {expanded && (
        <>
          <ComposerPromptHeader
            {...(step > 0
              ? {
                  back: {
                    label: 'Previous question',
                    onBack: prompt.back,
                    disabled: navigationLocked,
                    testId: 'chat-question-back',
                  },
                }
              : {})}
            progress={{ step, count: stepCount }}
            {...(answersReadOnly && stepCount > 1
              ? {
                  actions: (
                    <ComposerIconButton
                      tone="strong"
                      aria-label="Next question"
                      onClick={prompt.next}
                      disabled={navigationLocked || step >= stepCount - 1}
                      data-testid="chat-question-next"
                    >
                      <ChevronRightMediumIcon size={16} />
                    </ComposerIconButton>
                  ),
                }
              : {})}
            close={{ onClose, testId: 'chat-question-close' }}
          >
            <div
              id={titleId}
              className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 py-1.5 text-s font-medium fg-primary"
            >
              {question.header && (
                <span className="fg-tertiary">{question.header}</span>
              )}
              <div className={`min-w-0 ${QUESTION_PROSE_CLASS}`}>
                {plainTextQuestion ? (
                  <span className="whitespace-pre-wrap">
                    {question.question}
                  </span>
                ) : (
                  <Markdown>{question.question}</Markdown>
                )}
              </div>
              {optional && (
                <span className="font-normal fg-tertiary">Optional</span>
              )}
            </div>
          </ComposerPromptHeader>

          {rows.length > 0 && (
            <OverlayScrollArea viewportClassName="max-h-[min(40vh,20rem)]">
              <div
                role="group"
                aria-labelledby={titleId}
                className={COMPOSER_PROMPT_ROWS_CLASS}
              >
                {rows.map((option, index) => {
                  const description = question.optionDescriptions?.[index];
                  const chosen =
                    kind === 'multi' && prompt.selected.includes(option);
                  return (
                    <ComposerPromptRowButton
                      key={option}
                      ref={(element): void => {
                        rowRefs.current[index] = element;
                      }}
                      disabled={locked}
                      {...(kind === 'multi' ? { 'aria-pressed': chosen } : {})}
                      data-testid={`chat-question-option-${index}`}
                      onClick={(): void => choose(option)}
                      onKeyDown={(event): void =>
                        handleRowKeyDown(event, index)
                      }
                    >
                      <span
                        aria-hidden
                        className={
                          chosen
                            ? ROW_GLYPH_CHECKED_CLASS
                            : COMPOSER_PROMPT_ROW_GLYPH_CLASS
                        }
                      >
                        {chosen ? <CheckIcon size={CHECK_SIZE} /> : index + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <QuestionOptionText
                          label={option}
                          description={description}
                        />
                      </span>
                    </ComposerPromptRowButton>
                  );
                })}
              </div>
            </OverlayScrollArea>
          )}

          {kind === 'field' && (
            <div className="px-1 pb-1">
              <TextInput
                ref={fieldRef}
                aria-labelledby={titleId}
                type={
                  question.secret
                    ? 'password'
                    : question.control === 'number' ||
                        question.control === 'date'
                      ? question.control
                      : 'text'
                }
                step={question.control === 'number' ? 'any' : undefined}
                value={prompt.fieldValue}
                placeholder={question.placeholder ?? 'Reply…'}
                disabled={locked}
                required={question.required}
                onChange={(event): void =>
                  prompt.setFieldValue(event.target.value)
                }
                onKeyDown={(event): void => {
                  if (
                    locked ||
                    event.key !== 'Enter' ||
                    event.nativeEvent.isComposing
                  )
                    return;
                  event.preventDefault();
                  if (prompt.canSend('')) prompt.send('');
                }}
                data-testid="chat-question-field"
              />
            </div>
          )}

          {notice && (
            <div className="px-1">
              <Notice
                errorSource="chat-question-notice"
                intent={notice.intent}
                title={notice.title}
                data-testid="chat-question-notice"
                {...(notice.retry
                  ? {
                      actions: (
                        <NoticeButton
                          variant="primary"
                          onClick={onRetry}
                          disabled={busy !== null}
                          data-testid="chat-question-retry"
                        >
                          Try again
                        </NoticeButton>
                      ),
                    }
                  : {})}
              >
                {notice.message}
              </Notice>
            </div>
          )}
        </>
      )}

      <ComposerPromptTextRow
        withPen={expanded && rows.length > 0 && prompt.acceptsText}
        plain={!expanded}
      >
        {children}
      </ComposerPromptTextRow>
    </div>
  );
}

export interface QuestionSkipButtonProps {
  readonly busy: 'answer' | 'dismiss' | null;
  readonly disabled?: boolean;
  readonly onSkip: () => void;
}

export function QuestionSkipButton({
  busy,
  disabled = false,
  onSkip,
}: QuestionSkipButtonProps): JSX.Element {
  return (
    <Button
      size="md"
      variant="secondary"
      onClick={onSkip}
      disabled={disabled || busy !== null}
      aria-busy={busy === 'dismiss'}
      data-testid="chat-question-skip"
    >
      {busy === 'dismiss' ? 'Skipping…' : 'Skip'}
    </Button>
  );
}
