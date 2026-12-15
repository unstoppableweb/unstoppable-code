'use client';

import {
  Badge,
  Button,
  Chip,
  ConfirmDialog,
  DisplayAvatar,
} from '@canopy/ui-shared/components';
import { MessageIcon } from '@canopy/ui-shared/icons/AppIcons';
import { formatRelativeTime } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useState, type JSX } from 'react';

/**
 * A live share viewer's message in a shared chat (CAN-10119, D25): an
 * attributed bubble with the author's name and time, read as a reply when it
 * answers a message. Viewers never see it called a comment. Host-neutral:
 * the host supplies the actions it may offer (Attach to prompt and Delete
 * for the owner, Delete for the author).
 */
export interface LiveShareMessageProps {
  readonly authorName: string;
  /** Unix ms. */
  readonly createdAt: number;
  readonly body: string;
  /** The author no longer has access to the share (D8). */
  readonly authorRemoved?: boolean;
  /** A short excerpt of the message it replies to, if any. */
  readonly replyTo?: string | null;
  /** The owner's Attach to prompt: adds the quote chip, never sends. */
  readonly onAttach?: () => void;
  readonly onDelete?: () => void;
  readonly now?: number;
}

export function LiveShareMessage({
  authorName,
  createdAt,
  body,
  authorRemoved = false,
  replyTo = null,
  onAttach,
  onDelete,
  now,
}: LiveShareMessageProps): JSX.Element {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  return (
    <div
      className="group/live-share-message flex max-w-2xl gap-2 self-start py-1"
      data-testid="live-share-message"
    >
      <DisplayAvatar name={authorName} size="md" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2 text-s">
          <span
            className={`truncate font-medium fg-primary ${REPLAY_BLOCK_CLASS}`}
          >
            {authorName}
          </span>
          <span className="shrink-0 fg-tertiary">
            {formatRelativeTime(createdAt, now)}
          </span>
          {authorRemoved && <Badge>No longer has access</Badge>}
        </div>
        {replyTo !== null && (
          <p
            className={`truncate text-s fg-tertiary ${REPLAY_BLOCK_CLASS}`}
            data-testid="live-share-message-reply-to"
          >
            Reply to “{replyTo}”
          </p>
        )}
        <p
          className={`whitespace-pre-wrap break-words text-pretty text-m fg-primary ${REPLAY_BLOCK_CLASS}`}
        >
          {body}
        </p>
        {(onAttach !== undefined || onDelete !== undefined) && (
          <div className="flex gap-1 opacity-0 transition-opacity group-focus-within/live-share-message:opacity-100 group-hover/live-share-message:opacity-100">
            {onAttach !== undefined && (
              <Button
                variant="secondary"
                size="compact"
                data-testid="live-share-message-attach"
                onClick={onAttach}
              >
                Attach to prompt
              </Button>
            )}
            {onDelete !== undefined && (
              <Button
                variant="ghost"
                size="compact"
                data-testid="live-share-message-delete"
                onClick={(): void => setConfirmingDelete(true)}
              >
                Delete
              </Button>
            )}
          </div>
        )}
      </div>
      {confirmingDelete && onDelete !== undefined ? (
        <ConfirmDialog
          title="Delete this message?"
          message="It's removed for everyone in this chat."
          confirmLabel="Delete message"
          destructive
          dataTestId="live-share-message-delete-confirm"
          onConfirm={(): void => {
            setConfirmingDelete(false);
            onDelete();
          }}
          onCancel={(): void => setConfirmingDelete(false)}
        />
      ) : null}
    </div>
  );
}

/** The quote's label: "Quoted Priya's message" (D25). */
export function liveShareQuoteLabel(authorName: string | null): string {
  return authorName === null
    ? 'Quoted a message'
    : `Quoted ${authorName}'s message`;
}

/**
 * The chip an attached quote shows, in the owner's composer (removable;
 * removing never sends) and on the sent message.
 */
export function LiveShareQuoteReference({
  authorName,
  onRemove,
}: {
  readonly authorName: string | null;
  readonly onRemove?: () => void;
}): JSX.Element {
  const label = liveShareQuoteLabel(authorName);
  return (
    <span className={REPLAY_BLOCK_CLASS}>
      <Chip
        icon={MessageIcon}
        data-testid="live-share-quote-chip"
        {...(onRemove !== undefined && {
          onRemove,
          removeLabel: 'Remove quote',
          removeTestId: 'live-share-quote-chip-remove',
        })}
      >
        {label}
      </Chip>
    </span>
  );
}
