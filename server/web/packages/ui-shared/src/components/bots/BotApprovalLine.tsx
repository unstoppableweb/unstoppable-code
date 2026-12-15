import { memo, type JSX, type ReactNode } from 'react';
import { Badge } from '../../primitives/Badge';
import { CodeBlock } from '../../primitives/CodeBlock';
import { Disclosure } from '../../primitives/Disclosure';
import { Notice, NoticeButton } from '../../primitives/Notice';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import { TranscriptEventRow } from '../chat/TranscriptEventRow';

/** One answer button of a waiting row. */
export interface BotApprovalLineButton {
  readonly label: string;
  readonly disabled: boolean;
  /** This answer is on its way: the button shows its loader. */
  readonly busy: boolean;
}

/** The answer buttons of a waiting row; `alwaysAllow` is null when not offered. */
export interface BotApprovalLineActions {
  readonly approve: BotApprovalLineButton;
  readonly alwaysAllow: BotApprovalLineButton | null;
  readonly decline: BotApprovalLineButton;
}

/**
 * Everything the row shows, as plain text. Built by the app's model
 * (`deriveBotApprovalLineModel` in `@canopy/ui-app/bots`); this component
 * adds no words of its own.
 */
export interface BotApprovalLineContent {
  /** Waiting rows draw as a notice with answer buttons; others as a row. */
  readonly waiting: boolean;
  /** "Approve a merge?" while waiting; "A merge" once answered or closed. */
  readonly title: string;
  /** The waiting badge, such as "Waiting for you". */
  readonly badge: string | null;
  /** The outcome at the row's end, such as "Approved by you". */
  readonly status: string | null;
  /** One supporting line, such as "Asked on Asks first · 5m ago". */
  readonly detail: string | null;
  /** Further lines: what the mode allows now, why Always allow is off. */
  readonly notes: readonly string[];
  /** An answer problem, announced politely. */
  readonly problem: string | null;
  readonly actions: BotApprovalLineActions | null;
  /** The Details toggle's label. */
  readonly detailsLabel: string;
  /** The stored call, shown as preformatted text only. */
  readonly details: string;
}

export interface BotApprovalLineProps {
  readonly content: BotApprovalLineContent;
  /** The requested mode's icon. */
  readonly icon: ReactNode;
  readonly onApprove?: () => void;
  readonly onAlwaysAllow?: () => void;
  readonly onDecline?: () => void;
  readonly testId?: string;
}

function DetailsBlock({
  label,
  text,
  testId,
}: {
  readonly label: string;
  readonly text: string;
  readonly testId: string;
}): JSX.Element {
  // The call is data the Bot wrote: plain preformatted text, never Markdown
  // or links, kept out of session replay, and scrolled rather than cut.
  return (
    <Disclosure
      label={label}
      dataTestId={`${testId}-details`}
      toggleTestId={`${testId}-details-toggle`}
    >
      <CodeBlock
        variant="approval-preview"
        size="2xs"
        wrap="all"
        overflow="auto"
        replay="block"
        className="max-h-60"
        data-testid={`${testId}-details-text`}
      >
        {text}
      </CodeBlock>
    </Disclosure>
  );
}

function Notes({
  notes,
  testId,
}: {
  readonly notes: readonly string[];
  readonly testId: string;
}): JSX.Element | null {
  if (notes.length === 0) return null;
  return (
    <span className="flex flex-col gap-0.5">
      {notes.map((note) => (
        <span key={note} data-testid={`${testId}-note`}>
          {note}
        </span>
      ))}
    </span>
  );
}

/**
 * The answer problem. The live region stays mounted, empty when there is no
 * problem, so a problem that appears later is announced.
 */
function Problem({
  problem,
  testId,
}: {
  readonly problem: string | null;
  readonly testId: string;
}): JSX.Element {
  return (
    <span
      role="status"
      className="empty:sr-only"
      data-testid={`${testId}-problem`}
    >
      {problem ?? ''}
    </span>
  );
}

/**
 * The "Waiting for you" row for a call a Bot mode held for the person
 * (CAN-10159): a notice with Approve, Always allow and Decline while it
 * waits, then a quiet row with the outcome. Pure display: every word comes
 * from `content`.
 */
function BotApprovalLineComponent({
  content,
  icon,
  onApprove,
  onAlwaysAllow,
  onDecline,
  testId = 'bot-approval-line',
}: BotApprovalLineProps): JSX.Element {
  const details = (
    <DetailsBlock
      label={content.detailsLabel}
      text={content.details}
      testId={testId}
    />
  );
  if (!content.waiting || content.actions === null) {
    return (
      <div data-testid={testId} data-state="answered">
        <TranscriptEventRow
          icon={icon}
          label={content.title}
          {...(content.detail !== null ? { detail: content.detail } : {})}
          {...(content.status !== null
            ? {
                status: (
                  <span data-testid={`${testId}-status`}>{content.status}</span>
                ),
              }
            : {})}
        />
        <div
          className={`flex flex-col gap-1 pb-1 pl-10 ${CHAT_META_TEXT_CLASS}`}
        >
          <Notes notes={content.notes} testId={testId} />
          <Problem problem={content.problem} testId={testId} />
          {details}
        </div>
      </div>
    );
  }
  const { approve, alwaysAllow, decline } = content.actions;
  return (
    <div className="px-2" data-testid={testId} data-state="waiting">
      <Notice
        intent="attention"
        icon={icon}
        role="none"
        title={
          <span className="inline-flex items-center gap-2">
            <span data-testid={`${testId}-title`}>{content.title}</span>
            {content.badge !== null ? (
              <Badge tone="warning">{content.badge}</Badge>
            ) : null}
          </span>
        }
        titleLayout="stacked"
        actionsPlacement="below"
        actions={
          <>
            <NoticeButton
              variant="secondary"
              disabled={decline.disabled}
              busy={decline.busy}
              onClick={onDecline}
              data-testid={`${testId}-decline`}
            >
              {decline.label}
            </NoticeButton>
            {alwaysAllow !== null ? (
              <NoticeButton
                variant="secondary"
                disabled={alwaysAllow.disabled}
                busy={alwaysAllow.busy}
                onClick={onAlwaysAllow}
                data-testid={`${testId}-always-allow`}
              >
                {alwaysAllow.label}
              </NoticeButton>
            ) : null}
            <NoticeButton
              variant="primary"
              disabled={approve.disabled}
              busy={approve.busy}
              onClick={onApprove}
              data-testid={`${testId}-approve`}
            >
              {approve.label}
            </NoticeButton>
          </>
        }
      >
        <span className="flex flex-col gap-1">
          <span data-testid={`${testId}-detail`}>{content.detail ?? ''}</span>
          <Notes notes={content.notes} testId={testId} />
          <Problem problem={content.problem} testId={testId} />
          {details}
        </span>
      </Notice>
    </div>
  );
}

export const BotApprovalLine = memo(BotApprovalLineComponent);
