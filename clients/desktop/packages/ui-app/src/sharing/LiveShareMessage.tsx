'use client';

import {
  BUBBLE_INFO_SURFACE_CLASS,
  Button,
  Chip,
  ConfirmDialog,
  DisplayAvatar,
  MenuItem,
  MenuItemIcon,
  RowActionButton,
  RowActionTray,
  Tooltip,
  TurnMoreMenu,
} from '@canopy/ui-shared/components';
import {
  AgentIcon,
  MessageIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  completionStampTooltip,
  formatClockTimestamp,
} from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useState, type JSX } from 'react';
import {
  LiveSharePersonName,
  liveShareAuthorIdentity,
  type LiveSharePersonIdentity,
} from './live-share-people';

/*
 * The row's own vertical spacing, against the spec's rhythm: a run's
 * messages 4px apart, one person's last words to the next byline 12px. Each
 * row is its own transcript item, and the transcript's virtual window puts
 * 8px (`gap-2`) between items. So a row keeps 4px under its words (4 + 8 =
 * 12 to the next person), and a continued row pulls up 8px (4 + 8 - 8 = 4).
 * A mention's surface brings its own padding and keeps only the pull.
 */
const ROW_RHYTHM_FIRST = 'pb-1';
const ROW_RHYTHM_CONTINUED = '-mt-2 pb-1';
const ROW_RHYTHM_CONTINUED_SURFACE = '-mt-2';

/**
 * A room message in a shared chat (CAN-10119, D25; CAN-10561; CAN-10560): a
 * row with the author's avatar, a byline (name, time) and plain text, read
 * as a reply when it answers a message. Its actions float at the end of its
 * first line. Viewers never see it called a comment. Host-neutral: the host
 * supplies the actions it may offer (Attach to prompt and Delete for the
 * owner, Send to agent on the owner's own, Delete for the author).
 */
export interface LiveShareMessageProps {
  /** The email the message was recorded under (D8). */
  readonly authorName: string;
  /**
   * Who wrote it, looked up among the share's people (CAN-10562): their
   * registered name and avatar. Without it, the recorded email.
   */
  readonly author?: LiveSharePersonIdentity;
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
  /**
   * The owner's own room message, for a forgotten `@agent` (CAN-10563):
   * starts a turn with its text.
   */
  readonly onSendToAgent?: () => void;
  /** The reader's own room message: "(you)" after the name. */
  readonly you?: boolean;
  /**
   * The next message in a run from the same person (CAN-10563): it stacks
   * under the first one's name and avatar.
   */
  readonly continued?: boolean;
  /** It mentions the person reading (`@Priya`): highlighted for them. */
  readonly mentionsReader?: boolean;
  /** The clock the time is read against; now by default. */
  readonly now?: number;
}

export function LiveShareMessage({
  authorName,
  author,
  createdAt,
  body,
  authorRemoved = false,
  replyTo = null,
  onAttach,
  onDelete,
  onSendToAgent,
  you = false,
  continued = false,
  mentionsReader = false,
  now,
}: LiveShareMessageProps): JSX.Element {
  const identity =
    author ?? liveShareAuthorIdentity([], authorName, authorRemoved);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // Absolute, like an agent turn's stamp: a relative time here never moved
  // on from "0 seconds ago" (CAN-10561).
  const time = formatClockTimestamp(createdAt, now);
  const fullTime = completionStampTooltip(createdAt, undefined, now);
  const firstLine = (
    <div
      className={continued ? 'sr-only' : 'flex min-w-0 items-baseline gap-2'}
    >
      <LiveSharePersonName
        identity={identity}
        strong
        muted={identity.removed}
      />
      {you && (
        <span className="fg-tertiary" data-testid="live-share-message-you">
          (you)
        </span>
      )}
      <Tooltip label={fullTime ?? time} disabled={fullTime === undefined}>
        <time
          className="shrink-0 text-xs fg-tertiary tabular-nums"
          dateTime={
            Number.isFinite(createdAt)
              ? new Date(createdAt).toISOString()
              : undefined
          }
          data-testid="live-share-message-time"
        >
          {time}
        </time>
      </Tooltip>
      {identity.removed && (
        <span className="text-xs fg-tertiary">No longer has access</span>
      )}
    </div>
  );
  const words = (
    <p
      className={`whitespace-pre-wrap break-words text-pretty text-s leading-relaxed fg-primary ${REPLAY_BLOCK_CLASS}`}
      data-testid="live-share-message-body"
    >
      {body}
    </p>
  );
  const reply = replyTo !== null && (
    <p
      className={`truncate text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
      data-testid="live-share-message-reply-to"
    >
      Reply to “{replyTo}”
    </p>
  );
  const actions = (onAttach !== undefined ||
    onDelete !== undefined ||
    onSendToAgent !== undefined) && (
    // Floats at the end of the first line on hover or focus (always on
    // touch), so no row is reserved under a message.
    <RowActionTray testId="live-share-message-actions" forceVisible={menuOpen}>
      {onSendToAgent !== undefined && (
        <Button
          variant="ghost"
          size="sm"
          leadingIcon
          data-testid="live-share-message-send-to-agent"
          onClick={onSendToAgent}
        >
          <AgentIcon size="sm" aria-hidden="true" />
          Send to agent
        </Button>
      )}
      {onAttach !== undefined && (
        <RowActionButton
          label="Attach to prompt"
          testId="live-share-message-attach"
          onClick={onAttach}
        >
          <MessageIcon size="sm" aria-hidden="true" />
        </RowActionButton>
      )}
      {onDelete !== undefined && (
        <TurnMoreMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          dataTestId="live-share-message-more"
        >
          <MenuItem
            data-testid="live-share-message-delete"
            onClick={(): void => {
              setMenuOpen(false);
              setConfirmingDelete(true);
            }}
          >
            <MenuItemIcon>
              <TrashIcon aria-hidden="true" />
            </MenuItemIcon>
            Delete
          </MenuItem>
        </TurnMoreMenu>
      )}
    </RowActionTray>
  );
  return (
    // A row, not a bubble: a bubble means a prompt to the agent. The
    // transcript row already insets it 12px, so the avatar sits on the 12
    // line and the words on the 52 line. A mention of the reader takes the
    // info surface, edge to edge: its own 12px replaces the row's.
    <div
      className={`group relative flex w-full min-w-0 gap-2 ${
        mentionsReader ? `-mx-3 ${BUBBLE_INFO_SURFACE_CLASS}` : ''
      } ${
        mentionsReader
          ? continued
            ? ROW_RHYTHM_CONTINUED_SURFACE
            : ''
          : continued
            ? ROW_RHYTHM_CONTINUED
            : ROW_RHYTHM_FIRST
      }`}
      data-testid="live-share-message"
      data-continued={continued || undefined}
      data-mentions-reader={mentionsReader || undefined}
    >
      {continued ? (
        <span className="w-8 shrink-0" aria-hidden="true" />
      ) : (
        <DisplayAvatar
          name={identity.displayName}
          image={identity.image}
          size="lg"
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {continued && firstLine}
        <div className="relative flex min-h-5 min-w-0 items-center">
          {continued ? (reply === false ? words : reply) : firstLine}
          {actions}
        </div>
        {!continued && reply}
        {(!continued || reply !== false) && words}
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
