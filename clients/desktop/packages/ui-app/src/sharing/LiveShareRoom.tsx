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

export interface LiveShareRoomPerson {
  readonly id: string;
  readonly identity: LiveSharePersonIdentity;
  readonly where: 'here' | 'elsewhere' | 'away';
  readonly chatTitle?: string | null;
  readonly owner?: boolean;
}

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

export function LiveShareMentionMenu({
  people,
  agentDisabledReason = null,
  activeIndex = 0,
  absenceKnown = false,
  onPickAgent,
  onPickPerson,
}: {
  readonly people: readonly LiveShareRoomPerson[];
  readonly agentDisabledReason?: string | null;
  readonly activeIndex?: number;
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

export function LiveShareRecipientControl({
  recipient,
  here,
  open,
  onClick,
  buttonRef,
}: {
  readonly recipient: LiveShareRecipient;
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

export function LiveSharePresenceDivider({
  text,
  at,
  now,
}: {
  readonly text: string;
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
