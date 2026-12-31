'use client';

import { useMemo, useState, type JSX, type ReactNode } from 'react';
import {
  MESSAGING_CHANNELS,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import {
  Button,
  CometSpinner,
  Count,
  Heading,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerOptionTrailing,
  PickerSearchList,
  SegmentedControl,
  Surface,
  Tooltip,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  CloseIcon,
  MessageIcon,
  PlusIcon,
  TaskIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { MessagingChannelMark } from '../settings/messaging/MessagingChannelMark';
import { BOT_CONVERSATIONS_COPY } from './bots-copy';

/**
 * Where one of a Bot's conversations lives (CAN-10248): its Primary chat, a
 * chat a person started beside it, a Task, or a messaging channel's
 * conversation.
 */
export type BotConversationSource =
  | { readonly kind: 'primary' }
  | { readonly kind: 'chat' }
  | { readonly kind: 'task' }
  | { readonly kind: 'channel'; readonly channel: MessagingChannelId };

/** One row of a Bot's Conversations, with its live state. */
export interface BotConversation {
  /** Unique among the Bot's conversations; the Primary's is `primary`. */
  readonly key: string;
  readonly source: BotConversationSource;
  /** The chat's or Task's own title; the Primary shows its role instead. */
  readonly title: string;
  readonly working?: boolean;
  readonly hasUnread?: boolean;
  /** A question or approval waits on the person. */
  readonly needsAttention?: boolean;
}

/** The Primary chat's key in {@link BotConversation}. */
export const BOT_PRIMARY_CONVERSATION_KEY = 'primary';

type ConversationFilter = 'all' | 'chat' | 'task' | 'channel' | 'attention';

function conversationLabel(conversation: BotConversation): string {
  return conversation.source.kind === 'primary'
    ? BOT_CONVERSATIONS_COPY.primaryChat
    : conversation.title;
}

function sourceLabel(source: BotConversationSource): string {
  switch (source.kind) {
    case 'primary':
      return BOT_CONVERSATIONS_COPY.primaryChatDetail;
    case 'chat':
      return BOT_CONVERSATIONS_COPY.sourceChat;
    case 'task':
      return BOT_CONVERSATIONS_COPY.sourceTask;
    case 'channel':
      return MESSAGING_CHANNELS[source.channel].label;
  }
}

/** The state a row names in words, beside its marker. */
function stateLabel(conversation: BotConversation): string | null {
  if (conversation.needsAttention === true)
    return BOT_CONVERSATIONS_COPY.needsAttention;
  if (conversation.hasUnread === true) return BOT_CONVERSATIONS_COPY.unread;
  if (conversation.working === true) return BOT_CONVERSATIONS_COPY.working;
  return null;
}

function matchesFilter(
  conversation: BotConversation,
  filter: ConversationFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'attention':
      return conversation.needsAttention === true;
    case 'chat':
      // The Primary is a chat too; the filter shows only once another chat
      // exists, so it never narrows the list to the Primary alone.
      return (
        conversation.source.kind === 'chat' ||
        conversation.source.kind === 'primary'
      );
    case 'task':
      return conversation.source.kind === 'task';
    case 'channel':
      return conversation.source.kind === 'channel';
  }
}

function matchesQuery(conversation: BotConversation, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  return `${conversationLabel(conversation)} ${sourceLabel(conversation.source)}`
    .toLowerCase()
    .includes(needle);
}

/**
 * Other conversations with something new, for the Conversations button: a
 * waiting answer outranks unread replies. The shown conversation and the
 * Primary, which the Bot's own row stands for, are left out.
 */
export function botConversationsCount(
  conversations: readonly BotConversation[],
  shownKey: string | null,
): { readonly count: number; readonly needsAttention: boolean } {
  const others = conversations.filter(
    (conversation) =>
      conversation.key !== shownKey && conversation.source.kind !== 'primary',
  );
  const waiting = others.filter(
    (conversation) => conversation.needsAttention === true,
  ).length;
  if (waiting > 0) return { count: waiting, needsAttention: true };
  return {
    count: others.filter((conversation) => conversation.hasUnread === true)
      .length,
    needsAttention: false,
  };
}

function ConversationLeading({
  conversation,
  botGlyph,
}: {
  readonly conversation: BotConversation;
  readonly botGlyph: ReactNode;
}): JSX.Element {
  switch (conversation.source.kind) {
    case 'primary':
      return <span className="inline-flex shrink-0">{botGlyph}</span>;
    case 'chat':
      return (
        <PickerOptionLeading>
          <ChatIcon />
        </PickerOptionLeading>
      );
    case 'task':
      return (
        <PickerOptionLeading>
          <TaskIcon />
        </PickerOptionLeading>
      );
    case 'channel':
      return (
        <PickerOptionLeading tone="primary">
          <MessagingChannelMark channel={conversation.source.channel} />
        </PickerOptionLeading>
      );
  }
}

function ConversationTrailing({
  conversation,
}: {
  readonly conversation: BotConversation;
}): JSX.Element | null {
  // The row's description names the state in words; the marker repeats it
  // at the row's end, where a scan of the list finds it.
  if (conversation.needsAttention === true)
    return (
      <PickerOptionTrailing>
        <Dot tone="attention" />
      </PickerOptionTrailing>
    );
  if (conversation.working === true)
    return (
      <PickerOptionTrailing>
        <CometSpinner tone="secondary" />
      </PickerOptionTrailing>
    );
  if (conversation.hasUnread === true)
    return (
      <PickerOptionTrailing>
        <Dot tone="unread" />
      </PickerOptionTrailing>
    );
  return null;
}

export interface BotConversationsPanelProps {
  readonly botName: string;
  /** The Bot's glyph at the row icon size, for its Primary chat row. */
  readonly botGlyph: ReactNode;
  /**
   * Every conversation of the Bot's the host can open, its Primary chat
   * included (pinned first whatever the order).
   */
  readonly conversations: readonly BotConversation[];
  /** The conversation the Bot page shows, marked as the current one. */
  readonly shownKey: string | null;
  readonly onOpen: (conversation: BotConversation) => void;
  readonly onClose: () => void;
  /** A control beside a row, outside it (a Task's Archive). */
  readonly renderRowEnd?: (conversation: BotConversation) => ReactNode;
  readonly testIdPrefix: string;
}

/**
 * A Bot's conversations beside its page (CAN-10248): the Primary chat pinned
 * first under its stable name, then the Bot's other chats, Tasks and
 * messaging channel conversations, searchable and filtered by where they
 * live or by a waiting answer. Each row says in words whether it is
 * unread, waiting on the person or working. Opening one selects that real
 * chat; nothing here creates, renames or reads a conversation.
 */
export function BotConversationsPanel({
  botName,
  botGlyph,
  conversations,
  shownKey,
  onOpen,
  onClose,
  renderRowEnd,
  testIdPrefix,
}: BotConversationsPanelProps): JSX.Element {
  const [filter, setFilter] = useState<ConversationFilter>('all');
  const ordered = useMemo(
    (): readonly BotConversation[] => [
      ...conversations.filter(
        (conversation) => conversation.source.kind === 'primary',
      ),
      ...conversations.filter(
        (conversation) => conversation.source.kind !== 'primary',
      ),
    ],
    [conversations],
  );
  // Only the filters with something to show, so none leads to an empty list.
  const filterOptions =
    useMemo((): SegmentedControlOption<ConversationFilter>[] => {
      const has = (next: ConversationFilter): boolean =>
        ordered.some((conversation) => matchesFilter(conversation, next));
      const options: SegmentedControlOption<ConversationFilter>[] = [
        { value: 'all', label: BOT_CONVERSATIONS_COPY.filterAll },
      ];
      if (ordered.some((conversation) => conversation.source.kind === 'chat'))
        options.push({
          value: 'chat',
          label: BOT_CONVERSATIONS_COPY.filterChats,
        });
      if (has('task'))
        options.push({
          value: 'task',
          label: BOT_CONVERSATIONS_COPY.filterTasks,
        });
      if (has('channel'))
        options.push({
          value: 'channel',
          label: BOT_CONVERSATIONS_COPY.filterChannels,
        });
      if (has('attention'))
        options.push({
          value: 'attention',
          label: BOT_CONVERSATIONS_COPY.filterAttention,
        });
      return options;
    }, [ordered]);
  // A filter whose last conversation left falls back to All.
  const activeFilter = filterOptions.some((option) => option.value === filter)
    ? filter
    : 'all';
  const filtered = useMemo(
    () =>
      ordered.filter((conversation) =>
        matchesFilter(conversation, activeFilter),
      ),
    [activeFilter, ordered],
  );
  return (
    <Surface
      as="section"
      // No edge of its own: the Bot page beside or below it draws its cards
      // with their own edges, at either width.
      variant="panel"
      aria-label={BOT_CONVERSATIONS_COPY.panelLabel(botName)}
      extent="parent"
      className="flex min-h-0 w-full flex-col"
      data-testid={`${testIdPrefix}-panel`}
    >
      <div className="flex shrink-0 items-center gap-1 px-3 pt-2 pb-1">
        <Heading level={2} variant="title" truncate className="min-w-0 flex-1">
          {BOT_CONVERSATIONS_COPY.open}
        </Heading>
        <Tooltip label={BOT_CONVERSATIONS_COPY.close}>
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={BOT_CONVERSATIONS_COPY.close}
            onClick={onClose}
            data-testid={`${testIdPrefix}-close`}
          >
            <CloseIcon size={16} aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>
      <div className="flex min-h-0 flex-1 flex-col px-1.5 pb-1.5">
        <PickerSearchList<BotConversation>
          items={filtered}
          getKey={(conversation) => conversation.key}
          getLabel={conversationLabel}
          filter={matchesQuery}
          searchLabel={BOT_CONVERSATIONS_COPY.searchLabel}
          placeholder={BOT_CONVERSATIONS_COPY.searchPlaceholder}
          listLabel={BOT_CONVERSATIONS_COPY.panelLabel(botName)}
          emptyLabel={BOT_CONVERSATIONS_COPY.noMatches}
          onEscape={onClose}
          data-testid={`${testIdPrefix}-list`}
          searchTestId={`${testIdPrefix}-search`}
          optionTestId={(conversation) =>
            `${testIdPrefix}-row-${conversation.key}`
          }
          {...(shownKey === null ? {} : { selectedKey: shownKey })}
          onPick={onOpen}
          header={
            filterOptions.length > 1 ? (
              <div className="px-1.5 pb-1.5">
                <SegmentedControl
                  value={activeFilter}
                  options={filterOptions}
                  onChange={setFilter}
                  label={BOT_CONVERSATIONS_COPY.filterLabel}
                  width="fill"
                  dataTestId={`${testIdPrefix}-filter`}
                />
              </div>
            ) : undefined
          }
          renderItem={(conversation) => {
            const state = stateLabel(conversation);
            const primary = conversation.source.kind === 'primary';
            return (
              <>
                <ConversationLeading
                  conversation={conversation}
                  botGlyph={botGlyph}
                />
                <PickerOptionContent>
                  {/* A chat's or Task's title is user content; the
                      Primary's role name is ours. */}
                  {primary ? (
                    <PickerOptionLabel>
                      {BOT_CONVERSATIONS_COPY.primaryChat}
                    </PickerOptionLabel>
                  ) : (
                    <PickerOptionLabel>
                      <span className={REPLAY_MASK_CLASS}>
                        {conversation.title}
                      </span>
                    </PickerOptionLabel>
                  )}
                  <PickerOptionDescription>
                    {state === null
                      ? sourceLabel(conversation.source)
                      : `${sourceLabel(conversation.source)} · ${state}`}
                  </PickerOptionDescription>
                </PickerOptionContent>
                <ConversationTrailing conversation={conversation} />
              </>
            );
          }}
          {...(renderRowEnd === undefined
            ? {}
            : { renderRowEnd: (conversation) => renderRowEnd(conversation) })}
        />
      </div>
    </Surface>
  );
}

export interface BotConversationsButtonProps {
  readonly open: boolean;
  readonly onToggle: () => void;
  /** `botConversationsCount` of the Bot's conversations. */
  readonly count: { readonly count: number; readonly needsAttention: boolean };
  /** The panel's id, for `aria-controls` while it shows. */
  readonly panelId?: string;
  readonly testId: string;
}

/**
 * The Bot page's Conversations button (CAN-10248): it opens and closes the
 * Bot's conversations beside the page, and counts the other conversations
 * waiting on the person, or else the unread ones.
 */
export function BotConversationsButton({
  open,
  onToggle,
  count,
  panelId,
  testId,
}: BotConversationsButtonProps): JSX.Element {
  return (
    <Button
      variant="ghost"
      size="compact"
      leadingIcon
      aria-expanded={open}
      {...(open && panelId !== undefined ? { 'aria-controls': panelId } : {})}
      onClick={onToggle}
      data-testid={testId}
    >
      <MessageIcon size={16} aria-hidden="true" />
      {BOT_CONVERSATIONS_COPY.open}
      {count.count > 0 && (
        <>
          <Count
            value={count.count}
            placement="icon"
            tone={count.needsAttention ? 'attention' : 'unread'}
            aria-hidden
            data-testid={`${testId}-count`}
          />
          <span className="sr-only">
            {`, ${BOT_CONVERSATIONS_COPY.countLabel(count.count, count.needsAttention)}`}
          </span>
        </>
      )}
    </Button>
  );
}

export interface BotNewChatButtonProps {
  readonly onNewChat: () => void;
  readonly testId: string;
}

/**
 * The Bot page's New chat (CAN-10248): a conversation beside the Primary
 * chat, which it never replaces; the Bot's row and its Primary chat row
 * still lead back.
 */
export function BotNewChatButton({
  onNewChat,
  testId,
}: BotNewChatButtonProps): JSX.Element {
  return (
    <Button
      variant="ghost"
      size="compact"
      leadingIcon
      onClick={onNewChat}
      data-testid={testId}
    >
      <PlusIcon size={16} aria-hidden="true" />
      {BOT_CONVERSATIONS_COPY.newChat}
    </Button>
  );
}
