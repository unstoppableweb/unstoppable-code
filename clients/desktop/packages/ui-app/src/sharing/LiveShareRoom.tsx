'use client';

import {
  AvatarStack,
  Button,
  ChatComposerToolbarChip,
  Chip,
  DisplayAvatar,
  MenuItem,
  MenuItemTrailing,
  MenuLabel,
  Popover,
  TranscriptEventMarker,
  type AvatarStackPerson,
} from '@canopy/ui-shared/components';
import {
  AgentIcon,
  ChevronDownIcon,
  CloseIcon,
  MessageIcon,
  UserGroupIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { formatClockTimestamp } from '@canopy/ui-shared/lib';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { Fragment, useRef, useState, type JSX, type Ref } from 'react';
import {
  LiveSharePersonRow,
  type LiveSharePersonIdentity,
} from './live-share-people';
import {
  liveShareRoomAttachedLabel,
  liveShareRoomMessagesLabel,
  type LiveShareRecipient,
} from './live-share-room';

/*
 * Live share room mode's shared pieces (CAN-10563, CAN-10560): the `@` list
 * the recipient chip also opens, the recipient chip, the room messages an
 * `@agent` send attaches, and the chat's arrival and departure line. Host-neutral: each host supplies who is where and what happens on a
 * pick. Names, emails and avatars stay out of session replay.
 */

/** A person on the share and where they are now. */
export interface LiveShareRoomPerson {
  /** Stable while they're on the share: their grant or person key. */
  readonly id: string;
  readonly identity: LiveSharePersonIdentity;
  /**
   * `here`: in this chat now. `elsewhere`: in another chat of the entry,
   * with its title when known. `away`: not in the share now.
   */
  readonly where: 'here' | 'elsewhere' | 'away';
  /** The chat they have open, for `elsewhere`. */
  readonly chatTitle?: string | null;
  /** The share's owner, in a viewer's `@` menu. */
  readonly owner?: boolean;
}

/** What a person's `@` list row says at its end, if anything. */
function mentionEnd(
  person: LiveShareRoomPerson,
  absenceKnown: boolean,
): string | null {
  if (person.owner === true) return 'Owner';
  if (person.where === 'elsewhere' && person.chatTitle)
    return `In “${person.chatTitle}”`;
  if (person.where === 'away' && absenceKnown) return 'Away';
  return null;
}

/**
 * The one list `@` and the recipient chip open (CAN-10563, CAN-10560): Agent
 * first ("Answers in this chat"), then the share's people on one line each,
 * in the order given, under "In this chat" and "Not in this chat". A mention
 * only highlights the message for that person; it never makes it private.
 * For a viewer, Agent is shown disabled with who can ask it.
 */
export function LiveShareMentionMenu({
  people,
  agentDisabledReason = null,
  activeIndex = 0,
  absenceKnown = false,
  onPickAgent,
  onPickPerson,
}: {
  /** In display order, the people here first: rows and keys follow it. */
  readonly people: readonly LiveShareRoomPerson[];
  /** "Only Aaron can ask the agent" for a viewer; null for the owner. */
  readonly agentDisabledReason?: string | null;
  /** The highlighted row, for keyboard selection: 0 is Agent. */
  readonly activeIndex?: number;
  /**
   * The list knows who is off the share (the owner's): they read "Away". A
   * viewer's does not, so it says nothing about them.
   */
  readonly absenceKnown?: boolean;
  readonly onPickAgent?: () => void;
  readonly onPickPerson: (person: LiveShareRoomPerson) => void;
}): JSX.Element {
  const firstHere = people.findIndex((person) => person.where === 'here');
  const firstAbsent = people.findIndex((person) => person.where !== 'here');
  return (
    <div className="flex flex-col" data-testid="live-share-mention-menu">
      <MenuItem
        disabled={agentDisabledReason !== null}
        selected={activeIndex === 0 && agentDisabledReason === null}
        data-testid="live-share-mention-agent"
        onMouseDown={(event): void => event.preventDefault()}
        onClick={(): void => onPickAgent?.()}
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <DisplayAvatar
            name="Agent"
            size="sm"
            glyph={<AgentIcon size="xs" aria-hidden="true" />}
          />
          <span className="min-w-0 truncate text-s">Agent</span>
          <MenuItemTrailing>
            {agentDisabledReason ?? 'Answers in this chat'}
          </MenuItemTrailing>
        </span>
      </MenuItem>
      {people.map((person, index) => {
        const end = mentionEnd(person, absenceKnown);
        return (
          <Fragment key={person.id}>
            {index === firstHere && <MenuLabel>In this chat</MenuLabel>}
            {index === firstAbsent && <MenuLabel>Not in this chat</MenuLabel>}
            <MenuItem
              selected={activeIndex === index + 1}
              data-testid="live-share-mention-person"
              onMouseDown={(event): void => event.preventDefault()}
              onClick={(): void => onPickPerson(person)}
            >
              <LiveSharePersonRow
                size="sm"
                identity={person.identity}
                presence={
                  person.where === 'here' || person.where === 'elsewhere'
                    ? 'here'
                    : null
                }
                {...(end !== null && {
                  end: (
                    <MenuItemTrailing>
                      {person.where === 'elsewhere' ? (
                        <span className={REPLAY_MASK_CLASS}>{end}</span>
                      ) : (
                        end
                      )}
                    </MenuItemTrailing>
                  ),
                })}
              />
            </MenuItem>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * Where the owner's room-mode message goes: "To everyone" (no turn starts)
 * or "To agent". It opens the `@` menu.
 */
export function LiveShareRecipientControl({
  recipient,
  here,
  open,
  onClick,
  buttonRef,
}: {
  readonly recipient: LiveShareRecipient;
  /** The people in this chat now: their avatars lead "To everyone". */
  readonly here: readonly LiveShareRoomPerson[];
  readonly open: boolean;
  readonly onClick: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement>;
}): JSX.Element {
  const agent = recipient === 'agent';
  return (
    <ChatComposerToolbarChip
      variant="capsule"
      {...(buttonRef !== undefined && { buttonRef })}
      icon={
        agent ? (
          <AgentIcon size="sm" aria-hidden="true" />
        ) : here.length > 0 ? (
          <AvatarStack
            size="xs"
            people={here.map((person) => ({
              id: person.id,
              name: person.identity.displayName,
              image: person.identity.image,
            }))}
          />
        ) : (
          <UserGroupIcon size="sm" aria-hidden="true" />
        )
      }
      label={agent ? 'To agent' : 'To everyone'}
      trailing={<ChevronDownIcon size={12} aria-hidden="true" />}
      active={agent}
      activeTone="accent"
      ariaLabel={agent ? 'To agent' : 'To everyone'}
      ariaHasPopup="menu"
      ariaExpanded={open}
      onClick={onClick}
      dataTestId="live-share-recipient-chip"
    />
  );
}

/** A room message an `@agent` send will attach, as its chip shows it. */
export interface LiveShareAttachedRoomMessage {
  readonly commentId: string;
  readonly author: LiveSharePersonIdentity;
  readonly body: string;
}

const EXCERPT_LENGTH = 48;

function excerpt(body: string): string {
  const text = body.replace(/\s+/g, ' ').trim();
  return text.length > EXCERPT_LENGTH
    ? `${text.slice(0, EXCERPT_LENGTH)}…`
    : text;
}

/**
 * The room messages an `@agent` send attaches (CAN-10560): one chip, led by
 * the authors' avatars, that opens a list where each can be removed before
 * sending; removing one leaves it out of the turn. The chip's own remove
 * takes them all out.
 */
export function LiveShareRoomAttachments({
  messages,
  onRemove,
}: {
  readonly messages: readonly LiveShareAttachedRoomMessage[];
  readonly onRemove: (commentId: string) => void;
}): JSX.Element | null {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  if (messages.length === 0) return null;
  const authors = new Map<string, AvatarStackPerson>();
  for (const message of messages)
    if (!authors.has(message.author.email))
      authors.set(message.author.email, {
        id: message.author.email,
        name: message.author.displayName,
        image: message.author.image,
      });
  const removeAll = (): void => {
    setOpen(false);
    for (const message of messages) onRemove(message.commentId);
  };
  return (
    <div
      className="flex flex-wrap gap-1.5 px-1 pb-1.5"
      data-testid="live-share-room-attachments"
    >
      <span ref={anchorRef} className="inline-flex">
        <Chip
          onClick={(): void => setOpen((value) => !value)}
          onRemove={removeAll}
          removeLabel="Remove all room messages"
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid="live-share-room-attachment"
        >
          <span className="flex items-center gap-1.5">
            <AvatarStack size="xs" people={[...authors.values()]} />
            {liveShareRoomMessagesLabel(messages.length)}
          </span>
        </Chip>
      </span>
      <Popover
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="top-left"
        width="lg"
        aria-label="Room messages the agent will read"
        data-testid="live-share-room-attachment-list"
      >
        <div className="flex flex-col">
          <MenuLabel>The agent will also read</MenuLabel>
          {messages.map((message) => (
            <div
              key={message.commentId}
              className="flex min-w-0 items-center gap-2 py-1 pr-1 pl-2"
            >
              <LiveSharePersonRow
                size="sm"
                presence={null}
                identity={message.author}
                detail={
                  <span className={REPLAY_BLOCK_CLASS}>
                    {excerpt(message.body)}
                  </span>
                }
              />
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={`Remove ${message.author.displayName}'s message`}
                data-testid="live-share-room-attachment-remove"
                onClick={(): void => {
                  // The last one going closes the list with the chip.
                  if (messages.length === 1) setOpen(false);
                  onRemove(message.commentId);
                }}
              >
                <CloseIcon size="sm" aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      </Popover>
    </div>
  );
}

/** "❝ 3 room messages attached" on a sent prompt. */
export function LiveShareRoomAttachedReference({
  count,
}: {
  readonly count: number;
}): JSX.Element {
  return (
    <Chip icon={MessageIcon} data-testid="live-share-room-attached-chip">
      {liveShareRoomAttachedLabel(count)}
    </Chip>
  );
}

/**
 * The chat's line when people arrive or leave: "Sergii joined · 11:02 AM",
 * "Dana joined · Sergii left". Shown live, never saved to the transcript.
 */
export function LiveSharePresenceDivider({
  text,
  at,
  now,
}: {
  readonly text: string;
  /** Unix ms. */
  readonly at: number;
  readonly now?: number;
}): JSX.Element {
  return (
    <TranscriptEventMarker
      icon={<UserGroupIcon size="sm" aria-hidden="true" />}
      dataTestId="live-share-presence-line"
    >
      <span className={REPLAY_BLOCK_CLASS}>{text}</span> ·{' '}
      {formatClockTimestamp(at, now)}
    </TranscriptEventMarker>
  );
}
