import {
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { ChatStateCommit } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import { CORE_CHAT_EVENTS_INITIATED_REVISION } from '@canopy/protocol/canopy-core';
import {
  createDaemonChatEvents,
  type DaemonChatEvents,
} from '../../../../../core-daemon/src/chat-host-events';
import { createChatEventsRoute } from '../daemon-chat-events-route';
import type {
  ChatEventsFrame,
  ChatEventsParams,
} from '../shared-daemon-chat-events';

const AT = '2026-12-25T22:00:00.000Z';
const TAB: PersistedChatTab = {
  id: 'chat-1',
  title: 'Chat',
  createdAt: AT,
  messages: [],
};
const PUSH = 'electron-main-chat-push';
const PRESENTATION = 'electron-main-initiated-presentation';
const WITH_INITIATED: ChatEventsParams = {
  scope: 'all',
  cursor: null,
  revision: CORE_CHAT_EVENTS_INITIATED_REVISION,
};

const contextOf = (
  clientInstanceId: string,
  signal = new AbortController().signal,
): CanopyHandlerContext => ({
  caller: {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.chat.read'],
    dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
  },
  requestId: clientInstanceId,
  metadata: {},
  signal,
});

function streamed(revision: number, initiates = false): ChatStateCommit {
  return {
    projectId: 'app-advisor',
    worktreeId: 'entry-1',
    baseRevision: revision - 1,
    revision,
    applied: true,
    record: {
      v: 1,
      revision,
      mutationId: `streamed-${String(revision)}`,
      occurredAt: AT,
      source: 'provider',
      mutations: [
        {
          type: 'message.upserted',
          chatId: TAB.id,
          message: {
            id: 'reply',
            role: 'assistant',
            timestamp: 1,
            blocks: [{ type: 'text', text: 'word '.repeat(revision) }],
          },
        },
      ],
    },
    state: {
      tabsFile: { version: 1, tabs: [TAB], activeTabId: TAB.id },
      archivesFile: { version: 1, archived: [] },
      runtimeByChatId: {},
    },
    ...(initiates && {
      initiatedChanges: [
        {
          type: 'chat.initiated',
          chatId: TAB.id,
          userMessageId: 'user-1',
          origin: { kind: 'automation', sourceId: 'automation-1' },
          presentation: 'open',
          acceptedAt: AT,
        },
      ],
    }),
  };
}

function launchRecordOnly(
  revision: number,
  transcript = true,
): ChatStateCommit {
  const commit = streamed(revision);
  return {
    ...commit,
    record: { ...commit.record, source: 'renderer-command', mutations: [] },
    state: {
      ...commit.state,
      tabsFile: {
        version: 1,
        tabs: [
          {
            ...TAB,
            ...(transcript && {
              transcript: {
                format: 'complete-message-jsonl-v1',
                transcriptRevision: 1,
                committedMessageCount: 1,
                committedByteLength: 1,
                hasActiveSidecar: false,
              },
            }),
          },
        ],
        activeTabId: TAB.id,
      },
    },
  };
}

type OnFrame = (frame: ChatEventsFrame) => void;

async function openOnDaemon(
  events: DaemonChatEvents,
  params: ChatEventsParams,
  onFrame: OnFrame,
): Promise<() => void> {
  let sequence = 0;
  return events.open(params, contextOf('electron-main:chat-events'), {
    emit: (item, assigned) => {
      sequence += 1;
      const cursor = { daemonEpoch: 'epoch', sequence };
      assigned?.(cursor);
      onFrame({ kind: 'item', cursor, item });
      return cursor;
    },
    emitAt: () => null,
    end: () => undefined,
    endAt: () => undefined,
  });
}

function daemonWithRoute(): {
  readonly events: DaemonChatEvents;
  readonly streams: { readonly onFrame: OnFrame; closed: boolean }[];
  readonly read: (
    clientInstanceId: string,
    params: ChatEventsParams,
    options?: { readonly signal?: AbortSignal; readonly fails?: boolean },
  ) => Promise<{
    readonly items: unknown[];
    readonly ends: string[];
    readonly close: () => void;
  }>;
} {
  const events = createDaemonChatEvents();
  const streams: { readonly onFrame: OnFrame; closed: boolean }[] = [];
  const route = createChatEventsRoute({
    route: () => 'daemon',
    platform: () => 'linux',
    queueRefresh: { read: () => Promise.resolve(null), send: jest.fn() },
    retryBanner: jest.fn(),
    turnRecords: jest.fn(),
    commits: { opened: jest.fn(), commit: jest.fn(), lost: jest.fn() },
    daemon: {
      open: async (params, { onFrame }, attempt) => {
        attempt.markReached();
        const stream = { onFrame, closed: false };
        streams.push(stream);
        const close = await openOnDaemon(events, params, onFrame);
        return {
          close: (): void => {
            stream.closed = true;
            close();
          },
        };
      },
    },
  });
  return {
    events,
    streams,
    read: async (clientInstanceId, params, { signal, fails } = {}) => {
      const items: unknown[] = [];
      const ends: string[] = [];
      const close = await route.open(
        params,
        contextOf(clientInstanceId, signal),
        {
          emit: () => null,
          emitAt: (cursor, item) => {
            items.push(item);
            if (fails) throw new Error('This reader is broken.');
            return cursor;
          },
          end: (outcome) => void ends.push(outcome),
          endAt: (_cursor, outcome) => void ends.push(outcome),
        },
        () => undefined,
      );
      return { items, ends, close };
    },
  };
}

export function registerSharedDaemonChatEventsSuite(): void {
  describe("main's readers of every chat event share one daemon stream (CAN-9913)", () => {
    it('gives each reader what a stream of its own gives, a started chat included', async () => {
      const { events, streams, read } = daemonWithRoute();
      const own: unknown[] = [];
      const ownInitiated: unknown[] = [];
      const record =
        (into: unknown[]): OnFrame =>
        (frame) => {
          if (frame.kind === 'item') into.push(frame.item);
        };
      await openOnDaemon(events, { scope: 'all' }, record(own));
      await openOnDaemon(events, WITH_INITIATED, record(ownInitiated));
      const push = await read(PUSH, { scope: 'all' });
      const presentation = await read(PRESENTATION, WITH_INITIATED);

      events.publish(streamed(1));
      events.publish(streamed(2, true));
      events.publish(streamed(3));

      expect(streams).toHaveLength(1);
      expect(own).toHaveLength(3);
      expect(own).not.toEqual(ownInitiated);
      expect(push.items).toEqual(own);
      expect(presentation.items).toEqual(ownInitiated);
      events.close();
    });

    it.each([
      ['with a transcript', true],
      ['without one yet', false],
    ])(
      'keeps a chat reader going when only a turn launch record is saved, in a chat %s (CAN-9908)',
      async (_name, transcript) => {
        const onError = jest.fn();
        const events = createDaemonChatEvents({ onError });
        const revisions: number[][] = [];
        const ends: string[] = [];
        await events.open(
          { scope: { projectId: 'app-advisor', worktreeId: 'entry-1' } },
          contextOf('live-share'),
          {
            emit: () => null,
            emitAt: (cursor, item) => {
              revisions.push([item.baseRevision, item.revision]);
              return cursor;
            },
            end: (outcome) => void ends.push(outcome),
            endAt: (_cursor, outcome) => void ends.push(outcome),
          },
        );
        events.publish(streamed(1));
        events.publish(launchRecordOnly(2, transcript));
        events.publish(streamed(3));
        expect(ends).toEqual([]);
        expect(revisions).toEqual([
          [0, 1],
          [1, 2],
          [2, 3],
        ]);
        expect(onError).not.toHaveBeenCalled();
        events.close();
      },
    );

    it('keeps the stream until its last reader leaves, and opens a new one after', async () => {
      const { events, streams, read } = daemonWithRoute();
      const leaving = new AbortController();
      const push = await read(
        PUSH,
        { scope: 'all' },
        { signal: leaving.signal },
      );
      const presentation = await read(PRESENTATION, WITH_INITIATED);
      leaving.abort();
      push.close();
      events.publish(streamed(1));
      expect(push.items).toHaveLength(0);
      expect(presentation.items).toHaveLength(1);
      expect(streams.map(({ closed }) => closed)).toEqual([false]);

      presentation.close();
      expect(streams.map(({ closed }) => closed)).toEqual([true]);

      const again = await read(PUSH, { scope: 'all' });
      events.publish(streamed(2));
      expect(streams).toHaveLength(2);
      expect(again.items).toHaveLength(1);
      expect(presentation.items).toHaveLength(1);
      events.close();
    });

    it('ends for both readers when the daemon ends it, and both reopen on one stream', async () => {
      const { events, streams, read } = daemonWithRoute();
      const push = await read(PUSH, { scope: 'all' });
      const presentation = await read(PRESENTATION, WITH_INITIATED);
      streams[0]?.onFrame({
        kind: 'end',
        cursor: { daemonEpoch: 'epoch', sequence: 1 },
        outcome: 'error',
        error: null,
      });
      expect(push.ends).toEqual(['error']);
      expect(presentation.ends).toEqual(['error']);

      const [pushAgain, presentationAgain] = await Promise.all([
        read(PUSH, { scope: 'all' }),
        read(PRESENTATION, WITH_INITIATED),
      ]);
      events.publish(streamed(1));
      expect(streams).toHaveLength(2);
      expect(pushAgain.items).toHaveLength(1);
      expect(presentationAgain.items).toHaveLength(1);
      events.close();
    });

    it('ends only the reader that fails on an event', async () => {
      const { events, streams, read } = daemonWithRoute();
      const push = await read(PUSH, { scope: 'all' }, { fails: true });
      const presentation = await read(PRESENTATION, WITH_INITIATED);
      events.publish(streamed(1));
      events.publish(streamed(2));
      expect(push.items).toHaveLength(1);
      expect(push.ends).toEqual(['error']);
      expect(presentation.items).toHaveLength(2);
      expect(presentation.ends).toHaveLength(0);
      expect(streams.map(({ closed }) => closed)).toEqual([false]);
      events.close();
    });

    it('opens a stream of its own for any other reader, and for a resume point', async () => {
      const { events, streams, read } = daemonWithRoute();
      await read(PUSH, { scope: 'all' });
      const cursor = { daemonEpoch: 'epoch', sequence: 1 };
      events.publish(streamed(1));
      await read(PRESENTATION, { ...WITH_INITIATED, cursor });
      await read(PRESENTATION, {
        scope: { projectId: 'app-advisor', worktreeId: 'entry-1' },
      });
      expect(streams).toHaveLength(3);
      events.close();
    });
  });
}
