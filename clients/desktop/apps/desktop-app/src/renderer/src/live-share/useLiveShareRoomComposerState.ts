import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { Editor, Transforms } from 'slate';
import {
  replaceTextBeforeCursor,
  textBeforeCursor,
} from '@canopy/ui-rich/editor';
import type { ChatEditor } from '@canopy/ui-rich';
import {
  LIVE_SHARE_AGENT_MODE,
  LIVE_SHARE_AGENT_TOKEN,
  liveShareDraftNotice,
  liveShareMentionName,
  liveShareMentionQuery,
  mentionsLiveShareAgent,
  nextLiveShareMode,
  type LiveShareComposerMode,
  type LiveShareModeState,
  type LiveShareRecipient,
  type LiveShareRoomPerson,
} from '@canopy/ui-app/sharing';
import {
  useLiveShareRoomComposer,
  useLiveShareRoomRemovedStore,
  type LiveShareAttachableRoomMessage,
  type LiveShareRoomComposerValue,
} from './live-share-room-context';

/*
 * The owner composer's room mode (CAN-10563): which mode it is in, where the
 * draft goes, the room messages an `@agent` send attaches, and the `@` menu.
 * The mode follows who is in the chat only while the composer is empty.
 */

/** People the `@` menu lists at most, after Agent. */
const MAX_MENTION_PEOPLE = 8;

export interface LiveShareRoomComposerState {
  readonly room: LiveShareRoomComposerValue;
  readonly mode: LiveShareComposerMode;
  readonly recipient: LiveShareRecipient;
  /** "Sergii joined. This message still goes to the agent." */
  readonly notice: string | null;
  /** What `@agent` attaches now, each removable. */
  readonly attachments: readonly LiveShareAttachableRoomMessage[];
  readonly removeAttachment: (commentId: string) => void;
  /** The send went: removed chips are forgotten. */
  readonly sent: () => void;
  /** The `@` menu, open while the caret is in an `@` word. */
  readonly mention: {
    readonly open: boolean;
    readonly people: readonly LiveShareRoomPerson[];
    readonly activeIndex: number;
    /** Closes the menu until the `@` word changes. */
    readonly dismiss: () => void;
    readonly pickAgent: () => void;
    readonly pickPerson: (person: LiveShareRoomPerson) => void;
    /** Handles the menu's keys; true when it took the event. */
    readonly onKeyDown: (event: KeyboardEvent) => boolean;
  };
  /** The recipient chip's copy of the same list. */
  readonly chipMenu: {
    readonly open: boolean;
    readonly setOpen: (open: boolean) => void;
    readonly pickAgent: () => void;
    readonly pickPerson: (person: LiveShareRoomPerson) => void;
  };
}

export function useLiveShareRoomComposerState(params: {
  readonly editor: ChatEditor;
  /** The chat this composer sends to. */
  readonly chatId: string | undefined;
  readonly draftText: string;
  /** Room mode may apply: a plain send, not an edit or a shell command. */
  readonly enabled: boolean;
  /** A scheduled send is drafted: it goes to the agent, as a command does. */
  readonly scheduled: boolean;
  /** Publishes an editor change made here. */
  readonly sync: () => void;
}): LiveShareRoomComposerState | null {
  const { editor, draftText, enabled, scheduled, sync } = params;
  const room = useLiveShareRoomComposer(params.chatId);
  const active = enabled ? room : null;
  const chatId = active?.chatId ?? null;
  const here = useMemo(
    () =>
      (active?.people ?? [])
        .filter((person) => person.where === 'here')
        .map((person) => ({
          id: person.id,
          name: person.identity.displayName,
        })),
    [active?.people],
  );
  const draftEmpty = draftText.trim() === '';
  // Settled from the previous state on each change; the rule is idempotent,
  // so a repeated render settles the same way.
  const modeRef = useRef<{ chatId: string | null; state: LiveShareModeState }>({
    chatId: null,
    state: LIVE_SHARE_AGENT_MODE,
  });
  const modeState = useMemo(() => {
    const previous =
      modeRef.current.chatId === chatId
        ? modeRef.current.state
        : LIVE_SHARE_AGENT_MODE;
    const next = nextLiveShareMode(previous, here, draftEmpty);
    modeRef.current = { chatId, state: next };
    return next;
  }, [chatId, draftEmpty, here]);

  const asksAgent = mentionsLiveShareAgent(draftText);
  // A command or a scheduled send is the agent's, whoever is here.
  const recipient: LiveShareRecipient =
    modeState.mode === 'agent' ||
    asksAgent ||
    scheduled ||
    draftText.trimStart().startsWith('/')
      ? 'agent'
      : 'everyone';

  const removed = useLiveShareRoomRemovedStore((state) =>
    chatId === null ? undefined : state.byChat[chatId],
  );
  const attachments = useMemo(
    () =>
      modeState.mode === 'room' && asksAgent && active
        ? active.attachable.filter(
            (message) => !(removed ?? []).includes(message.commentId),
          )
        : [],
    [active, asksAgent, modeState.mode, removed],
  );

  const before =
    active && modeState.mode === 'room' ? textBeforeCursor(editor) : null;
  const query = before === null ? null : liveShareMentionQuery(before);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [chipOpen, setChipOpen] = useState(false);
  const people = useMemo(() => {
    const all = active?.people ?? [];
    const needle = (query ?? '').toLowerCase();
    return all
      .filter((person) =>
        needle === ''
          ? true
          : person.identity.displayName.toLowerCase().includes(needle) ||
            person.identity.email.toLowerCase().startsWith(needle),
      )
      .sort((a, b) => Number(b.where === 'here') - Number(a.where === 'here'))
      .slice(0, MAX_MENTION_PEOPLE);
  }, [active?.people, query]);
  // Agent always leads the list; people follow.
  const mentionOpen = query !== null && before !== dismissed;

  const replaceQuery = useCallback(
    (token: string): void => {
      replaceTextBeforeCursor(
        editor,
        query === null ? 0 : query.length + 1,
        `${token} `,
      );
      setActiveIndex(0);
      sync();
    },
    [editor, query, sync],
  );
  const append = useCallback(
    (token: string): void => {
      Transforms.select(editor, Editor.end(editor, []));
      const text = Editor.string(editor, []);
      Transforms.insertText(
        editor,
        `${text === '' || /\s$/.test(text) ? '' : ' '}${token} `,
      );
      sync();
    },
    [editor, sync],
  );
  const personToken = (person: LiveShareRoomPerson): string =>
    `@${liveShareMentionName(person.identity.displayName)}`;

  const clearRemoved = useCallback((): void => {
    if (chatId !== null) useLiveShareRoomRemovedStore.getState().clear(chatId);
  }, [chatId]);

  if (active === null) return null;
  const rows = 1 + people.length;
  return {
    room: active,
    mode: modeState.mode,
    recipient,
    notice:
      modeState.mode === 'agent'
        ? liveShareDraftNotice(modeState.joined)
        : null,
    attachments,
    removeAttachment: (commentId): void => {
      useLiveShareRoomRemovedStore.getState().remove(active.chatId, commentId);
    },
    sent: clearRemoved,
    mention: {
      open: mentionOpen,
      people,
      activeIndex,
      dismiss: (): void => setDismissed(before),
      pickAgent: (): void => replaceQuery(LIVE_SHARE_AGENT_TOKEN),
      pickPerson: (person): void => replaceQuery(personToken(person)),
      onKeyDown: (event): boolean => {
        if (!mentionOpen) return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          setActiveIndex((index) => (index + step + rows) % rows);
          return true;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setDismissed(before);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          const index = Math.min(activeIndex, rows - 1);
          if (index === 0) replaceQuery(LIVE_SHARE_AGENT_TOKEN);
          else {
            const person = people[index - 1];
            if (person) replaceQuery(personToken(person));
          }
          return true;
        }
        return false;
      },
    },
    chipMenu: {
      open: chipOpen,
      setOpen: setChipOpen,
      pickAgent: (): void => {
        setChipOpen(false);
        if (!mentionsLiveShareAgent(Editor.string(editor, [])))
          append(LIVE_SHARE_AGENT_TOKEN);
      },
      pickPerson: (person): void => {
        setChipOpen(false);
        append(personToken(person));
      },
    },
  };
}
