import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { create } from 'zustand';
import { LIVE_COLLABORATION_JOIN_NOT_FOUND } from '@canopy/ui-app/sharing/live-collaboration-copy';
import { addToast } from '@/stores/toastStore';
import { LiveShareCommentChangeSchema } from '@canopy/protocol/canopy-core';
import {
  mentionsLiveSharePerson,
  type LiveShareRemoveFromSidebarResult,
} from '@canopy/ui-app/sharing';
import { z } from 'zod';
import type {
  LiveShareKeyedPerson,
  LiveShareSharedWithMeRow,
  LiveShareViewerEvent,
  LiveShareViewerStatus,
} from '@canopy/protocol/live-share';

export interface LiveShareConnectionState {
  readonly status: LiveShareViewerStatus;
  readonly title?: string;
  readonly viewing?: number;
  readonly serves?: readonly string[];
}

type FrameListener = (subscriptionId: string, frame: unknown) => void;

interface LiveShareViewerState {
  readonly rows: readonly LiveShareSharedWithMeRow[];
  readonly openGrantId: string | null;
  readonly connections: Readonly<Record<string, LiveShareConnectionState>>;
  readonly dismissed: ReadonlySet<string>;
  readonly people: Readonly<Record<string, readonly LiveShareKeyedPerson[]>>;
  readonly mentioned: Readonly<Record<string, readonly string[]>>;
  readonly hereByChat: Readonly<
    Record<string, Readonly<Record<string, readonly string[]>>>
  >;
}

export const useLiveShareViewerStore = create<LiveShareViewerState>(() => ({
  rows: [],
  openGrantId: null,
  connections: {},
  dismissed: new Set(),
  people: {},
  mentioned: {},
  hereByChat: {},
}));

const hereRetains = new Map<string, number>();
const hereRetainKey = (grantId: string, chatId: string): string =>
  `${grantId}\n${chatId}`;

export function retainLiveShareChatHere(
  grantId: string,
  chatId: string,
): () => boolean {
  const key = hereRetainKey(grantId, chatId);
  hereRetains.set(key, (hereRetains.get(key) ?? 0) + 1);
  let released = false;
  return (): boolean => {
    if (released) return false;
    released = true;
    const count = (hereRetains.get(key) ?? 1) - 1;
    if (count > 0) {
      hereRetains.set(key, count);
      return false;
    }
    hereRetains.delete(key);
    setLiveShareChatHere(grantId, chatId, null);
    return true;
  };
}

export function setLiveShareChatHere(
  grantId: string,
  chatId: string,
  keys: readonly string[] | null,
): void {
  if (keys !== null && !hereRetains.has(hereRetainKey(grantId, chatId))) return;
  useLiveShareViewerStore.setState((state) => {
    const chats = { ...(state.hereByChat[grantId] ?? {}) };
    if (keys === null) {
      if (!(chatId in chats)) return state;
      delete chats[chatId];
    } else chats[chatId] = keys;
    const hereByChat = { ...state.hereByChat };
    if (Object.keys(chats).length === 0) delete hereByChat[grantId];
    else hereByChat[grantId] = chats;
    return { hereByChat };
  });
}

const shownChats = new Map<string, Map<string, number>>();
let readerName: string | null = null;

export function showLiveShareChat(
  grantId: string,
  chatId: string,
  reader: string | null,
): () => void {
  readerName = reader;
  const chats = shownChats.get(grantId) ?? new Map<string, number>();
  chats.set(chatId, (chats.get(chatId) ?? 0) + 1);
  shownChats.set(grantId, chats);
  useLiveShareViewerStore.setState((state) => {
    const marked = state.mentioned[grantId] ?? [];
    if (!marked.includes(chatId)) return state;
    const rest = marked.filter((id) => id !== chatId);
    const mentioned = { ...state.mentioned };
    if (rest.length === 0) delete mentioned[grantId];
    else mentioned[grantId] = rest;
    return { mentioned };
  });
  return (): void => {
    const count = (chats.get(chatId) ?? 1) - 1;
    if (count > 0) chats.set(chatId, count);
    else chats.delete(chatId);
  };
}

const CommentEventSchema = z.object({
  kind: z.literal('item'),
  item: z.object({ change: LiveShareCommentChangeSchema }),
});

function noteMention(grantId: string, frame: unknown): void {
  if (readerName === null) return;
  const parsed = CommentEventSchema.safeParse(frame);
  if (!parsed.success) return;
  const { change } = parsed.data.item;
  if (change.type !== 'comment.created' || change.comment.own) return;
  const { chatId, body } = change.comment;
  if (shownChats.get(grantId)?.has(chatId) === true) return;
  if (!mentionsLiveSharePerson(body, readerName)) return;
  useLiveShareViewerStore.setState((state) => {
    const marked = state.mentioned[grantId] ?? [];
    return marked.includes(chatId)
      ? state
      : { mentioned: { ...state.mentioned, [grantId]: [...marked, chatId] } };
  });
}

const frameListeners = new Map<string, Set<FrameListener>>();

export function onLiveShareFrames(
  grantId: string,
  listener: FrameListener,
): () => void {
  const set = frameListeners.get(grantId) ?? new Set<FrameListener>();
  set.add(listener);
  frameListeners.set(grantId, set);
  return (): void => {
    set.delete(listener);
  };
}

export const LIVE_SHARE_JOIN_WAIT_MS = 30_000;

let pendingOpen: {
  readonly shareId: string;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;

function clearPendingOpen(): void {
  if (pendingOpen === null) return;
  clearTimeout(pendingOpen.timer);
  pendingOpen = null;
}

function openPendingShare(): void {
  if (pendingOpen === null) return;
  const { shareId } = pendingOpen;
  const row = useLiveShareViewerStore
    .getState()
    .rows.find((candidate) => candidate.shareId === shareId);
  if (row === undefined) return;
  clearPendingOpen();
  useLiveShareViewerStore.setState((state) => {
    if (!state.dismissed.has(row.grantId)) return state;
    const dismissed = new Set(state.dismissed);
    dismissed.delete(row.grantId);
    return { dismissed };
  });
  openLiveShare(row.grantId);
}

function requestOpenShare(shareId: string): void {
  clearPendingOpen();
  pendingOpen = {
    shareId,
    timer: setTimeout((): void => {
      pendingOpen = null;
      addToast(LIVE_COLLABORATION_JOIN_NOT_FOUND, 'info', undefined, {
        suppressOsNotification: true,
      });
    }, LIVE_SHARE_JOIN_WAIT_MS),
  };
  openPendingShare();
}

function apply(event: LiveShareViewerEvent): void {
  switch (event.type) {
    case 'sharedWithMe':
      useLiveShareViewerStore.setState({ rows: event.shares });
      openPendingShare();
      return;
    case 'openShare':
      requestOpenShare(event.shareId);
      return;
    case 'status':
      useLiveShareViewerStore.setState((state) => {
        const serves = event.serves ?? state.connections[event.grantId]?.serves;
        return {
          connections: {
            ...state.connections,
            [event.grantId]: {
              status: event.status,
              ...(event.title !== undefined && { title: event.title }),
              ...(event.viewing !== undefined && { viewing: event.viewing }),
              ...(serves !== undefined && { serves }),
            },
          },
          ...(event.people !== undefined && {
            people: { ...state.people, [event.grantId]: event.people },
          }),
        };
      });
      return;
    case 'frame':
      if (event.subscriptionId === 'comments')
        noteMention(event.grantId, event.frame);
      for (const listener of Array.from(
        frameListeners.get(event.grantId) ?? [],
      ))
        listener(event.subscriptionId, event.frame);
      return;
    case 'ownerPresenceChanged':
      return;
    case 'reset':
      useLiveShareViewerStore.setState({
        rows: [],
        openGrantId: null,
        connections: {},
        dismissed: new Set(),
        people: {},
        mentioned: {},
        hereByChat: {},
      });
      return;
  }
}

let started = false;

export function startLiveShareViewer(): void {
  if (started) return;
  started = true;
  window.api.liveShare.onEvent(apply);
  void window.api.liveShare
    .viewer({ type: 'list' })
    .then((result) => {
      if (!result.ok || !Array.isArray(result.value)) return;
      const rows: LiveShareSharedWithMeRow[] = result.value.filter(isRow);
      useLiveShareViewerStore.setState({ rows });
      openPendingShare();
    })
    .catch((error: unknown) => {
      reportClientAppError(error, { source: 'live-share-viewer' });
    });
}

function isRow(value: unknown): value is LiveShareSharedWithMeRow {
  return (
    typeof value === 'object' &&
    value !== null &&
    'grantId' in value &&
    typeof value.grantId === 'string' &&
    'title' in value &&
    typeof value.title === 'string'
  );
}

export function openLiveShare(grantId: string): void {
  useLiveShareViewerStore.setState({ openGrantId: grantId });
}

export function closeLiveShare(): void {
  if (useLiveShareViewerStore.getState().openGrantId === null) return;
  useLiveShareViewerStore.setState({ openGrantId: null });
}

export async function removeLiveShareFromSidebar(
  grantId: string,
): Promise<LiveShareRemoveFromSidebarResult> {
  const result = await window.api.liveShare.viewer({
    type: 'dismiss',
    grantId,
  });
  if (!result.ok) return { ok: false, message: result.message };
  useLiveShareViewerStore.setState((state) => ({
    openGrantId: state.openGrantId === grantId ? null : state.openGrantId,
    rows: state.rows.filter((row) => row.grantId !== grantId),
  }));
  return { ok: true };
}

export function dismissLiveShare(grantId: string): void {
  useLiveShareViewerStore.setState((state) => ({
    openGrantId: state.openGrantId === grantId ? null : state.openGrantId,
    dismissed: new Set([...state.dismissed, grantId]),
  }));
}
