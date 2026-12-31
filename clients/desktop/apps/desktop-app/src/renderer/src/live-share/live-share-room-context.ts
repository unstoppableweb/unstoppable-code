import { create } from 'zustand';
import type {
  LiveShareAttachedRoomMessage,
  LiveShareRoomPerson,
} from '@canopy/ui-app/sharing';

export interface LiveShareAttachableRoomMessage extends LiveShareAttachedRoomMessage {
  readonly createdAt: number;
}

export interface LiveShareRoomComposerValue {
  readonly chatId: string;
  readonly people: readonly LiveShareRoomPerson[];
  readonly entryName: string | null;
  readonly attachable: readonly LiveShareAttachableRoomMessage[];
  readonly post: (
    body: string,
  ) => Promise<{ readonly ok: true } | RoomPostRefusal>;
}

export interface RoomPostRefusal {
  readonly ok: false;
  readonly message: string;
}

interface RoomState {
  readonly byChat: Readonly<Record<string, LiveShareRoomComposerValue>>;
}

const useLiveShareRoomStore = create<RoomState>(() => ({ byChat: {} }));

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

export function useLiveShareRoomComposer(
  chatId: string | undefined,
): LiveShareRoomComposerValue | null {
  return useLiveShareRoomStore((state) =>
    chatId === undefined ? null : (state.byChat[chatId] ?? null),
  );
}

interface RemovedState {
  readonly byChat: Readonly<Record<string, readonly string[]>>;
  remove(chatId: string, commentId: string): void;
  clear(chatId: string): void;
}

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
