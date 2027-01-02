import type { RemoteControlStandaloneWorkEntryFields } from '@canopy/protocol';
import {
  orderSidebarRows,
  toRecencyMs,
  workEntryRecencyMs,
  type SidebarSortMode,
  type SidebarWorkEntryOrderRow,
} from './sidebar-ordering';

export interface GroupableStandaloneChat extends RemoteControlStandaloneWorkEntryFields {
  localId: string;
  projectLocalId: string;
  title: string;
  lastMessageAt?: string;
  createdAt?: string;
  archived?: boolean;
  hasActiveChat?: boolean;
  backgroundTasks?: number;
  hasUnread?: boolean;
}

export interface StandaloneWorkEntryRow<
  T extends GroupableStandaloneChat = GroupableStandaloneChat,
> extends SidebarWorkEntryOrderRow {
  key: string;
  projectLocalId: string;
  workEntryId: string;
  hasWorkEntry: boolean;
  title: string;
  status: 'active' | 'done';
  pinned: boolean;
  order?: number;
  hasActiveChat: boolean;
  backgroundTasks: number;
  hasUnread: boolean;
  chats: T[];
  unreadChats: T[];
  targetChat: T;
}

export interface GroupStandaloneChatsOptions {
  mode?: SidebarSortMode;
  hideEmptyWorkEntries?: { openChatId?: string | null };
}

interface MutableGroup<T extends GroupableStandaloneChat> {
  key: string;
  projectLocalId: string;
  workEntryId: string;
  hasWorkEntry: boolean;
  firstIndex: number;
  chats: T[];
}

function chatActivityMs(chat: GroupableStandaloneChat): number | undefined {
  return toRecencyMs(chat.lastMessageAt) ?? toRecencyMs(chat.createdAt);
}

function laterTimestamp(
  current: string | undefined,
  candidate: string | undefined,
): string | undefined {
  const candidateMs = toRecencyMs(candidate);
  if (candidateMs === undefined) return current;
  const currentMs = toRecencyMs(current);
  return currentMs === undefined || candidateMs > currentMs
    ? candidate
    : current;
}

function earlierTimestamp(
  current: string | undefined,
  candidate: string | undefined,
): string | undefined {
  const candidateMs = toRecencyMs(candidate);
  if (candidateMs === undefined) return current;
  const currentMs = toRecencyMs(current);
  return currentMs === undefined || candidateMs < currentMs
    ? candidate
    : current;
}

function firstDefined<T extends GroupableStandaloneChat, V>(
  chats: readonly T[],
  read: (chat: T) => V | undefined,
): V | undefined {
  for (const chat of chats) {
    const value = read(chat);
    if (value !== undefined) return value;
  }
  return undefined;
}

function newestChat<T extends GroupableStandaloneChat>(
  chats: readonly [T, ...T[]],
): T {
  let target = chats[0];
  let targetMs = chatActivityMs(target);
  for (const chat of chats) {
    const ms = chatActivityMs(chat);
    if (ms !== undefined && (targetMs === undefined || ms > targetMs)) {
      target = chat;
      targetMs = ms;
    }
  }
  return target;
}

function buildRow<T extends GroupableStandaloneChat>(
  group: MutableGroup<T>,
  first: T,
): StandaloneWorkEntryRow<T> {
  const chats: readonly [T, ...T[]] = [first, ...group.chats.slice(1)];
  const targetChat = newestChat(chats);
  let lastMessageAt: string | undefined;
  let lastTouchedAt: string | undefined;
  let chatCreatedAt: string | undefined;
  for (const chat of chats) {
    lastMessageAt = laterTimestamp(lastMessageAt, chat.workEntryLastMessageAt);
    lastMessageAt = laterTimestamp(lastMessageAt, chat.lastMessageAt);
    lastTouchedAt = laterTimestamp(lastTouchedAt, chat.workEntryLastTouchedAt);
    chatCreatedAt = earlierTimestamp(chatCreatedAt, chat.createdAt);
  }
  return {
    key: group.key,
    projectLocalId: group.projectLocalId,
    workEntryId: group.workEntryId,
    hasWorkEntry: group.hasWorkEntry,
    title:
      firstDefined(chats, (chat) => chat.workEntryTitle) ?? targetChat.title,
    status: chats.some((chat) => chat.workEntryStatus === 'done')
      ? 'done'
      : 'active',
    pinned: chats.some((chat) => chat.workEntryPinned === true),
    order: firstDefined(chats, (chat) => chat.workEntryOrder),
    createdAt:
      firstDefined(chats, (chat) => chat.workEntryCreatedAt) ?? chatCreatedAt,
    lastMessageAt,
    lastTouchedAt,
    hasActiveChat: chats.some((chat) => chat.hasActiveChat === true),
    backgroundTasks: chats.reduce(
      (total, chat) => total + (chat.backgroundTasks ?? 0),
      0,
    ),
    hasUnread: chats.some((chat) => chat.hasUnread === true),
    chats: [...chats],
    unreadChats: chats.filter((chat) => chat.hasUnread === true),
    targetChat,
  };
}

function compareManualOrder<T extends GroupableStandaloneChat>(
  left: { row: StandaloneWorkEntryRow<T>; firstIndex: number },
  right: { row: StandaloneWorkEntryRow<T>; firstIndex: number },
): number {
  const leftOrder = left.row.order;
  const rightOrder = right.row.order;
  if (leftOrder !== undefined && rightOrder !== undefined) {
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  } else if (leftOrder !== undefined) {
    return -1;
  } else if (rightOrder !== undefined) {
    return 1;
  }
  const leftCreated = toRecencyMs(left.row.createdAt);
  const rightCreated = toRecencyMs(right.row.createdAt);
  if (
    leftCreated !== undefined &&
    rightCreated !== undefined &&
    leftCreated !== rightCreated
  ) {
    return rightCreated - leftCreated;
  }
  return left.firstIndex - right.firstIndex;
}

export function groupStandaloneChatsIntoWorkEntries<
  T extends GroupableStandaloneChat,
>(
  chats: readonly T[],
  options: GroupStandaloneChatsOptions = {},
): StandaloneWorkEntryRow<T>[] {
  const groups = new Map<string, MutableGroup<T>>();
  chats.forEach((chat, index) => {
    if (chat.archived === true) return;
    const entryId = chat.workEntryId;
    const hasWorkEntry = entryId !== undefined && entryId.length > 0;
    const id = hasWorkEntry ? entryId : chat.localId;
    const key = `${chat.projectLocalId}:${hasWorkEntry ? 'entry' : 'chat'}:${id}`;
    const existing = groups.get(key);
    if (existing) {
      existing.chats.push(chat);
      return;
    }
    groups.set(key, {
      key,
      projectLocalId: chat.projectLocalId,
      workEntryId: id,
      hasWorkEntry,
      firstIndex: index,
      chats: [chat],
    });
  });

  const manual: { row: StandaloneWorkEntryRow<T>; firstIndex: number }[] = [];
  const hideEmpty = options.hideEmptyWorkEntries;
  for (const group of groups.values()) {
    const first = group.chats[0];
    if (first === undefined) continue;
    if (
      hideEmpty !== undefined &&
      group.hasWorkEntry &&
      !group.chats.some(
        (chat) =>
          chat.workEntryLastMessageAt !== undefined ||
          chat.workEntryPinned === true ||
          chat.localId === hideEmpty.openChatId,
      )
    )
      continue;
    manual.push({ row: buildRow(group, first), firstIndex: group.firstIndex });
  }
  manual.sort(compareManualOrder);

  return orderSidebarRows(
    manual.map((entry) => entry.row),
    {
      mode: options.mode,
      isPinned: (row) => row.pinned,
      recencyMs: workEntryRecencyMs,
    },
  );
}

export function hoistedPinnedChatKey(
  workspaceLocalId: string,
  workEntryId: string,
): string {
  return `${workspaceLocalId}/${workEntryId}`;
}

export function sidebarPinnedChatsContextKey(
  context:
    | { readonly kind: 'personal' }
    | { readonly kind: 'organization'; readonly organizationId: string }
    | undefined,
): string {
  return context?.kind === 'organization'
    ? `org:${context.organizationId}`
    : 'personal';
}

export interface OrderHoistedPinnedChatsOptions<T> {
  readonly mode: SidebarSortMode;
  readonly pinnedChatOrder?: readonly string[];
  readonly getKey: (item: T) => string;
  readonly getRecencyMs: (item: T) => number | undefined;
}

export function orderHoistedPinnedChats<T>(
  items: readonly T[],
  options: OrderHoistedPinnedChatsOptions<T>,
): T[] {
  if (items.length <= 1) return [...items];
  const indexed = items.map((item, index) => ({ item, index }));
  if (options.mode === 'last-updated') {
    indexed.sort((left, right) => {
      const leftMs = options.getRecencyMs(left.item);
      const rightMs = options.getRecencyMs(right.item);
      if (leftMs !== undefined && rightMs !== undefined) {
        if (leftMs !== rightMs) return rightMs - leftMs;
      } else if (leftMs !== undefined) {
        return -1;
      } else if (rightMs !== undefined) {
        return 1;
      }
      return left.index - right.index;
    });
    return indexed.map((entry) => entry.item);
  }
  const order = options.pinnedChatOrder;
  if (!order || order.length === 0) return [...items];
  const rankByKey = new Map<string, number>();
  order.forEach((key, rank) => {
    if (!rankByKey.has(key)) rankByKey.set(key, rank);
  });
  indexed.sort((left, right) => {
    const leftRank = rankByKey.get(options.getKey(left.item));
    const rightRank = rankByKey.get(options.getKey(right.item));
    if (leftRank !== undefined && rightRank !== undefined) {
      return leftRank - rightRank;
    }
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    return left.index - right.index;
  });
  return indexed.map((entry) => entry.item);
}
