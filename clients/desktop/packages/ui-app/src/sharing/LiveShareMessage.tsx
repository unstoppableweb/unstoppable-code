'use client';

import {
  BUBBLE_INFO_SURFACE_CLASS,
  BUBBLE_MUTED_SURFACE_CLASS,
  Badge,
  Button,
  CLEAN_ICON_BUTTON_VARIANT,
  Chip,
  ConfirmDialog,
  DisplayAvatar,
  MenuItem,
  MenuItemIcon,
  Tooltip,
  TurnFooterReveal,
  TurnFooterRow,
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

/**
 * A live share viewer's message in a shared chat (CAN-10119, D25; CAN-10561):
 * the author's avatar outside a bubble, their name and the time above it,
 * read as a reply when it answers a message, and an icon action row like an
 * agent turn's. Viewers never see it called a comment. Host-neutral: the
 * host supplies the actions it may offer (Attach to prompt and Delete for
 * the owner, Delete for the author).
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
  /** The owner's own room message, in the owner's chat: a "You" tag. */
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
  return (
    <div
      className={`group/turn flex max-w-2xl gap-2 self-start ${continued ? 'pb-1' : 'py-1'}`}
      data-testid="live-share-message"
      data-continued={continued || undefined}
    >
      {continued ? (
        // Keeps the bubble under the first message's, past its avatar.
        <span className="w-8 shrink-0" aria-hidden="true" />
      ) : (
        <DisplayAvatar
          name={identity.displayName}
          image={identity.image}
          size="md"
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <div
          className={
            continued
              ? 'sr-only'
              : 'flex min-w-0 max-w-full items-center gap-2 text-s'
          }
        >
          <LiveSharePersonName identity={identity} strong />
          {you && <Badge data-testid="live-share-message-you">You</Badge>}
          <Tooltip label={fullTime ?? time} disabled={fullTime === undefined}>
            <time
              className="shrink-0 fg-tertiary tabular-nums"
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
          {identity.removed && <Badge>No longer has access</Badge>}
        </div>
        <div
          className={`${mentionsReader ? BUBBLE_INFO_SURFACE_CLASS : BUBBLE_MUTED_SURFACE_CLASS} flex min-w-0 max-w-full flex-col gap-1`}
          data-testid="live-share-message-bubble"
          data-mentions-reader={mentionsReader || undefined}
        >
          {replyTo !== null && (
            <p
              className={`truncate text-s fg-tertiary ${REPLAY_BLOCK_CLASS}`}
              data-testid="live-share-message-reply-to"
            >
              Reply to “{replyTo}”
            </p>
          )}
          <p
            className={`whitespace-pre-wrap break-words text-pretty text-s fg-primary ${REPLAY_BLOCK_CLASS}`}
          >
            {body}
          </p>
        </div>
        {(onAttach !== undefined ||
          onDelete !== undefined ||
          onSendToAgent !== undefined) && (
          // An agent turn's action row: icon buttons, shown on hover or
          // focus.
          <TurnFooterRow
            variant="actions"
            data-testid="live-share-message-actions"
          >
            <TurnFooterReveal completed>
              {onSendToAgent !== undefined && (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="live-share-message-send-to-agent"
                  onClick={onSendToAgent}
                >
                  <AgentIcon size="sm" aria-hidden="true" />
                  Send to agent
                </Button>
              )}
              {onAttach !== undefined && (
                <Tooltip label="Attach to prompt">
                  <Button
                    variant={CLEAN_ICON_BUTTON_VARIANT}
                    size="sm"
                    iconOnly
                    aria-label="Attach to prompt"
                    data-testid="live-share-message-attach"
                    onClick={onAttach}
                  >
                    <MessageIcon size="sm" aria-hidden="true" />
                  </Button>
                </Tooltip>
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
            </TurnFooterReveal>
          </TurnFooterRow>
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
