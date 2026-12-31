import { create } from 'zustand';
import type {
  LiveShareAttachedRoomMessage,
  LiveShareRoomPerson,
} from '@canopy/ui-app/sharing';

/*
 * Room mode for the owner's composer (CAN-10563). The chat that shows the
 * composer supplies who is on the share and where, the room messages an
 * `@agent` send may attach, and how to post a room message; `ChatInput`
 * reads it here. Null while nobody else is on the share, or where room mode
 * doesn't apply (web and phone Remote Control, a paired computer, a chat
 * that isn't shared): the composer then behaves as it always has.
 */

/** A room message an `@agent` send may attach, with when it was written. */
export interface LiveShareAttachableRoomMessage extends LiveShareAttachedRoomMessage {
  /** Unix ms. */
  readonly createdAt: number;
}

export interface LiveShareRoomComposerValue {
  readonly chatId: string;
  /** Everyone on the share with where they are; the owner isn't listed. */
  readonly people: readonly LiveShareRoomPerson[];
  /** The worktree's own name, for "Elsewhere in tarsier". */
  readonly entryName: string | null;
  /**
   * Room messages written since the agent's last reply, within the attach
   * budget, oldest first: what `@agent` attaches unless the owner removes it.
   */
  readonly attachable: readonly LiveShareAttachableRoomMessage[];
  /** Posts a room message; never starts a turn. */
  readonly post: (
    body: string,
  ) => Promise<{ readonly ok: true } | RoomPostRefusal>;
}

export interface RoomPostRefusal {
  readonly ok: false;
  readonly message: string;
}

interface RoomState {
  /** Each shown chat's room, by chat id. */
  readonly byChat: Readonly<Record<string, LiveShareRoomComposerValue>>;
}

/**
 * The room of each chat on screen. A store rather than a React context:
 * some hosts draw the composer beside the chat view, not inside it.
 */
const useLiveShareRoomStore = create<RoomState>(() => ({ byChat: {} }));

/** The chat view publishes its room; returns the cleanup. */
export function publishLiveShareRoom(
  room: LiveShareRoomComposerValue,
): () => void {
  useLiveShareRoomStore.setState((state) => ({
    byChat: { ...state.byChat, [room.chatId]: room },
  }));
  return (): void => {
    useLiveShareRoomStore.setState((state) => {
      if (state.byChat[room.chatId] !== room) return state;
      const byChat = { ...state.byChat };
      delete byChat[room.chatId];
      return { byChat };
    });
  };
}

/** The room of the chat a composer sends to, or null. */
export function useLiveShareRoomComposer(
  chatId: string | undefined,
): LiveShareRoomComposerValue | null {
  return useLiveShareRoomStore((state) =>
    chatId === undefined ? null : (state.byChat[chatId] ?? null),
  );
}

interface RemovedState {
  /** Room messages the owner removed from the next `@agent` send, per chat. */
  readonly byChat: Readonly<Record<string, readonly string[]>>;
  remove(chatId: string, commentId: string): void;
  clear(chatId: string): void;
}

/** Chips removed before Send stay removed until that send goes. */
export const useLiveShareRoomRemovedStore = create<RemovedState>((set) => ({
  byChat: {},
  remove: (chatId, commentId): void =>
    set((state) => ({
      byChat: {
        ...state.byChat,
        [chatId]: [...(state.byChat[chatId] ?? []), commentId],
      },
    })),
  clear: (chatId): void =>
    set((state) =>
      chatId in state.byChat
        ? {
            byChat: Object.fromEntries(
              Object.entries(state.byChat).filter(([id]) => id !== chatId),
            ),
          }
        : state,
    ),
}));
