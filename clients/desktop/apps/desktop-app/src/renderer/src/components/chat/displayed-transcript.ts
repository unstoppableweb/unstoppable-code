import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  findTaskReply,
  firstIndexPastGaps,
  type TaskReplyIdentity,
  type TaskReplyOrdinals,
  type TaskReplyRowLike,
  type TaskReplyTurnLike,
} from '@/lib/bot-task-results';

/**
 * The transcript a chat list is showing, live or archived (CAN-9060). Cards
 * inside it read its rows and reveal one of them through it, so a card in an
 * archived transcript resolves the same rows the person sees.
 */
export interface DisplayedTranscript {
  readonly messages: () => readonly TaskReplyRowLike[];
  /** The loaded window's turn summaries, which name its unloaded rows. */
  readonly turns: () => readonly TaskReplyTurnLike[] | undefined;
  /** Each loaded row's transcript ordinal, which places it against a gap. */
  readonly ordinals: () => TaskReplyOrdinals | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Scrolls the transcript to a loaded message and highlights it: its own
   * item, or its row inside the turn that holds it (an inline reply), which
   * the reveal opens first when the turn or a step row folds it away.
   */
  readonly reveal: (messageId: string) => void;
}

export const DisplayedTranscriptContext =
  createContext<DisplayedTranscript | null>(null);

/** The chat list's side: a stable transcript handle over its current rows. */
export function useDisplayedTranscriptHandle(
  messages: readonly TaskReplyRowLike[],
  turns: readonly TaskReplyTurnLike[] | undefined,
  ordinals: TaskReplyOrdinals | undefined,
  reveal: (messageId: string) => void,
): DisplayedTranscript {
  const messagesRef = useRef(messages);
  const turnsRef = useRef(turns);
  const ordinalsRef = useRef(ordinals);
  const revealRef = useRef(reveal);
  const listenersRef = useRef(new Set<() => void>());
  const [handle] = useState<DisplayedTranscript>(() => ({
    messages: (): readonly TaskReplyRowLike[] => messagesRef.current,
    turns: (): readonly TaskReplyTurnLike[] | undefined => turnsRef.current,
    ordinals: (): TaskReplyOrdinals | undefined => ordinalsRef.current,
    subscribe: (listener): (() => void) => {
      listenersRef.current.add(listener);
      return (): void => {
        listenersRef.current.delete(listener);
      };
    },
    reveal: (messageId): void => revealRef.current(messageId),
  }));
  useLayoutEffect(() => {
    revealRef.current = reveal;
    if (
      messagesRef.current === messages &&
      turnsRef.current === turns &&
      ordinalsRef.current === ordinals
    )
      return;
    messagesRef.current = messages;
    turnsRef.current = turns;
    ordinalsRef.current = ordinals;
    for (const listener of listenersRef.current) listener();
  }, [messages, turns, ordinals, reveal]);
  return handle;
}

const subscribeNowhere = (): (() => void) => (): void => {};

export interface DisplayedTaskReply {
  readonly messageId: string | null;
  readonly posted: boolean;
  readonly reveal: ((messageId: string) => void) | null;
}

/**
 * A work card's side: the reply of the task chat `identity` names in the
 * transcript the card is shown in. Outside a chat list there is none.
 */
export function useDisplayedTaskReply(
  identity: TaskReplyIdentity | null,
): DisplayedTaskReply {
  const transcript = useContext(DisplayedTranscriptContext);
  const read = (): ReturnType<typeof findTaskReply> => {
    if (transcript === null || identity === null) return null;
    const messages = transcript.messages();
    return findTaskReply(
      messages,
      identity,
      firstIndexPastGaps(messages, transcript.turns(), transcript.ordinals()),
    );
  };
  const subscribe = transcript?.subscribe ?? subscribeNowhere;
  const messageId = useSyncExternalStore(
    subscribe,
    () => read()?.messageId ?? null,
  );
  const posted = useSyncExternalStore(subscribe, () => read()?.posted ?? false);
  return { messageId, posted, reveal: transcript?.reveal ?? null };
}
