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

/**
 * The viewer's live shares on this desktop (CAN-10120): the "Shared with
 * you" rows, which one is open, and each connection's state. Fed by main's
 * viewer service; viewer surfaces depend only on a live grant (D27).
 */
export interface LiveShareConnectionState {
  readonly status: LiveShareViewerStatus;
  readonly title?: string;
  readonly viewing?: number;
  /**
   * What the owner's computer serves this view (CAN-10565): `room` for room
   * mode (CAN-10563) among them.
   */
  readonly serves?: readonly string[];
}

type FrameListener = (subscriptionId: string, frame: unknown) => void;

interface LiveShareViewerState {
  readonly rows: readonly LiveShareSharedWithMeRow[];
  readonly openGrantId: string | null;
  readonly connections: Readonly<Record<string, LiveShareConnectionState>>;
  /** Rows the person removed from the sidebar after losing access. */
  readonly dismissed: ReadonlySet<string>;
  /**
   * Each share's accepted people, by key, from its host's last hello that
   * named them (CAN-10562): their registered names and avatars for its
   * bubbles. Kept across reconnects; a host on an earlier version names none.
   */
  readonly people: Readonly<Record<string, readonly LiveShareKeyedPerson[]>>;
  /**
   * Shares whose room mentioned this person (`@Priya`) in a chat they
   * didn't have open (CAN-10563): their "Shared with you" row is marked
   * until they open that chat.
   */
  readonly mentioned: Readonly<Record<string, readonly string[]>>;
  /**
   * Who is in each chat a share's view has open (CAN-10560), from each
   * chat's `viewer.here` stream: grant id, then chat id, then person keys.
   * The viewer's bar shows them.
   */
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

/**
 * How many chat views show each (grant, chat) now. The same chat can sit in
 * two panes of a followed layout; its entry goes only when the last closes.
 */
const hereRetains = new Map<string, number>();
const hereRetainKey = (grantId: string, chatId: string): string =>
  `${grantId}\n${chatId}`;

/**
 * A chat view shows this chat. Returns the release for when it stops, which
 * says whether it was the last view of the chat (so its stream can close).
 */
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

/**
 * Who is in one open chat now; `null` removes its entry. People for a chat
 * no view shows are dropped (a frame that arrived after it closed).
 */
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

/** The chats each share shows now, and the reader's name (CAN-10563). */
const shownChats = new Map<string, Map<string, number>>();
let readerName: string | null = null;

/**
 * A chat view shows this chat: a mention there is seen, and one that marked
 * the row is cleared. Returns the function to call when it stops showing it.
 */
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

/** Marks the row when the room mentions the reader in a chat not shown. */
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

/** Frames of one share's open streams. */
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

/**
 * How long the invite email's Join waits for its share to be listed: main
 * reads the list again as it delivers the link, which claims an invite the
 * account can now take.
 */
export const LIVE_SHARE_JOIN_WAIT_MS = 30_000;

/**
 * The share the invite email's Join asked for (CAN-10741), until the list
 * holds it or the wait ends. Only a listed share opens, and only for this
 * one request: a share listed later doesn't open over the person's work.
 */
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
  // Join asked for it, so a row hidden here comes back with the view.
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
        // Kept across a reconnect's statuses until the next hello says.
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
      // A pending Join outlives an account change: someone signed out when
      // Join arrived signs in, and only the new account's own list can match
      // it, so the entry opens once that list holds it.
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

/** Subscribes to main's pushes and reads the list once. Idempotent. */
export function startLiveShareViewer(): void {
  if (started) return;
  started = true;
  window.api.liveShare.onEvent(apply);
  void window.api.liveShare
    .viewer({ type: 'list' })
    .then((result) => {
      if (!result.ok || !Array.isArray(result.value)) return;
      // main's own rows, as it pushes them in `sharedWithMe`.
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
  // Every navigation calls this: with no share open, notify no subscriber.
  if (useLiveShareViewerStore.getState().openGrantId === null) return;
  useLiveShareViewerStore.setState({ openGrantId: null });
}

/**
 * Removes a share from this person's sidebar on the web (CAN-10738): every
 * one of their desktops stops listing it, and the owner's grant stands.
 */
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
