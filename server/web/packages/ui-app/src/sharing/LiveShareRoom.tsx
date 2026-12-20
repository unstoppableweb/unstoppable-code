'use client';

import {
  Button,
  ChatComposerToolbarChip,
  Chip,
  DisplayAvatar,
  Divider,
  MenuItem,
  MenuLabel,
  Popover,
} from '@canopy/ui-shared/components';
import {
  AgentIcon,
  ChevronDownIcon,
  MessageIcon,
  UserGroupIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { formatClockTimestamp } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { useRef, useState, type JSX, type Ref } from 'react';
import { liveSharePresenceLabel } from './LiveShareButton';
import {
  LiveSharePersonName,
  type LiveSharePersonIdentity,
} from './live-share-people';
import {
  liveShareRoomAttachedLabel,
  type LiveShareRecipient,
} from './live-share-room';

/*
 * Live share room mode's shared pieces (CAN-10563): the composer's presence
 * strip and the list it opens, the `@` menu, the recipient chip, the room
 * messages an `@agent` send attaches, and the chat's arrival and departure
 * line. Host-neutral: each host supplies who is where and what happens on a
 * pick. Names, emails and avatars stay out of session replay.
 */

/** Avatars the strip shows before "+N". */
const MAX_AVATARS = 3;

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

function Avatars({
  people,
}: {
  readonly people: readonly LiveShareRoomPerson[];
}): JSX.Element {
  const shown = people.slice(0, MAX_AVATARS);
  const more = people.length - shown.length;
  return (
    <span className={`flex items-center gap-0.5 ${REPLAY_BLOCK_CLASS}`}>
      {shown.map((person) => (
        <DisplayAvatar
          key={person.id}
          name={person.identity.displayName}
          image={person.identity.image}
          size="xs"
        />
      ))}
      {more > 0 && (
        <span
          className="text-2xs fg-secondary tabular-nums"
          data-testid="live-share-room-strip-more"
        >
          +{more}
        </span>
      )}
    </span>
  );
}

/**
 * Who is in the chat, above the owner's room-mode composer: up to three
 * avatars, then "+N", and "Sergii is here". With `notice` (people arrived
 * under an agent-mode draft) it says that instead. The avatars open the
 * presence list.
 */
export function LiveShareRoomStrip({
  people,
  entryName,
  notice = null,
}: {
  /** Everyone on the share, in this chat or not. */
  readonly people: readonly LiveShareRoomPerson[];
  /** The worktree's own name, for "Elsewhere in tarsier". */
  readonly entryName: string | null;
  readonly notice?: string | null;
}): JSX.Element | null {
  const here = people.filter((person) => person.where === 'here');
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label =
    notice ??
    liveSharePresenceLabel(here.map((person) => person.identity.displayName));
  if (label === null) return null;
  return (
    <div
      className="flex min-w-0 items-center gap-2 px-1 pb-1.5 text-xs fg-secondary"
      data-testid="live-share-room-strip"
    >
      <Button
        ref={anchorRef}
        variant="ghost"
        size="xs"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Who's in this chat"
        data-testid="live-share-room-strip-people"
        onClick={(): void => setOpen((value) => !value)}
      >
        <Avatars people={here} />
      </Button>
      <span
        className={`min-w-0 truncate ${REPLAY_BLOCK_CLASS}`}
        data-testid="live-share-room-strip-label"
      >
        {label}
      </span>
      <Popover
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="top-left"
        width="md"
        aria-label="Who's in this chat"
        data-testid="live-share-presence-popover"
      >
        <LiveSharePresenceList people={people} entryName={entryName} />
      </Popover>
    </div>
  );
}

/**
 * Who is where (CAN-10563): "In this chat" first, then "Elsewhere in
 * <worktree>" with the chat each person has open. People outside the
 * organization carry their email and External.
 */
export function LiveSharePresenceList({
  people,
  entryName,
}: {
  readonly people: readonly LiveShareRoomPerson[];
  readonly entryName: string | null;
}): JSX.Element {
  const here = people.filter((person) => person.where === 'here');
  const elsewhere = people.filter((person) => person.where === 'elsewhere');
  return (
    <div
      className="flex flex-col gap-0.5"
      data-testid="live-share-presence-room-list"
    >
      {here.length > 0 && <MenuLabel>In this chat</MenuLabel>}
      {here.map((person) => (
        <PersonRow key={person.id} person={person} />
      ))}
      {elsewhere.length > 0 && (
        <MenuLabel>
          {entryName ? `Elsewhere in ${entryName}` : 'Elsewhere'}
        </MenuLabel>
      )}
      {elsewhere.map((person) => (
        <PersonRow
          key={person.id}
          person={person}
          detail={person.chatTitle ? `In “${person.chatTitle}”` : null}
        />
      ))}
    </div>
  );
}

function PersonRow({
  person,
  detail = null,
}: {
  readonly person: LiveShareRoomPerson;
  readonly detail?: string | null;
}): JSX.Element {
  return (
    <div
      className="flex min-w-0 items-center gap-2 px-2 py-1.5 text-s"
      data-testid="live-share-presence-person"
    >
      <DisplayAvatar
        name={person.identity.displayName}
        image={person.identity.image}
        size="sm"
      />
      <span className="flex min-w-0 flex-col">
        <LiveSharePersonName identity={person.identity} />
        {detail !== null && (
          <span
            className={`truncate text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
          >
            {detail}
          </span>
        )}
      </span>
    </div>
  );
}

/** What a person row in the `@` menu says under their name. */
function mentionDetail(person: LiveShareRoomPerson): string {
  if (person.owner === true) return 'Owner · mention';
  return person.where === 'here' ? 'Here · mention' : 'Not here · mention';
}

/**
 * The `@` menu (CAN-10563): Agent first ("Answers in this chat"), then the
 * share's people. A mention only highlights the message for that person; it
 * never makes it private. For a viewer, Agent is shown disabled with who
 * can ask it.
 */
export function LiveShareMentionMenu({
  people,
  agentDisabledReason = null,
  activeIndex = 0,
  onPickAgent,
  onPickPerson,
}: {
  readonly people: readonly LiveShareRoomPerson[];
  /** "Only Aaron can ask the agent" for a viewer; null for the owner. */
  readonly agentDisabledReason?: string | null;
  /** The highlighted row, for keyboard selection. */
  readonly activeIndex?: number;
  readonly onPickAgent?: () => void;
  readonly onPickPerson: (person: LiveShareRoomPerson) => void;
}): JSX.Element {
  return (
    <div className="flex flex-col" data-testid="live-share-mention-menu">
      <MenuItem
        multiline
        disabled={agentDisabledReason !== null}
        selected={activeIndex === 0 && agentDisabledReason === null}
        data-testid="live-share-mention-agent"
        onMouseDown={(event): void => event.preventDefault()}
        onClick={(): void => onPickAgent?.()}
      >
        <span className="flex items-center gap-2">
          <AgentIcon size="md" aria-hidden="true" />
          <span className="flex flex-col items-start">
            <span>Agent</span>
            <span className="text-xs fg-tertiary">
              {agentDisabledReason ?? 'Answers in this chat'}
            </span>
          </span>
        </span>
      </MenuItem>
      {people.map((person, index) => (
        <MenuItem
          key={person.id}
          multiline
          selected={activeIndex === index + 1}
          data-testid="live-share-mention-person"
          onMouseDown={(event): void => event.preventDefault()}
          onClick={(): void => onPickPerson(person)}
        >
          <span className="flex min-w-0 items-center gap-2">
            <DisplayAvatar
              name={person.identity.displayName}
              image={person.identity.image}
              size="sm"
            />
            <span className="flex min-w-0 flex-col items-start">
              <LiveSharePersonName identity={person.identity} />
              <span className="text-xs fg-tertiary">
                {mentionDetail(person)}
              </span>
            </span>
          </span>
        </MenuItem>
      ))}
    </div>
  );
}

/**
 * Where the owner's room-mode message goes: "To everyone" (no turn starts)
 * or "To agent". It opens the `@` menu.
 */
export function LiveShareRecipientControl({
  recipient,
  open,
  onClick,
  buttonRef,
}: {
  readonly recipient: LiveShareRecipient;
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
 * The room messages an `@agent` send attaches, each removable before
 * sending; removing one leaves it out of the turn.
 */
export function LiveShareRoomAttachments({
  messages,
  onRemove,
}: {
  readonly messages: readonly LiveShareAttachedRoomMessage[];
  readonly onRemove: (commentId: string) => void;
}): JSX.Element | null {
  if (messages.length === 0) return null;
  return (
    <div
      className={`flex flex-wrap gap-1.5 px-1 pb-1.5 ${REPLAY_BLOCK_CLASS}`}
      data-testid="live-share-room-attachments"
    >
      {messages.map((message) => (
        <Chip
          key={message.commentId}
          icon={MessageIcon}
          onRemove={(): void => onRemove(message.commentId)}
          removeLabel={`Remove ${message.author.displayName}'s message`}
          removeTestId="live-share-room-attachment-remove"
          data-testid="live-share-room-attachment"
        >
          {excerpt(message.body)}
        </Chip>
      ))}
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
    <div
      className="flex items-center gap-3 py-1 text-2xs fg-tertiary"
      data-testid="live-share-presence-line"
    >
      <Divider className="flex-1" aria-hidden />
      <span className={REPLAY_BLOCK_CLASS}>
        {text} · {formatClockTimestamp(at, now)}
      </span>
      <Divider className="flex-1" aria-hidden />
    </div>
  );
}
