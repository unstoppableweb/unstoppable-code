import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { LiveShareViewerHereItemSchema } from '@canopy/protocol/canopy-core';
import type { LiveShareKeyedPerson } from '@canopy/protocol/live-share';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  LiveShareMentionMenu,
  liveShareMentionName,
  liveSharePresenceLine,
  type LiveShareRoomPerson,
} from '@canopy/ui-app/sharing';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import type { LiveSharePresenceLineEntry } from './live-share-comments';
import {
  onLiveShareFrames,
  retainLiveShareChatHere,
  setLiveShareChatHere,
  showLiveShareChat,
} from './live-share-viewer-store';

/*
 * A viewer's room (CAN-10563): the viewer is in the chat it shows while its
 * `viewer.here` stream for that chat is open, and the stream says who else
 * is. From it come the chat's arrival and departure lines (shown, never
 * saved) and the `@` menu. A viewer's messages always go to everyone; in its
 * `@` menu Agent is shown disabled, since only the owner can ask the agent.
 * A host on an earlier version serves no `viewer.here`, so none of it opens.
 */

/** One stream per chat shown: the follow grid can show more than one. */
function hereSubscription(chatId: string): string {
  return `room-here:${chatId}`.slice(0, 64);
}
const HereFrameSchema = z.object({
  kind: z.literal('item'),
  item: LiveShareViewerHereItemSchema,
});
const NO_KEYS: readonly string[] = [];
const NO_LINES: readonly LiveSharePresenceLineEntry[] = [];
const MAX_LINES = 50;

export interface ViewerLiveShareRoom {
  readonly lines: readonly LiveSharePresenceLineEntry[];
  /** The viewer's own name, for highlighting messages that mention them. */
  readonly readerName: string | null;
  readonly mentions: {
    readonly tokens: (query: string) => readonly string[];
    readonly render: (params: {
      readonly query: string;
      readonly activeIndex: number;
      readonly pick: (token: string) => void;
    }) => ReactNode;
  };
}

/** The first word of a name: "Aaron" from "Aaron Quirk". */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

export function useViewerLiveShareRoom(params: {
  readonly grantId: string;
  readonly chatId: string | null;
  readonly connected: boolean;
  readonly hostServesRoom: boolean;
  readonly keyedPeople: readonly LiveShareKeyedPerson[];
  readonly ownerName: string;
  readonly ownerImage: string | null;
}): ViewerLiveShareRoom {
  const {
    grantId,
    chatId,
    connected,
    hostServesRoom,
    keyedPeople,
    ownerName,
    ownerImage,
  } = params;
  const [here, setHere] = useState<readonly string[]>(NO_KEYS);
  const [lines, setLines] =
    useState<readonly LiveSharePresenceLineEntry[]>(NO_LINES);
  const baseline = useRef<string | null>(null);
  const hereRef = useRef<readonly string[]>(NO_KEYS);

  // In the chat while it's shown: one stream, opened again for each chat.
  useEffect(() => {
    setHere(NO_KEYS);
    setLines(NO_LINES);
    baseline.current = null;
    hereRef.current = NO_KEYS;
    if (!connected || !hostServesRoom || chatId === null) return undefined;
    // Who is here feeds the viewer's bar while this chat is shown.
    const release = retainLiveShareChatHere(grantId, chatId);
    void window.api.liveShare
      .viewer({
        type: 'subscribe',
        grantId,
        subscriptionId: hereSubscription(chatId),
        operation: 'core.liveShareComment.viewer.here',
        params: { chatId },
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-viewer-here' });
      });
    return (): void => {
      // Every view of a chat shares its stream (one subscription id): it
      // closes only with the last, so another pane keeps its presence.
      if (!release()) return;
      void window.api.liveShare.viewer({
        type: 'unsubscribe',
        grantId,
        subscriptionId: hereSubscription(chatId),
      });
    };
  }, [chatId, connected, grantId, hostServesRoom]);

  const names = useMemo(
    () =>
      new Map(
        keyedPeople.map((person) => [person.key, person.name ?? 'Someone']),
      ),
    [keyedPeople],
  );
  const namesRef = useRef(names);
  namesRef.current = names;

  useEffect(
    () =>
      onLiveShareFrames(grantId, (subscriptionId, frame) => {
        if (chatId === null || subscriptionId !== hereSubscription(chatId))
          return;
        const parsed = HereFrameSchema.safeParse(frame);
        if (!parsed.success || parsed.data.item.chatId !== chatId) return;
        const next = parsed.data.item.people;
        const previous = hereRef.current;
        hereRef.current = next;
        // The first item of a chat sets who was already here: no line.
        if (baseline.current === chatId) {
          const nameOf = (key: string): string =>
            namesRef.current.get(key) ?? 'Someone';
          const text = liveSharePresenceLine(
            next.filter((key) => !previous.includes(key)).map(nameOf),
            previous.filter((key) => !next.includes(key)).map(nameOf),
          );
          if (text !== null) {
            const at = Date.now();
            setLines((current) =>
              [
                ...current,
                { lineId: `${at}:${current.length}`, text, at },
              ].slice(-MAX_LINES),
            );
          }
        }
        baseline.current = chatId;
        setHere(next);
        setLiveShareChatHere(grantId, chatId, next);
      }),
    [chatId, grantId],
  );

  const account = useCanopyCloudAccountState().account?.account;
  const readerName = account?.name?.trim() || null;

  // This chat is shown: its mentions are seen (CAN-10563).
  useEffect(
    () =>
      chatId === null
        ? undefined
        : showLiveShareChat(grantId, chatId, readerName),
    [chatId, grantId, readerName],
  );

  // The `@` menu's people: the owner first, then everyone the share names.
  const people = useMemo((): LiveShareRoomPerson[] => {
    const owner: LiveShareRoomPerson = {
      id: 'owner',
      identity: {
        displayName: ownerName,
        email: ownerName,
        image: ownerImage,
        external: false,
        removed: false,
      },
      where: 'here',
      owner: true,
    };
    const named = keyedPeople
      .filter(
        (person): person is LiveShareKeyedPerson & { name: string } =>
          typeof person.name === 'string' && person.name !== readerName,
      )
      .map(
        (person): LiveShareRoomPerson => ({
          id: person.key,
          identity: {
            displayName: person.name,
            email: person.name,
            image: person.image ?? null,
            external: person.external,
            removed: false,
          },
          where: here.includes(person.key) ? 'here' : 'away',
        }),
      )
      // The list draws its groups in this order, and the keyboard walks it:
      // the people here first (a stable sort).
      .sort((a, b) => Number(b.where === 'here') - Number(a.where === 'here'));
    return [owner, ...named];
  }, [here, keyedPeople, ownerImage, ownerName, readerName]);

  const mentions = useMemo((): ViewerLiveShareRoom['mentions'] => {
    const matching = (query: string): LiveShareRoomPerson[] => {
      const needle = query.toLowerCase();
      return people.filter((person) =>
        person.identity.displayName.toLowerCase().includes(needle),
      );
    };
    return {
      tokens: (query) =>
        matching(query).map(
          (person) => `@${liveShareMentionName(person.identity.displayName)}`,
        ),
      render: ({ query, activeIndex, pick }) => (
        <LiveShareMentionMenu
          people={matching(query)}
          agentDisabledReason={`Only ${firstName(ownerName)} can ask the agent`}
          // Agent can't be picked here: the first person is row one.
          activeIndex={activeIndex + 1}
          onPickPerson={(person): void =>
            pick(`@${liveShareMentionName(person.identity.displayName)}`)
          }
        />
      ),
    };
  }, [ownerName, people]);

  return { lines, readerName, mentions };
}
