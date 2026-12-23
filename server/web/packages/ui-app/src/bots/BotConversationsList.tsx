'use client';

import {
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  MESSAGING_CHANNELS,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import {
  CometSpinner,
  Menu,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerOptionTrailing,
  PickerSearchList,
  SegmentedControl,
  TitlebarIconButton,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  ChevronDownMediumIcon,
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
  /** A Task's chats, when it has more than one. */
  readonly chatCount?: number;
  /** The person pinned it: listed after the Primary, before the rest. */
  readonly pinned?: boolean;
  /** Epoch ms of its last message, else its creation; orders the list. */
  readonly lastActivityAt?: number;
}

/** The Primary chat's key in {@link BotConversation}. */
export const BOT_PRIMARY_CONVERSATION_KEY = 'primary';

/**
 * How many of the most recent conversations the list shows before its Show
 * all row. Messaging channels add a conversation per thread, so a Bot's list
 * grows without bound; the rest stay one search or one row away.
 */
export const BOT_CONVERSATIONS_RECENT_LIMIT = 50;

const SHOW_ALL_KEY = 'show-all';

/** A list row: a conversation, or the Show all row closing a capped list. */
type ListRow =
  | { readonly kind: 'conversation'; readonly conversation: BotConversation }
  | { readonly kind: 'show-all'; readonly hidden: number };

type ConversationFilter = 'all' | 'chat' | 'task' | 'channel' | 'attention';

function conversationLabel(conversation: BotConversation): string {
  return conversation.source.kind === 'primary'
    ? BOT_CONVERSATIONS_COPY.primaryChat
    : conversation.title;
}

/** Where a row lives, with a Task's chat count when it has several. */
function placeLabel(conversation: BotConversation): string {
  const source = sourceLabel(conversation.source);
  return conversation.source.kind === 'task' &&
    conversation.chatCount !== undefined &&
    conversation.chatCount > 1
    ? `${source} · ${BOT_CONVERSATIONS_COPY.taskChats(conversation.chatCount)}`
    : source;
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

function byRecency(a: BotConversation, b: BotConversation): number {
  return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
}

/** The Primary, then pinned conversations, then the rest; each most recent first. */
function orderConversations(
  conversations: readonly BotConversation[],
): BotConversation[] {
  const primary: BotConversation[] = [];
  const pinned: BotConversation[] = [];
  const rest: BotConversation[] = [];
  for (const conversation of conversations) {
    if (conversation.source.kind === 'primary') primary.push(conversation);
    else if (conversation.pinned === true) pinned.push(conversation);
    else rest.push(conversation);
  }
  return [...primary, ...pinned.sort(byRecency), ...rest.sort(byRecency)];
}

/** A row the cap never hides: it is pinned, shown, or has something for the person. */
function alwaysListed(
  conversation: BotConversation,
  shownKey: string | null,
): boolean {
  return (
    conversation.source.kind === 'primary' ||
    conversation.pinned === true ||
    conversation.key === shownKey ||
    conversation.needsAttention === true ||
    conversation.hasUnread === true ||
    conversation.working === true
  );
}

/**
 * The rows to list in order: every one when `showAll`, else the
 * {@link BOT_CONVERSATIONS_RECENT_LIMIT} most recent beside the ones always
 * listed, closed by a Show all row naming how many it holds back.
 */
function cappedRows(
  ordered: readonly BotConversation[],
  shownKey: string | null,
  showAll: boolean,
): ListRow[] {
  const rows: ListRow[] = [];
  let recent = 0;
  let hidden = 0;
  for (const conversation of ordered) {
    if (
      showAll ||
      alwaysListed(conversation, shownKey) ||
      recent < BOT_CONVERSATIONS_RECENT_LIMIT
    ) {
      if (!alwaysListed(conversation, shownKey)) recent += 1;
      rows.push({ kind: 'conversation', conversation });
    } else {
      hidden += 1;
    }
  }
  if (hidden > 0) rows.push({ kind: 'show-all', hidden });
  return rows;
}

function rowKey(row: ListRow): string {
  return row.kind === 'show-all' ? SHOW_ALL_KEY : row.conversation.key;
}

function rowLabel(row: ListRow): string {
  return row.kind === 'show-all'
    ? BOT_CONVERSATIONS_COPY.showAll
    : conversationLabel(row.conversation);
}

/**
 * Other conversations with something new, for the dot on the ⌄: a waiting
 * answer outranks unread replies. The shown conversation and the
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

export interface BotConversationsListProps {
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
  /** Escape in the search field. */
  readonly onEscape?: () => void;
  /** A control beside a row, outside it (a Task's Archive). */
  readonly renderRowEnd?: (conversation: BotConversation) => ReactNode;
  /** Lets a surrounding menu focus the search field once it is placed. */
  readonly searchRef?: RefObject<HTMLInputElement | null>;
  readonly testIdPrefix: string;
}

/**
 * A Bot's conversations (CAN-10248): the Primary chat pinned first under its
 * stable name, then the conversations the person pinned, then the Bot's
 * other chats, Tasks and messaging channel conversations, most recent first,
 * searchable and filtered by where they live or by a waiting answer. Past
 * {@link BOT_CONVERSATIONS_RECENT_LIMIT} it lists the most recent and those
 * with something for the person, then a Show all row; a search reaches all. Each row says in words whether it is unread, waiting on the person
 * or working. Opening one selects that real chat; nothing here creates,
 * renames or reads a conversation. Mounting it starts on All with an empty
 * search.
 */
export function BotConversationsList({
  botName,
  botGlyph,
  conversations,
  shownKey,
  onOpen,
  onEscape,
  renderRowEnd,
  searchRef,
  testIdPrefix,
}: BotConversationsListProps): JSX.Element {
  const [filter, setFilter] = useState<ConversationFilter>('all');
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const ordered = useMemo(
    () => orderConversations(conversations),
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
  // A search reaches every conversation; only the unsearched list is capped.
  const searching = query.trim() !== '';
  const rows = useMemo(
    (): readonly ListRow[] =>
      cappedRows(
        ordered.filter((conversation) =>
          matchesFilter(conversation, activeFilter),
        ),
        shownKey,
        showAll || searching,
      ),
    [activeFilter, ordered, searching, shownKey, showAll],
  );
  return (
    <PickerSearchList<ListRow>
      items={rows}
      getKey={rowKey}
      getLabel={rowLabel}
      query={query}
      onQueryChange={setQuery}
      filter={(row, next) =>
        row.kind === 'conversation' && matchesQuery(row.conversation, next)
      }
      searchLabel={BOT_CONVERSATIONS_COPY.searchLabel}
      placeholder={BOT_CONVERSATIONS_COPY.searchPlaceholder}
      listLabel={BOT_CONVERSATIONS_COPY.panelLabel(botName)}
      emptyLabel={BOT_CONVERSATIONS_COPY.noMatches}
      {...(onEscape === undefined ? {} : { onEscape })}
      {...(searchRef === undefined
        ? {}
        : { inputRef: searchRef, autoFocus: false })}
      data-testid={`${testIdPrefix}-list`}
      searchTestId={`${testIdPrefix}-search`}
      optionTestId={(row) =>
        row.kind === 'show-all'
          ? `${testIdPrefix}-show-all`
          : `${testIdPrefix}-row-${row.conversation.key}`
      }
      {...(shownKey === null ? {} : { selectedKey: shownKey })}
      onPick={(row) => {
        if (row.kind === 'show-all') setShowAll(true);
        else onOpen(row.conversation);
      }}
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
      renderItem={(row) => {
        if (row.kind === 'show-all')
          return (
            <>
              <PickerOptionLeading>
                <ChevronDownMediumIcon />
              </PickerOptionLeading>
              <PickerOptionContent>
                <PickerOptionLabel>
                  {BOT_CONVERSATIONS_COPY.showAll}
                </PickerOptionLabel>
                <PickerOptionDescription>
                  {BOT_CONVERSATIONS_COPY.hiddenCount(row.hidden)}
                </PickerOptionDescription>
              </PickerOptionContent>
            </>
          );
        const { conversation } = row;
        const state = stateLabel(conversation);
        const primary = conversation.source.kind === 'primary';
        return (
          <>
            <ConversationLeading
              conversation={conversation}
              botGlyph={botGlyph}
            />
            <PickerOptionContent>
              {/* A chat's or Task's title is user content; the Primary's
                  role name is ours. */}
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
                  ? placeLabel(conversation)
                  : `${placeLabel(conversation)} · ${state}`}
              </PickerOptionDescription>
            </PickerOptionContent>
            <ConversationTrailing conversation={conversation} />
          </>
        );
      }}
      {...(renderRowEnd === undefined
        ? {}
        : {
            renderRowEnd: (row) =>
              row.kind === 'conversation'
                ? renderRowEnd(row.conversation)
                : null,
          })}
    />
  );
}

export interface BotConversationsMenuButtonProps {
  readonly botName: string;
  /** The Bot's glyph at the row icon size, for its Primary chat row. */
  readonly botGlyph: ReactNode;
  readonly conversations: readonly BotConversation[];
  readonly shownKey: string | null;
  /** Picking a row; the menu closes. */
  readonly onOpen: (conversation: BotConversation) => void;
  readonly renderRowEnd?: (conversation: BotConversation) => ReactNode;
  /** Another conversation has something new: the button carries a dot. */
  readonly dot: boolean;
  /** What the dot means, spoken after the button's name. */
  readonly dotLabel: string;
  /** Each opening, for a host that loads what the list shows. */
  readonly onOpenMenu?: () => void;
  readonly testIdPrefix: string;
}

/**
 * The ⌄ at the end of a Bot page's tab strip, which lists the Bot's
 * conversations. It is the strip's own "All tabs" ⌄ (`PanelTabListButton`):
 * the same root, button, dot and menu, with {@link BotConversationsList}
 * inside. Each opening starts on All with an empty search.
 */
export function BotConversationsMenuButton({
  botName,
  botGlyph,
  conversations,
  shownKey,
  onOpen,
  renderRowEnd,
  dot,
  dotLabel,
  onOpenMenu,
  testIdPrefix,
}: BotConversationsMenuButtonProps): JSX.Element {
  const [open, setOpen] = useState(false);
  // A new list per opening, so its search and filter start afresh.
  const [opening, setOpening] = useState(0);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const changeOpen = (next: boolean): void => {
    if (next && !open) {
      setOpening((count) => count + 1);
      onOpenMenu?.();
    }
    setOpen(next);
  };
  const close = (): void => {
    setOpen(false);
    anchorRef.current?.focus({ preventScroll: true });
  };
  const label = dot
    ? `${BOT_CONVERSATIONS_COPY.open}, ${dotLabel}`
    : BOT_CONVERSATIONS_COPY.open;
  return (
    <div
      className="canopy-panel-tab-list-root"
      data-unread={dot || undefined}
      data-testid={`${testIdPrefix}-menu-root`}
    >
      <TitlebarIconButton
        ref={anchorRef}
        surface="panelTabStrip"
        icon={ChevronDownMediumIcon}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        holdHoverWhenExpanded
        data-testid={`${testIdPrefix}-menu`}
        onClick={(): void => changeOpen(!open)}
      />
      <Menu
        open={open}
        onOpenChange={changeOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        interaction="manual"
        role="dialog"
        aria-label={BOT_CONVERSATIONS_COPY.panelLabel(botName)}
        heightLimit={420}
        className="flex w-80 flex-col"
        data-testid={`${testIdPrefix}-menu-popup`}
        initialFocusRef={searchRef}
      >
        <BotConversationsList
          key={opening}
          botName={botName}
          botGlyph={botGlyph}
          conversations={conversations}
          shownKey={shownKey}
          onOpen={(conversation): void => {
            close();
            onOpen(conversation);
          }}
          onEscape={close}
          {...(renderRowEnd === undefined ? {} : { renderRowEnd })}
          searchRef={searchRef}
          testIdPrefix={testIdPrefix}
        />
      </Menu>
    </div>
  );
}
