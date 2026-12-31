'use client';

import { ControlButton } from '../../primitives/Button';
import {
  forwardRef,
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { MapIcon, MessageIcon } from '../../icons/AppIcons';
import { Notice } from '../../primitives/Notice';
import { implementPlanPromptTitle } from '../../lib/planImplementCopy';
import { ComposerIconButton } from './ComposerIconButton';
import {
  COMPOSER_PROMPT_BOX_CLASS,
  COMPOSER_PROMPT_EDITOR_CONTAINER_CLASS,
  COMPOSER_PROMPT_ROW_GLYPH_CLASS,
  COMPOSER_PROMPT_ROWS_CLASS,
  COMPOSER_PROMPT_TEXT_ROW_WITH_GLYPH_CLASS,
} from './ComposerPrompt';
import {
  ComposerPromptHeader,
  closeComposerPromptOnEscape,
} from './ComposerPromptHeader';
import { ComposerPromptTextRow } from './ComposerPromptTextRow';
import { PlanCopyAction, type PlanCopyState } from './PlanCopyAction';

export interface PlanApprovalOption {
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly testId: string;
}

export interface PlanApprovalUnsentComments {
  readonly count: number;
  readonly onSend: () => void;
  readonly sending?: boolean;
  readonly reason?: string;
}

const ROW_GLYPH_CLASS = COMPOSER_PROMPT_ROW_GLYPH_CLASS;

export const ComposerPromptRowButton = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'type'>
>(function ComposerPromptRowButton(props, ref): JSX.Element {
  return (
    <ControlButton
      ref={ref}
      type="button"
      {...props}
      presentation="plan-approval-start"
    />
  );
});

const UNSENT_COMMENTS_GLYPH_CLASS =
  'flex size-8 shrink-0 items-center justify-center rounded-full bg-warning-subtle inset-ring-[length:var(--border-hairline)] inset-ring-line-attention fg-warning';

function unsentCommentsLabel({
  count,
  sending,
}: PlanApprovalUnsentComments): string {
  if (sending === true) return 'Sending…';
  return count === 1
    ? 'Address 1 comment first'
    : `Address ${count} comments first`;
}

export const PLAN_APPROVAL_BOX_CLASS = COMPOSER_PROMPT_BOX_CLASS;

export const PLAN_APPROVAL_TEXT_ROW_CLASS =
  COMPOSER_PROMPT_TEXT_ROW_WITH_GLYPH_CLASS;

export const PLAN_APPROVAL_EDITOR_CONTAINER_CLASS =
  COMPOSER_PROMPT_EDITOR_CONTAINER_CLASS;

export function PlanApprovalPrompt({
  options,
  revisionNumber,
  expanded = true,
  onOpenPlan,
  planCopy,
  onClose,
  unsentComments,
  readOnlyHint,
  children,
}: {
  readonly options: readonly PlanApprovalOption[];
  readonly revisionNumber?: number;
  readonly expanded?: boolean;
  readonly onOpenPlan?: () => void;
  readonly planCopy?: PlanCopyState;
  readonly onClose?: () => void;
  readonly unsentComments?: PlanApprovalUnsentComments;
  readonly readOnlyHint?: string;
  readonly children: ReactNode;
}): JSX.Element {
  const titleId = useId();
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const comments =
    unsentComments && unsentComments.count > 0 ? unsentComments : null;
  const rowCount = options.length + (comments && !comments.reason ? 1 : 0);

  const focusRow = (index: number): void => {
    rowRefs.current[index]?.focus();
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      focusRow((index + step + rowCount) % rowCount);
      return;
    }
    const picked = Number.parseInt(event.key, 10);
    if (Number.isInteger(picked) && picked >= 1 && picked <= options.length) {
      event.preventDefault();
      const option = options[picked - 1];
      if (option && option.disabled !== true) option.onSelect();
    }
  };

  return (
    <div
      data-testid={expanded ? 'chat-plan-approval' : undefined}
      className={expanded ? 'flex flex-col gap-1' : undefined}
      onKeyDown={(event): void => {
        if (expanded && onClose !== undefined)
          closeComposerPromptOnEscape(event, onClose);
      }}
    >
      {expanded && (
        <>
          <ComposerPromptHeader
            align="center"
            actions={
              (planCopy || onOpenPlan) && (
                <>
                  {planCopy && (
                    <PlanCopyAction
                      state={planCopy}
                      appearance="composer"
                      dataTestId="chat-plan-copy"
                    />
                  )}
                  {onOpenPlan && (
                    <ComposerIconButton
                      autoWidth
                      tone="strong"
                      aria-label="Open plan"
                      onClick={onOpenPlan}
                      data-testid="chat-plan-explore"
                    >
                      <MapIcon size={14} aria-hidden="true" />
                      <span>Open</span>
                    </ComposerIconButton>
                  )}
                </>
              )
            }
            {...(onClose
              ? { close: { onClose, testId: 'chat-plan-approval-close' } }
              : {})}
          >
            <p
              id={titleId}
              className="min-w-0 flex-1 truncate text-s font-medium fg-primary"
            >
              {implementPlanPromptTitle(revisionNumber)}
            </p>
          </ComposerPromptHeader>
          <div
            role="group"
            aria-labelledby={titleId}
            className={COMPOSER_PROMPT_ROWS_CLASS}
          >
            {options.map((option, index) => (
              <ComposerPromptRowButton
                key={option.testId}
                ref={(element): void => {
                  rowRefs.current[index] = element;
                }}
                disabled={option.disabled}
                data-testid={option.testId}
                onClick={option.onSelect}
                onKeyDown={(event): void => handleRowKeyDown(event, index)}
              >
                <span aria-hidden className={ROW_GLYPH_CLASS}>
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </ComposerPromptRowButton>
            ))}
            {comments && (
              <div
                className={comments.reason && 'grid grid-cols-2 items-center'}
              >
                <ComposerPromptRowButton
                  ref={(element): void => {
                    rowRefs.current[options.length] = element;
                  }}
                  disabled={comments.sending === true || !!comments.reason}
                  data-testid="chat-plan-send-comments"
                  onClick={comments.onSend}
                  onKeyDown={(event): void =>
                    handleRowKeyDown(event, options.length)
                  }
                >
                  <span aria-hidden className={UNSENT_COMMENTS_GLYPH_CLASS}>
                    <MessageIcon size={16} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {unsentCommentsLabel(comments)}
                  </span>
                </ComposerPromptRowButton>
                {comments.reason && (
                  <p
                    role="status"
                    className="px-2 text-right text-xs fg-secondary"
                  >
                    {comments.reason}
                  </p>
                )}
              </div>
            )}
          </div>
          {readOnlyHint !== undefined && (
            <div className="px-1">
              <Notice
                errorSource="chat-plan-approval-notice"
                intent="neutral"
                data-testid="chat-plan-approval-notice"
              >
                {readOnlyHint}
              </Notice>
            </div>
          )}
        </>
      )}
      {readOnlyHint === undefined && (
        <ComposerPromptTextRow withPen={expanded} plain={!expanded}>
          {children}
        </ComposerPromptTextRow>
      )}
    </div>
  );
}
