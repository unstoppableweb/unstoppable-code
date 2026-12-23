import { join } from 'node:path';
import { computeTurnSummary } from '@canopy/desktop-shared/lib/turn-utils';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import { createDaemonChatEvents } from '../../../../../core-daemon/src/chat-host-events';
import { initialChatTurnState } from '@canopy/agent-transcript/turn';
import type { PersistedChatTurnState } from '@canopy/agent-transcript/turn';
import type {
  ApprovalRule,
  ChatRuntimeState,
  ChatSendMessageRequest,
  ChatStateChange,
  ChatStateChangedEvent,
  ChatStateCommandPort,
  PersistedHostQueuedMessage,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import type {
  CanopyStreamEnd,
  CanopyStreamItem,
} from '@canopy/protocol/canopy-core';
import type { CanopyStreamFrame } from '@canopy/core-runtime';
import { createDesktopRuntime } from '../desktop-runtime';
import { CanopyClientError } from '@canopy/core-client';
import {
  createChatEventsRoute,
  DAEMON_CHAT_EVENTS_PLATFORMS,
  type DaemonChatEventsSession,
} from '../daemon-chat-events-route';
import { registerDaemonCommitMessagesAndBranchNamingRouteSuite } from './daemon-commit-messages-and-branch-naming-route-suite';
import { registerSharedMultiRepoCreateRouteSuite } from './shared-multi-repo-create-route-suite';

type ChatFrame = CanopyStreamFrame<
  CanopyStreamItem<'core.chat.events'>,
  CanopyStreamEnd<'core.chat.events'>
>;

async function nextFrame(frames: AsyncIterator<ChatFrame>): Promise<ChatFrame> {
  const result = await frames.next();
  if (result.done) throw new Error('Stream ended before the terminal frame.');
  return result.value;
}

const caller = {
  principalId: 'test-user',
  clientInstanceId: 'electron-main-chat-push',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
  grants: ['core.chat.read' as const],
};

function persistedTurnState(): PersistedChatTurnState {
  const { cursors, ...persistedState } = initialChatTurnState();
  void cursors;
  return persistedState;
}

function makeHarness(): {
  runtime: ReturnType<typeof createDesktopRuntime>;
  subscribe: ChatStateCommandPort['subscribe'];
  listeners: Set<(event: ChatStateChangedEvent) => void>;
  emit: (revision: number) => ChatStateChangedEvent;
} {
  const listeners = new Set<(event: ChatStateChangedEvent) => void>();
  const subscribe = jest.fn(
    (listener: (event: ChatStateChangedEvent) => void): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  );
  const port: ChatStateCommandPort = {
    getState: jest.fn(),
    getTranscriptPage: jest.fn(),
    searchTranscript: jest.fn(),
    readToolOutput: jest.fn(),
    readVisual: jest.fn(),
    command: jest.fn(),
    subscribe,
  };
  const runtime = createDesktopRuntime({
    getChatStatePort: () => port,
    chatEventsRoute: { route: () => 'in_process' },
  });
  const emit = (revision: number): ChatStateChangedEvent => {
    const event: ChatStateChangedEvent = {
      schemaVersion: 1,
      eventId: `event-${revision}`,
      occurredAt: '2026-09-30T00:00:00.000Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: revision - 1,
      revision,
      changes: [{ type: 'tab.removed', tabId: `tab-${revision}` }],
    };
    Array.from(listeners).forEach((listener) => {
      listener(event);
    });
    return event;
  };
  return { runtime, subscribe, listeners, emit };
}

describe('core.chat.events desktop stream', () => {
  it.each([null, { version: 2, credentials: 'private-future-field' }])(
    'omits unsupported MCP display records without losing the batch or legacy event (%j)',
    async (record) => {
      const { runtime, listeners } = makeHarness();
      const opened = await runtime.openChatEventsForLegacyIpc(
        { scope: 'all' },
        { caller },
      );
      try {
        const message: PersistedChatMessage = {
          id: 'recovery-message',
          role: 'system',
          timestamp: 1,
          blocks: [
            { type: 'text', text: 'Readable history' },
            { type: 'mcp_activation', record },
          ],
        };
        const event: ChatStateChangedEvent = {
          schemaVersion: 1,
          eventId: 'recovery-event',
          occurredAt: '2026-10-16T00:00:00.000Z',
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          baseRevision: 0,
          revision: 1,
          changes: [
            { type: 'message.upserted', chatId: 'chat-1', message },
            {
              type: 'messages.replaced',
              chatId: 'chat-1',
              messages: [message],
              removedMessageIds: [],
            },
            {
              type: 'tab.upserted',
              tab: {
                id: 'chat-1',
                title: 'Recovery',
                messages: [message],
                createdAt: '2026-10-16T00:00:00.000Z',
              },
            },
          ],
        };
        listeners.forEach((listener) => listener(event));
        const frame = await nextFrame(
          opened.handle.frames[Symbol.asyncIterator](),
        );
        if (frame.kind !== 'item')
          throw new Error('Expected a chat event item.');
        const projected = { ...message, blocks: [message.blocks[0]] };
        expect(frame.item).toMatchObject({
          revision: 1,
          changes: [
            { type: 'message.upserted', message: projected },
            { type: 'messages.replaced', messages: [projected] },
            { type: 'tab.upserted', tab: { messages: [projected] } },
          ],
        });
        expect(opened.takeLegacyEvent(frame.cursor)).toBe(event);
        expect(message.blocks[1]).toEqual({ type: 'mcp_activation', record });
      } finally {
        opened.handle.close();
        await runtime.shutdown();
      }
    },
  );

  it('refuses revisions 2, 3 and 5 before subscribing (CAN-6509, CAN-4174, CAN-6746)', async () => {
    const { runtime, subscribe } = makeHarness();
    try {
      for (const [scope, revision] of [
        ['all' as const, 2 as const],
        ['all' as const, 3 as const],
        ['all' as const, 5 as const],
        [{ projectId: 'project-1', worktreeId: 'worktree-1' }, 2 as const],
        [{ projectId: 'project-1', worktreeId: 'worktree-1' }, 3 as const],
        [{ projectId: 'project-1', worktreeId: 'worktree-1' }, 5 as const],
      ] as const) {
        const stream = await runtime.openStream(
          'core.chat.events',
          { scope, revision },
          { caller },
        );
        try {
          // The refusal ends the stream; nothing was read for it.
          expect(
            await nextFrame(stream.frames[Symbol.asyncIterator]()),
          ).toMatchObject({
            kind: 'end',
            error: {
              kind: 'capability_unavailable',
              details: { unsupported: ['revision'], reason: 'unserved' },
            },
          });
        } finally {
          stream.close();
        }
      }
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it("refuses revision 6 and a scope that names one chat, a cloud recipient's stream, before subscribing (CAN-6924)", async () => {
    const { runtime, subscribe } = makeHarness();
    const task = { projectId: 'project-1', worktreeId: 'worktree-1' };
    try {
      for (const params of [
        { scope: 'all' as const, revision: 6 as const },
        { scope: task, revision: 6 as const },
        { scope: { ...task, chatId: 'chat-1' } },
        { scope: { ...task, chatId: 'chat-1' }, revision: 4 as const },
      ]) {
        const stream = await runtime.openStream('core.chat.events', params, {
          caller,
        });
        try {
          expect(
            await nextFrame(stream.frames[Symbol.asyncIterator]()),
          ).toMatchObject({
            kind: 'end',
            error: { kind: 'capability_unavailable' },
          });
        } finally {
          stream.close();
        }
      }
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it('gives subscriptions before revision 4 an empty patch in place of chat.initiated (CAN-4174)', async () => {
    const { runtime, listeners } = makeHarness();
    const legacy = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    const scoped = await runtime.openStream(
      'core.chat.events',
      { scope: { projectId: 'project-1', worktreeId: 'worktree-1' } },
      { caller },
    );
    try {
      const message: PersistedChatMessage = {
        id: 'initiated-input',
        role: 'user',
        timestamp: 1,
        blocks: [{ type: 'text', text: 'Summarize my day' }],
      };
      const event: ChatStateChangedEvent = {
        schemaVersion: 1,
        eventId: 'initiated-event',
        occurredAt: '2026-11-16T12:00:00.000Z',
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        baseRevision: 0,
        revision: 1,
        changes: [
          { type: 'message.upserted', chatId: 'chat-1', message },
          {
            type: 'chat.initiated',
            chatId: 'chat-1',
            userMessageId: 'initiated-input',
            origin: { kind: 'automation', sourceId: 'automation-1' },
            presentation: 'focus',
            acceptedAt: '2026-11-16T12:00:00.000Z',
          },
        ],
      };
      listeners.forEach((listener) => listener(event));
      const expected = {
        revision: 1,
        changes: [
          { type: 'message.upserted', chatId: 'chat-1' },
          { type: 'tab.metadata_patched', tabId: 'chat-1', patch: {} },
        ],
      };
      const legacyFrame = await nextFrame(
        legacy.handle.frames[Symbol.asyncIterator](),
      );
      if (legacyFrame.kind !== 'item')
        throw new Error('Expected a chat event item.');
      expect(legacyFrame.item).toMatchObject(expected);
      expect(JSON.stringify(legacyFrame.item)).not.toContain('chat.initiated');
      // The chat:state-changed push, which remote controllers also receive,
      // carries the same stand-in, and the rest of the event unchanged.
      const pushed = legacy.takeLegacyEvent(legacyFrame.cursor);
      expect(pushed).toEqual({
        ...event,
        changes: [
          event.changes[0],
          { type: 'tab.metadata_patched', tabId: 'chat-1', patch: {} },
        ],
      });
      expect(JSON.stringify(pushed)).not.toContain('chat.initiated');
      const scopedFrame = await nextFrame(
        scoped.frames[Symbol.asyncIterator](),
      );
      if (scopedFrame.kind !== 'item')
        throw new Error('Expected a chat event item.');
      expect(scopedFrame.item).toMatchObject(expected);
      expect(JSON.stringify(scopedFrame.item)).not.toContain('chat.initiated');
    } finally {
      legacy.handle.close();
      scoped.close();
      await runtime.shutdown();
    }
  });

  it('serves chat.initiated to revision 4 subscriptions in the batch others get with the stand-in (CAN-4174)', async () => {
    const { runtime, listeners } = makeHarness();
    const scope = { projectId: 'project-1', worktreeId: 'worktree-1' };
    const all = await runtime.openStream(
      'core.chat.events',
      { scope: 'all', revision: 4 },
      { caller },
    );
    const scoped = await runtime.openStream(
      'core.chat.events',
      { scope, revision: 4 },
      { caller },
    );
    const plain = await runtime.openStream(
      'core.chat.events',
      { scope: 'all' },
      { caller },
    );
    try {
      for (const presentation of ['focus', 'open', 'none'] as const) {
        const initiated = {
          type: 'chat.initiated' as const,
          chatId: 'chat-1',
          userMessageId: `input-${presentation}`,
          origin: { kind: 'automation' as const, sourceId: 'automation-1' },
          presentation,
          acceptedAt: '2026-11-17T12:00:00.000Z',
        };
        const revision = ['focus', 'open', 'none'].indexOf(presentation) + 1;
        const event: ChatStateChangedEvent = {
          schemaVersion: 1,
          eventId: `initiated-${presentation}`,
          occurredAt: '2026-11-17T12:00:00.000Z',
          ...scope,
          baseRevision: revision - 1,
          revision,
          changes: [initiated],
        };
        listeners.forEach((listener) => listener(event));
        for (const stream of [all, scoped]) {
          const frame = await nextFrame(stream.frames[Symbol.asyncIterator]());
          if (frame.kind !== 'item')
            throw new Error('Expected a chat event item.');
          expect(frame.item.revision).toBe(revision);
          // The portable shape, exactly: ids, the origin and the hint.
          expect(frame.item.changes).toStrictEqual([initiated]);
        }
        const frame = await nextFrame(plain.frames[Symbol.asyncIterator]());
        if (frame.kind !== 'item')
          throw new Error('Expected a chat event item.');
        expect(frame.item.revision).toBe(revision);
        expect(frame.item.changes).toStrictEqual([
          { type: 'tab.metadata_patched', tabId: 'chat-1', patch: {} },
        ]);
      }
    } finally {
      all.close();
      scoped.close();
      plain.close();
      await runtime.shutdown();
    }
  });

  it('carries custom title set and clear patches through the portable event stream', async () => {
    const { runtime, listeners } = makeHarness();
    const stream = await runtime.openStream(
      'core.chat.events',
      { scope: 'all' },
      { caller },
    );
    try {
      const frames = stream.frames[Symbol.asyncIterator]();
      let revision = 0;
      for (const customTitle of ['My chat', null]) {
        revision += 1;
        const event: ChatStateChangedEvent = {
          schemaVersion: 1,
          eventId: `rename-${revision}`,
          occurredAt: '2026-09-30T00:00:00.000Z',
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          baseRevision: revision - 1,
          revision,
          changes: [
            {
              type: 'tab.metadata_patched',
              tabId: 'chat-1',
              patch: { customTitle },
            },
          ],
        };
        listeners.forEach((listener) => listener(event));
        expect(await nextFrame(frames)).toMatchObject({
          kind: 'item',
          item: { changes: [{ patch: { customTitle } }] },
        });
      }
    } finally {
      stream.close();
      await runtime.shutdown();
    }
  });
  it('replays batches committed while only another scope was subscribed', async () => {
    const { runtime, emit } = makeHarness();
    const scopedCaller = { ...caller, clientInstanceId: 'scoped-consumer' };
    const other = await runtime.openStream(
      'core.chat.events',
      { scope: { projectId: 'project-2', worktreeId: 'worktree-2' } },
      { caller: scopedCaller },
    );
    const scope = { projectId: 'project-1', worktreeId: 'worktree-1' };
    const first = await runtime.openStream(
      'core.chat.events',
      { scope },
      { caller: scopedCaller },
    );
    emit(1);
    const frame = await nextFrame(first.frames[Symbol.asyncIterator]());
    if (frame.kind !== 'item') throw new Error('Expected a chat event item.');
    first.close();
    await Promise.resolve();
    emit(2);
    const replayed: ChatFrame[] = [];
    const resumed = await runtime.openStream(
      'core.chat.events',
      { scope, cursor: frame.cursor },
      { caller: scopedCaller, onFrame: (item) => replayed.push(item) },
    );
    expect(replayed).toMatchObject([{ kind: 'item', item: { revision: 2 } }]);
    emit(3);
    expect(replayed).toMatchObject([
      { kind: 'item', item: { revision: 2 } },
      { kind: 'item', item: { revision: 3 } },
    ]);
    resumed.close();
    other.close();
    await runtime.shutdown();
  });

  it('filters scoped subscriptions before emission and replay', async () => {
    const { runtime, listeners } = makeHarness();
    const scopedCaller = { ...caller, clientInstanceId: 'scoped-consumer' };
    const scoped = await runtime.openStream(
      'core.chat.events',
      { scope: { projectId: 'project-1', worktreeId: 'worktree-1' } },
      { caller: scopedCaller },
    );
    const event: ChatStateChangedEvent = {
      schemaVersion: 1,
      eventId: 'scoped-event',
      occurredAt: '2026-09-30T00:00:00.000Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 0,
      revision: 1,
      changes: [{ type: 'tab.removed', tabId: 'tab-1' }],
    };
    listeners.forEach((listener) => listener({ ...event, projectId: 'other' }));
    listeners.forEach((listener) => listener(event));
    const frame = await nextFrame(scoped.frames[Symbol.asyncIterator]());
    expect(frame).toMatchObject({
      kind: 'item',
      item: { projectId: 'project-1' },
    });
    if (frame.kind !== 'item') throw new Error('Expected a scoped item.');
    const otherScope = await runtime.openStream(
      'core.chat.events',
      {
        scope: { projectId: 'other', worktreeId: 'worktree-1' },
        cursor: frame.cursor,
      },
      { caller: scopedCaller },
    );
    expect(
      await nextFrame(otherScope.frames[Symbol.asyncIterator]()),
    ).toMatchObject({
      kind: 'end',
      error: { code: 'core.chat.snapshotRequired' },
    });
    scoped.close();
    otherScope.close();
    await runtime.shutdown();
  });

  it('preserves each revisioned batch and replays after an in-window cursor', async () => {
    const { runtime, emit, subscribe } = makeHarness();
    const first = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    expect(first.handle.openResult).toEqual({
      subscriptionId: first.handle.requestId,
      acceptedCursor: null,
    });
    expect(subscribe).toHaveBeenCalledTimes(1);
    const firstFrames = first.handle.frames[Symbol.asyncIterator]();
    const direct = [emit(1), emit(2)];
    const frame1 = await nextFrame(firstFrames);
    const frame2 = await nextFrame(firstFrames);
    if (frame1.kind !== 'item' || frame2.kind !== 'item')
      throw new Error('Expected two chat event items.');
    expect(first.takeLegacyEvent(frame1.cursor)).toBe(direct[0]);
    expect(first.takeLegacyEvent(frame2.cursor)).toBe(direct[1]);
    expect(frame2.item).toMatchObject({
      baseRevision: 1,
      revision: 2,
      changes: direct[1].changes,
    });
    const resumed = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all', cursor: frame1.cursor },
      { caller },
    );
    const resumedFrame = await nextFrame(
      resumed.handle.frames[Symbol.asyncIterator](),
    );
    expect(resumed.handle.openResult.acceptedCursor).toEqual(frame1.cursor);
    expect(resumedFrame).toMatchObject({
      kind: 'item',
      item: { eventId: direct[1].eventId, revision: 2 },
    });
    resumed.handle.close();
    first.handle.close();
    await runtime.shutdown();
  });

  it('streams an aggregate revision as one portable event with one cursor', async () => {
    const { runtime, listeners } = makeHarness();
    const scopedCaller = { ...caller, clientInstanceId: 'aggregate-consumer' };
    const opened = await runtime.openStream(
      'core.chat.events',
      { scope: { projectId: 'project-1', worktreeId: 'worktree-1' } },
      { caller: scopedCaller },
    );
    const changes: ChatStateChange[] = [
      {
        type: 'message.upserted',
        chatId: 'chat-1',
        message: {
          id: 'assistant-1',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'growing text 1' }],
          timestamp: 1,
        },
      },
      {
        type: 'message.upserted',
        chatId: 'chat-1',
        message: {
          id: 'assistant-1',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'growing text 2' }],
          timestamp: 1,
        },
      },
      {
        type: 'message.upserted',
        chatId: 'chat-1',
        message: {
          id: 'assistant-1',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'final content' }],
          timestamp: 1,
        },
      },
      {
        type: 'runtime.patched',
        chatId: 'chat-1',
        runtime: {
          status: 'streaming',
          queuedMessageIds: [],
          lastActivityAt: 10,
        },
      },
      {
        type: 'runtime.patched',
        chatId: 'chat-1',
        runtime: {
          status: 'streaming',
          queuedMessageIds: [],
          lastActivityAt: 11,
        },
      },
      {
        type: 'message.upserted',
        chatId: 'chat-1',
        message: {
          id: 'assistant-2',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'new row' }],
          timestamp: 2,
        },
      },
    ];
    const aggregate: ChatStateChangedEvent = {
      schemaVersion: 1,
      eventId: 'aggregate-event',
      occurredAt: '2026-09-30T00:00:00.000Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 40,
      revision: 41,
      changes,
    };

    listeners.forEach((listener) => listener(aggregate));
    const frame = await nextFrame(opened.frames[Symbol.asyncIterator]());
    if (frame.kind !== 'item') throw new Error('Expected a chat event item.');

    expect(frame.item).toMatchObject({
      schemaVersion: 1,
      eventId: 'aggregate-event',
      baseRevision: 40,
      revision: 41,
      changes,
    });
    expect(frame.item.changes).toEqual(changes);
    expect(frame.item.changes[2]).toMatchObject({
      type: 'message.upserted',
      message: {
        id: 'assistant-1',
        blocks: [{ type: 'text', text: 'final content' }],
      },
    });
    expect(frame.cursor).toMatchObject({ sequence: 41 });

    opened.close();
    await runtime.shutdown();
  });

  it('accepts cursors issued to another subscriber and during replay', async () => {
    const { runtime, emit } = makeHarness();
    const first = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    const otherCaller = { ...caller, clientInstanceId: 'other-consumer' };
    const second = await runtime.openStream(
      'core.chat.events',
      { scope: 'all' },
      { caller: otherCaller },
    );
    emit(1);
    emit(2);
    const firstFrames = first.handle.frames[Symbol.asyncIterator]();
    const secondFrames = second.frames[Symbol.asyncIterator]();
    await nextFrame(firstFrames);
    const firstSecond = await nextFrame(firstFrames);
    const secondFirst = await nextFrame(secondFrames);
    await nextFrame(secondFrames);
    if (firstSecond.kind !== 'item' || secondFirst.kind !== 'item')
      throw new Error('Expected chat event items.');
    const resumed = await runtime.openStream(
      'core.chat.events',
      { scope: 'all', cursor: secondFirst.cursor },
      { caller: otherCaller },
    );
    const replay = await nextFrame(resumed.frames[Symbol.asyncIterator]());
    if (replay.kind !== 'item') throw new Error('Expected replay item.');
    emit(3);
    const replayResumed = await runtime.openStream(
      'core.chat.events',
      { scope: 'all', cursor: replay.cursor },
      { caller: otherCaller },
    );
    expect(
      await nextFrame(replayResumed.frames[Symbol.asyncIterator]()),
    ).toMatchObject({
      kind: 'item',
      item: { revision: 3 },
    });
    replayResumed.close();
    resumed.close();
    second.close();
    first.handle.close();
    await runtime.shutdown();
  });

  it('accepts a cursor resumed from inside its onFrame listener', async () => {
    const { runtime, emit } = makeHarness();
    const subscriber = { ...caller, clientInstanceId: 'reentrant-consumer' };
    const resumedFrames: ChatFrame[] = [];
    let resumedPromise: ReturnType<typeof runtime.openStream> | undefined;
    const first = await runtime.openStream(
      'core.chat.events',
      { scope: 'all' },
      {
        caller: subscriber,
        onFrame: (frame) => {
          if (frame.kind === 'item' && !resumedPromise) {
            resumedPromise = runtime.openStream(
              'core.chat.events',
              { scope: 'all', cursor: frame.cursor },
              {
                caller: subscriber,
                onFrame: (item) => resumedFrames.push(item),
              },
            );
          }
        },
      },
    );
    emit(1);
    const resumed = await resumedPromise;
    if (!resumed) throw new Error('Expected a reentrant subscription.');
    emit(2);
    expect(resumedFrames).toMatchObject([
      { kind: 'item', item: { revision: 2 } },
    ]);
    resumed.close();
    first.close();
    await runtime.shutdown();
  });

  it('bounds replay cursor aliases for retained batches', async () => {
    const { runtime, emit } = makeHarness();
    const live = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    emit(1);
    emit(2);
    const frames = live.handle.frames[Symbol.asyncIterator]();
    const first = await nextFrame(frames);
    const second = await nextFrame(frames);
    if (first.kind !== 'item' || second.kind !== 'item')
      throw new Error('Expected chat event items.');
    const otherCaller = { ...caller, clientInstanceId: 'other-consumer' };
    for (let index = 0; index < 130; index += 1) {
      const replay = await runtime.openStream(
        'core.chat.events',
        { scope: 'all', cursor: first.cursor },
        { caller: otherCaller },
      );
      expect(
        await nextFrame(replay.frames[Symbol.asyncIterator]()),
      ).toMatchObject({
        kind: 'item',
        item: { revision: 2 },
      });
      replay.close();
    }
    const expired = await runtime.openStream(
      'core.chat.events',
      { scope: 'all', cursor: second.cursor },
      { caller: otherCaller },
    );
    expect(
      await nextFrame(expired.frames[Symbol.asyncIterator]()),
    ).toMatchObject({
      kind: 'end',
      error: { code: 'core.chat.snapshotRequired' },
    });
    live.handle.close();
    await runtime.shutdown();
  });

  it('forwards large batches and undefined optional fields', async () => {
    const { runtime, listeners } = makeHarness();
    const opened = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    const event: ChatStateChangedEvent = {
      schemaVersion: 1,
      eventId: 'large-event',
      occurredAt: '2026-09-30T00:00:00.000Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 0,
      revision: 1,
      changes: [
        {
          type: 'tab.order_changed',
          tabIds: Array.from({ length: 4000 }, (_, i) => `tab-${i}`),
        },
        {
          type: 'tab.active_changed',
          activeTabId: 'tab-1',
          lastActiveEditableChatId: undefined,
        },
      ],
    };
    listeners.forEach((listener) => listener(event));
    const frame = await nextFrame(opened.handle.frames[Symbol.asyncIterator]());
    expect(frame).toMatchObject({ kind: 'item', item: event });
    if (frame.kind !== 'item') throw new Error('Expected a chat event item.');
    expect(opened.takeLegacyEvent(frame.cursor)).toBe(event);
    opened.handle.close();
    await runtime.shutdown();
  });

  it('projects host paths out of the stream while retaining the exact legacy event', async () => {
    const { runtime, listeners } = makeHarness();
    const opened = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    const pathMessage: PersistedChatMessage = {
      id: 'message-1',
      role: 'user',
      blocks: [
        { type: 'image', path: '/private/repo/image.png', alt: 'image' },
        {
          type: 'file_references',
          references: [
            {
              displayPath: '/private/repo/file.ts',
              absolutePath: '/private/repo/file.ts',
            },
          ],
        },
        {
          type: 'compaction_info',
          timestamp: 1,
          provider: 'claude',
          interfaceMode: 'canopy',
          transcriptPath: '/private/repo/transcript.json',
        },
      ],
      timestamp: 1,
      attachmentPaths: ['/private/repo/attachment.txt'],
      attachmentPromptContexts: [
        {
          attachmentPath: '/private/repo/attachment.txt',
          promptKind: 'linear-ticket',
        },
      ],
    };
    const approvalRule: ApprovalRule = {
      id: 'rule-1',
      behavior: 'allow',
      target: { kind: 'file-write', path: '/private/repo/out.ts' },
      createdAt: '2026-09-30T00:00:00.000Z',
      origin: 'prompt',
    };
    const staleSession = {
      droppedMessageText: 'retry',
      droppedFileReferences: [
        {
          displayPath: '/private/repo/stale.ts',
          absolutePath: '/private/repo/stale.ts',
        },
      ],
    };
    const hiddenMessage: PersistedChatMessage = {
      id: 'hidden-1',
      role: 'user',
      hidden: true,
      blocks: [{ type: 'text', text: 'host-only orchestration input' }],
      timestamp: 2,
    };
    const event: ChatStateChangedEvent = {
      schemaVersion: 1,
      eventId: 'file-event',
      occurredAt: '2026-09-30T00:00:00.000Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 0,
      revision: 1,
      changes: [
        {
          type: 'tab.upserted',
          tab: {
            id: 'file-tab',
            title: 'File',
            messages: [pathMessage],
            createdAt: '2026-09-30T00:00:00.000Z',
            kind: 'file',
            filePath: '/private/repo/file.ts',
            pendingRevertAttachmentPath: '/private/repo/revert.md',
            fileDiffContext: {
              path: '/private/repo/file.ts',
              source: 'uncommitted',
            },
            sessionApprovalRules: [approvalRule],
            staleSessionDetected: staleSession,
          },
        },
        {
          type: 'tab.metadata_patched',
          tabId: 'file-tab',
          patch: {
            filePath: '/private/repo/next.ts',
            sessionApprovalRules: [approvalRule],
            staleSessionDetected: staleSession,
            pinned: true,
          },
        },
        {
          type: 'message.upserted',
          chatId: 'file-tab',
          message: pathMessage,
        },
        {
          type: 'messages.replaced',
          chatId: 'file-tab',
          messages: [pathMessage, hiddenMessage],
          removedMessageIds: [],
        },
        {
          type: 'message.upserted',
          chatId: 'file-tab',
          message: hiddenMessage,
        },
      ],
    };
    listeners.forEach((listener) => listener(event));
    const frame = await nextFrame(opened.handle.frames[Symbol.asyncIterator]());
    if (frame.kind !== 'item') throw new Error('Expected a chat event item.');
    expect(JSON.stringify(frame.item)).not.toContain('/private/repo');
    expect(JSON.stringify(frame.item)).not.toContain('host-only orchestration');
    expect(frame.item.revision).toBe(event.revision);
    expect(frame.item.changes).toMatchObject([
      { type: 'tab.upserted', tab: { id: 'file-tab', kind: 'file' } },
      {
        type: 'tab.metadata_patched',
        tabId: 'file-tab',
        patch: { pinned: true },
      },
      { type: 'message.upserted', message: { id: 'message-1' } },
      {
        type: 'messages.replaced',
        messages: [{ id: 'message-1' }, { id: 'hidden-1', blocks: [] }],
      },
      { type: 'message.upserted', message: { id: 'hidden-1', blocks: [] } },
    ]);
    expect(opened.takeLegacyEvent(frame.cursor)).toBe(event);
    opened.handle.close();
    await runtime.shutdown();
  });

  it('ends with snapshot-required for a foreign cursor and cancels on close', async () => {
    const { runtime, listeners } = makeHarness();
    const stale = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all', cursor: { daemonEpoch: 'foreign', sequence: 1 } },
      { caller },
    );
    const staleFrame = await nextFrame(
      stale.handle.frames[Symbol.asyncIterator](),
    );
    expect(staleFrame).toMatchObject({
      kind: 'end',
      outcome: 'error',
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.snapshotRequired',
      },
    });
    const live = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller },
    );
    await new Promise(setImmediate);
    live.handle.close();
    const end = await nextFrame(live.handle.frames[Symbol.asyncIterator]());
    expect(end).toMatchObject({ kind: 'end', outcome: 'cancelled' });
    await new Promise(setImmediate);
    expect(listeners.size).toBe(0);
    await runtime.shutdown();
  });

  it('filters internal queue ids from portable runtime patch events', async () => {
    const { runtime, listeners } = makeHarness();
    const opened = await runtime.openStream(
      'core.chat.events',
      { scope: { projectId: 'project-1', worktreeId: 'worktree-1' } },
      { caller: { ...caller, clientInstanceId: 'scoped-consumer' } },
    );
    const target = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    };
    const queuedMessage = (
      id: string,
      request: Pick<
        ChatSendMessageRequest,
        'internalRow' | 'managedDelegationDeliveryId'
      >,
    ): PersistedHostQueuedMessage => ({
      id,
      request: { ...target, userMessageId: id, text: id, ...request },
      origin: 'desktop',
      enqueuedAtMs: 1,
    });
    const runtimeState: ChatRuntimeState & { turn: PersistedChatTurnState } = {
      status: 'streaming',
      queuedMessageIds: ['internal-row', 'visible-row', 'unknown-row'],
      turn: persistedTurnState(),
      queuedMessages: [
        queuedMessage('internal-row', {
          managedDelegationDeliveryId: 'internal-row',
          internalRow: {
            kind: 'delegation-request',
            delegationId: 'delegate-1',
            displayLine: 'Waiting for parent input',
          },
        }),
        queuedMessage('visible-row', {}),
      ],
    };
    const event: ChatStateChangedEvent = {
      schemaVersion: 1,
      eventId: 'runtime-patch-event',
      occurredAt: '2026-10-13T00:00:00.000Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 0,
      revision: 1,
      changes: [
        { type: 'runtime.patched', chatId: 'chat-1', runtime: runtimeState },
      ],
    };

    listeners.forEach((listener) => listener(event));
    const frame = await nextFrame(opened.frames[Symbol.asyncIterator]());

    if (frame.kind !== 'item') throw new Error('Expected a chat event item.');
    expect(frame.item.changes).toMatchObject([
      {
        type: 'runtime.patched',
        runtime: { queuedMessageIds: ['visible-row', 'unknown-row'] },
      },
    ]);
    expect(frame.item.changes[0]).not.toHaveProperty('runtime.queuedMessages');
    expect(frame.item.changes[0]).not.toHaveProperty('runtime.turn');
    expect(runtimeState.queuedMessageIds).toEqual([
      'internal-row',
      'visible-row',
      'unknown-row',
    ]);
    opened.close();
    await runtime.shutdown();
  });

  it('requires a snapshot after the live window expires and ends on abort', async () => {
    const { runtime, emit } = makeHarness();
    const controller = new AbortController();
    const live = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller, signal: controller.signal },
    );
    await new Promise(setImmediate);
    emit(1);
    const first = await nextFrame(live.handle.frames[Symbol.asyncIterator]());
    if (first.kind !== 'item') throw new Error('Expected chat event item.');
    for (let revision = 2; revision <= 130; revision += 1) emit(revision);
    const stale = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all', cursor: first.cursor },
      { caller },
    );
    expect(
      await nextFrame(stale.handle.frames[Symbol.asyncIterator]()),
    ).toMatchObject({
      kind: 'end',
      outcome: 'error',
      error: { code: 'core.chat.snapshotRequired' },
    });
    controller.abort();
    const frames = live.handle.frames[Symbol.asyncIterator]();
    let terminal: ChatFrame;
    do {
      terminal = await nextFrame(frames);
    } while (terminal.kind === 'item');
    expect(terminal).toMatchObject({ kind: 'end', outcome: 'cancelled' });
    await runtime.shutdown();
  });
});

describe('core.chat.events under the daemon agent host route (CAN-9199 S26)', () => {
  type DaemonFrame = Parameters<
    Parameters<DaemonChatEventsSession['open']>[1]['onFrame']
  >[0];

  // The route admits main's own legacy chat push (CAN-9199 read admission).
  const daemonRouteCaller = {
    ...caller,
    principalId: 'local-desktop-user',
    interfaceKind: 'desktop' as const,
  };

  function daemonHarness(
    open: DaemonChatEventsSession['open'],
    platform: 'darwin' | 'linux' | 'win32' = 'linux',
  ): {
    runtime: ReturnType<typeof createDesktopRuntime>;
    subscribe: jest.Mock;
  } {
    const subscribe = jest.fn(() => (): void => undefined);
    const port: ChatStateCommandPort = {
      getState: jest.fn(),
      getTranscriptPage: jest.fn(),
      searchTranscript: jest.fn(),
      readToolOutput: jest.fn(),
      readVisual: jest.fn(),
      command: jest.fn(),
      subscribe,
    };
    const runtime = createDesktopRuntime({
      getChatStatePort: () => port,
      chatEventsRoute: {
        route: () => 'daemon',
        platform: () => platform,
        daemon: { open },
      },
    });
    return { runtime, subscribe };
  }

  const daemonItem = {
    schemaVersion: 1 as const,
    eventId: 'daemon-event-7',
    occurredAt: '2026-12-11T00:00:00.000Z',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    baseRevision: 6,
    revision: 7,
    changes: [{ type: 'tab.removed' as const, tabId: 'tab-7' }],
  };

  it('selects the daemon on macOS, Linux and Windows alike', () => {
    expect(DAEMON_CHAT_EVENTS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    for (const platform of ['darwin', 'linux', 'win32'] as const)
      expect(
        createChatEventsRoute({
          route: () => 'daemon',
          platform: () => platform,
        }).selected(),
      ).toBe(true);
    expect(
      createChatEventsRoute({
        route: () => 'in_process',
        platform: () => 'linux',
      }).selected(),
    ).toBe(false);
  });

  it('restores a saved image, file mentions and older history in a paged fork event', async () => {
    const home = resolveCodexHomeFromEnvironment();
    if (!home) throw new Error('Missing image home');
    const saved = join(home, 'generated_images', 'thread', 'saved.png');
    const events = createDaemonChatEvents();
    const { runtime } = daemonHarness(async (params, options, attempt) => {
      attempt.markReached();
      const close = await events.open(
        params,
        { caller, requestId: 'fork', metadata: {}, signal: options.signal },
        {
          emit: (item, assigned) => {
            const cursor = { daemonEpoch: 'fork', sequence: 1 };
            assigned?.(cursor);
            options.onFrame({ kind: 'item', cursor, item });
            return cursor;
          },
          emitAt: jest.fn(),
          end: jest.fn(),
          endAt: jest.fn(),
        },
      );
      return { close };
    });
    const opened = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all' },
      { caller: daemonRouteCaller },
    );
    try {
      const { projectId, worktreeId, occurredAt } = daemonItem;
      // The repository publishes the newest bounded turn page, not all 302 rows.
      const transcriptWindow = {
        view: 'turns' as const,
        before: 300,
        totalMessages: 302,
        transcriptRevision: 7,
        messageOrdinals: { prompt: 300, answer: 301 },
        turns: [
          {
            id: 'prompt',
            start: 300,
            end: 302,
            complete: true,
            summary: computeTurnSummary([]),
            finalMessageIds: ['answer'],
          },
        ],
      };
      const tab = {
        id: 'fork',
        title: 'Fork: Source',
        createdAt: occurredAt,
        forkedFrom: { projectId, worktreeId, chatId: 'source' },
        transcriptLoaded: true,
        transcriptWindow,
        messages: [
          {
            id: 'prompt',
            role: 'user' as const,
            timestamp: 0,
            blocks: [
              {
                type: 'file_references' as const,
                references: [
                  {
                    displayPath: 'src/index.ts',
                    absolutePath: '/private/src/index.ts',
                  },
                  {
                    displayPath: '/private/notes.md',
                    absolutePath: '/private/notes.md',
                  },
                ],
              },
            ],
          },
          {
            id: 'answer',
            role: 'assistant' as const,
            timestamp: 1,
            blocks: [
              { type: 'image' as const, path: saved, alt: 'Saved' },
              {
                type: 'image' as const,
                path: join(home, 'private.png'),
                alt: 'Other',
              },
            ],
          },
        ],
      };
      events.publish({
        projectId,
        worktreeId,
        baseRevision: 0,
        revision: 1,
        applied: true,
        record: {
          v: 1,
          revision: 1,
          mutationId: 'fork',
          occurredAt,
          source: 'renderer-command',
          mutations: [{ type: 'tab.created', tab }],
        },
        state: {
          tabsFile: { version: 1, tabs: [tab], activeTabId: tab.id },
          archivesFile: { version: 1, archived: [] },
          runtimeByChatId: {},
        },
      });
      const frame = await nextFrame(
        opened.handle.frames[Symbol.asyncIterator](),
      );
      if (frame.kind !== 'item') throw new Error('Expected a fork event');
      expect(JSON.stringify(frame.item)).not.toContain('"path"');
      const change = opened.takeLegacyEvent(frame.cursor)?.changes[0];
      if (change?.type !== 'tab.upserted') throw new Error('Expected fork tab');
      expect(JSON.stringify(frame.item)).not.toContain('/private/');
      expect(change.tab).toMatchObject({
        transcriptLoaded: true,
        transcriptWindow,
        messages: [
          {
            id: 'prompt',
            blocks: [
              {
                type: 'file_references',
                references: [
                  { displayPath: 'src/index.ts', absolutePath: '' },
                  { displayPath: 'notes.md', absolutePath: '' },
                ],
              },
            ],
          },
          { id: 'answer' },
        ],
      });
      expect(change.tab.messages[1]?.blocks).toEqual([
        { type: 'image', path: saved, alt: 'Saved' },
        { type: 'image', path: '', alt: 'Other' },
      ]);
    } finally {
      opened.handle.close();
      events.close();
      await runtime.shutdown();
    }
  });

  it("forwards the daemon's batches at the daemon's cursors to the stream and the legacy push, never subscribing in process", async () => {
    let deliver: (frame: DaemonFrame) => void = () => undefined;
    const close = jest.fn();
    const open = jest.fn<
      ReturnType<DaemonChatEventsSession['open']>,
      Parameters<DaemonChatEventsSession['open']>
    >((_params, options, attempt) => {
      attempt.markReached();
      deliver = options.onFrame;
      return Promise.resolve({ close });
    });
    const { runtime, subscribe } = daemonHarness(open);
    const cursor = { daemonEpoch: 'chat-daemon-1', sequence: 6 };
    const opened = await runtime.openChatEventsForLegacyIpc(
      { scope: 'all', cursor },
      { caller: daemonRouteCaller },
    );
    try {
      expect(open).toHaveBeenCalledWith(
        { scope: 'all', cursor },
        expect.anything(),
        expect.anything(),
      );
      deliver({
        kind: 'item',
        cursor: { daemonEpoch: 'chat-daemon-1', sequence: 7 },
        item: daemonItem,
      });
      const frames = opened.handle.frames[Symbol.asyncIterator]();
      const frame = await nextFrame(frames);
      expect(frame).toMatchObject({
        kind: 'item',
        cursor: { daemonEpoch: 'chat-daemon-1', sequence: 7 },
        item: daemonItem,
      });
      expect(opened.takeLegacyEvent(frame.cursor)).toEqual(daemonItem);
      deliver({
        kind: 'end',
        cursor: { daemonEpoch: 'chat-daemon-1', sequence: 7 },
        outcome: 'error',
        error: {
          kind: 'failed_precondition',
          code: 'core.chat.snapshotRequired',
          message:
            'The chat event stream lost its place. Read a chat snapshot.',
          retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
        },
      });
      expect(await nextFrame(frames)).toMatchObject({
        kind: 'end',
        error: { code: 'core.chat.snapshotRequired' },
      });
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      opened.handle.close();
      await runtime.shutdown();
    }
  });

  it('ends typed when the daemon is unreachable or refuses, and never falls back in process', async () => {
    const unreachable = daemonHarness(() =>
      Promise.reject(new Error('The daemon is not running.')),
    );
    const refusing = daemonHarness((_params, _options, attempt) => {
      attempt.markReached();
      return Promise.reject(
        new CanopyClientError({
          kind: 'permission_denied',
          message: 'Workflow assistant chats are not read here.',
          retry: { kind: 'never' },
        }),
      );
    }, 'win32');
    try {
      const down = await unreachable.runtime.openStream(
        'core.chat.events',
        { scope: { projectId: 'project-1', worktreeId: 'worktree-1' } },
        { caller: daemonRouteCaller },
      );
      expect(
        await nextFrame(down.frames[Symbol.asyncIterator]()),
      ).toMatchObject({ kind: 'end', outcome: 'error' });
      down.close();
      const refused = await refusing.runtime.openStream(
        'core.chat.events',
        { scope: 'all' },
        { caller: daemonRouteCaller },
      );
      expect(
        await nextFrame(refused.frames[Symbol.asyncIterator]()),
      ).toMatchObject({
        kind: 'end',
        error: { kind: 'permission_denied' },
      });
      refused.close();
      expect(unreachable.subscribe).not.toHaveBeenCalled();
      expect(refusing.subscribe).not.toHaveBeenCalled();
    } finally {
      await unreachable.runtime.shutdown();
      await refusing.runtime.shutdown();
    }
  });
});

describe('chat queue push under the daemon agent host route (CAN-9199 CQ-2a)', () => {
  const push = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main-chat-push',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read' as const],
  };
  const window = { ...push, clientInstanceId: 'electron-web-contents:7' };
  const batch = (
    revision: number,
    changes: Record<string, unknown>[],
  ): Record<string, unknown> => ({
    schemaVersion: 1,
    eventId: `queue-event-${revision}`,
    occurredAt: '2026-12-13T00:00:00.000Z',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    baseRevision: revision - 1,
    revision,
    changes,
  });
  const runtime = (chatId: string): Record<string, unknown> => ({
    type: 'runtime.patched',
    chatId,
    runtime: { status: 'queued', queuedMessageIds: [] },
  });
  const settle = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 20));

  async function open(
    caller: typeof push,
    queueRefresh: {
      read: jest.Mock;
      send: jest.Mock;
    },
    retryBanner?: jest.Mock,
  ): Promise<(item: Record<string, unknown>) => void> {
    let onFrame: ((frame: never) => void) | undefined;
    const openDaemon: DaemonChatEventsSession['open'] = (
      _params,
      options,
      attempt,
    ) => {
      attempt.markReached();
      onFrame = options.onFrame;
      return Promise.resolve({ close: () => undefined });
    };
    const route = createChatEventsRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: { open: openDaemon },
      queueRefresh: { ...queueRefresh, delayMs: 0 },
      ...(retryBanner && { retryBanner }),
    } as never);
    let sequence = 0;
    await route.open(
      { scope: 'all' },
      {
        caller,
        requestId: 'cq2a-push',
        metadata: {},
        signal: new AbortController().signal,
      },
      {
        emit: jest.fn(),
        emitAt: jest.fn((cursor: unknown) => cursor),
        end: jest.fn(),
        endAt: jest.fn(),
      } as never,
      () => undefined,
    );
    return (item) =>
      onFrame?.({
        kind: 'item',
        cursor: { daemonEpoch: 'cq2a', sequence: (sequence += 1) },
        item,
      } as never);
  }

  it("sends each touched chat's daemon queue to the windows once per debounce, an emptied queue as empty, and holds no copy", async () => {
    const snapshot = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      queue: [{ id: 'q-1', text: 'Next', enqueuedAtMs: 1 }],
    };
    const read = jest.fn(() => Promise.resolve([snapshot]));
    const send = jest.fn();
    const emit = await open(push, { read, send });
    emit(batch(2, [runtime('chat-1')]));
    emit(batch(3, [runtime('chat-2'), { type: 'tab.metadata_patched' }]));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({
      projectId: 'project-1',
      worktreeId: 'worktree-1',
    });
    expect(send.mock.calls).toEqual([
      [snapshot],
      [
        {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-2',
          queue: [],
        },
      ],
    ]);
    // A batch that touches no runtime reads nothing.
    emit(batch(4, [{ type: 'tab.removed', tabId: 'tab-1' }]));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('CAN-9908 R1 clears a snapshot-hydrated retry without a preceding active push', async () => {
    const { readDaemonChatTransientRetrySnapshot } =
      await import('../daemon-chat-sessions-route');
    const banner = jest.fn();
    const emit = await open(
      push,
      { read: jest.fn(() => Promise.resolve([])), send: jest.fn() },
      banner,
    );
    const target = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-hydrated',
    };
    const state = {
      provider: 'claude',
      active: true,
      attempt: 1,
      maxAttempts: 5,
      nextRetryAt: 1000,
      exhausted: false,
    };
    const snapshot = await readDaemonChatTransientRetrySnapshot({
      route: () => 'daemon',
      platform: () => 'linux',
      session: () =>
        Promise.resolve({
          query: jest
            .fn()
            .mockResolvedValue({ entries: [{ ...target, state }] }),
          instruction: jest.fn(),
        }),
    });
    expect(snapshot).toMatchObject([{ ...target, data: state }]);
    // Another window's later read, once the retry is gone, keeps this
    // window's pending banner so the next patch still clears it.
    const read = (
      entries: readonly object[],
    ): ReturnType<typeof readDaemonChatTransientRetrySnapshot> =>
      readDaemonChatTransientRetrySnapshot({
        route: () => 'daemon',
        platform: () => 'linux',
        session: () =>
          Promise.resolve({
            query: jest.fn().mockResolvedValue({ entries }),
            instruction: jest.fn(),
          }),
      });
    await expect(read([])).resolves.toEqual([]);
    emit(batch(2, [runtime(target.chatId)]));
    emit(batch(3, [runtime(target.chatId)]));
    const cleared = {
      ...target,
      data: {
        ...state,
        type: 'canopy_transient_retry_state',
        active: false,
        nextRetryAt: null,
      },
    };
    expect(banner.mock.calls).toEqual([[cleared]]);

    // A removed tab is forgotten: neither its hydrated entry nor its shown
    // banner is cleared or deduplicated against later.
    const removed = { ...target, chatId: 'chat-removed' };
    await read([{ ...removed, state }]);
    emit(batch(4, [{ type: 'tab.removed', tabId: removed.chatId }]));
    emit(batch(5, [runtime(removed.chatId)]));
    expect(banner.mock.calls).toEqual([[cleared]]);
  });

  it("rebuilds the retry banner push from the daemon's committed retry state, once per change, and clears a shown banner (CAN-9908)", async () => {
    const read = jest.fn(() => Promise.resolve([]));
    const banner = jest.fn();
    const retry = {
      provider: 'claude',
      active: true,
      attempt: 1,
      maxAttempts: 5,
      nextRetryAt: 1_000,
      exhausted: false,
    };
    const patched = (
      chatId: string,
      transientRetry?: Record<string, unknown>,
    ): Record<string, unknown> => ({
      type: 'runtime.patched',
      chatId,
      runtime: {
        status: 'idle',
        queuedMessageIds: [],
        ...(transientRetry && { transientRetry }),
      },
    });
    const target = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    };
    // A window's own stream never drives the push.
    const windowStream = await open(window, { read, send: jest.fn() }, banner);
    windowStream(batch(2, [patched('chat-1', retry)]));
    expect(banner).not.toHaveBeenCalled();
    const emit = await open(push, { read, send: jest.fn() }, banner);
    emit(batch(2, [patched('chat-1', retry)]));
    // The same state again (another runtime change) is not pushed twice.
    emit(batch(3, [patched('chat-1', retry)]));
    // A chat with no shown banner and no retry pushes nothing.
    emit(batch(4, [patched('chat-2')]));
    emit(batch(5, [patched('chat-1', { ...retry, attempt: 2 })]));
    emit(batch(6, [patched('chat-1')]));
    expect(banner.mock.calls).toEqual([
      [{ ...target, data: { type: 'canopy_transient_retry_state', ...retry } }],
      [
        {
          ...target,
          data: {
            type: 'canopy_transient_retry_state',
            ...retry,
            attempt: 2,
          },
        },
      ],
      [
        {
          ...target,
          data: {
            type: 'canopy_transient_retry_state',
            ...retry,
            attempt: 2,
            active: false,
            nextRetryAt: null,
          },
        },
      ],
    ]);
  });

  it("reads nothing for another subscriber's stream, and a failed read pushes nothing", async () => {
    const read = jest.fn(() => Promise.reject(new Error('daemon gone')));
    const send = jest.fn();
    const windowStream = await open(window, { read, send });
    windowStream(batch(2, [runtime('chat-1')]));
    await settle();
    expect(read).not.toHaveBeenCalled();
    const legacy = await open(push, { read, send });
    legacy(batch(2, [runtime('chat-1')]));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('follows a failed queue read once with the batches that arrived during it, in order, and stops when nothing newer arrives', async () => {
    const first = Promise.withResolvers<never>();
    const snapshot = (chatId: string): Record<string, unknown> => ({
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId,
      queue: [{ id: `q-${chatId}`, text: 'Next', enqueuedAtMs: 1 }],
    });
    const read = jest
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() =>
        Promise.resolve([snapshot('chat-1'), snapshot('chat-2')]),
      )
      .mockImplementation(() => Promise.reject(new Error('daemon gone')));
    const send = jest.fn();
    const emit = await open(push, { read, send });
    emit(batch(2, [runtime('chat-1')]));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    // A newer batch arrives while that read runs, then the read fails.
    emit(batch(3, [runtime('chat-2')]));
    first.reject(new Error('daemon busy'));
    await settle();
    // One follow-up, with no third event, delivers both chats in order.
    expect(read).toHaveBeenCalledTimes(2);
    expect(
      send.mock.calls.map(([event]) => (event as { chatId: string }).chatId),
    ).toEqual(['chat-1', 'chat-2']);
    // A failed read with nothing newer during it is not retried in a loop.
    emit(batch(4, [runtime('chat-3')]));
    await settle();
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("delivers the daemon queue push only to this computer's own windows: no bridge and no send observer, so Remote Control never mirrors its host paths", async () => {
    const route = await import('../daemon-chat-events-route');
    const { observeWebContentsSends } =
      await import('../../lib/web-contents-send');
    const { createMainWindowPushSource } =
      await import('../../remote-control/host/main-window-pushes');
    interface FakeWindow {
      isDestroyed(): boolean;
      webContents: { id: number; isDestroyed(): boolean; send: jest.Mock };
    }
    const window = (id: number): FakeWindow => ({
      isDestroyed: (): boolean => false,
      webContents: { id, isDestroyed: (): boolean => false, send: jest.fn() },
    });
    const main = window(1);
    const bridge = window(2);
    const observed = jest.fn();
    const stopObserving = observeWebContentsSends(observed);
    const mirrored = jest.fn();
    const stopMirror = createMainWindowPushSource(
      () => main.webContents,
    ).subscribe(mirrored, { terminalOutput: false });
    try {
      const event = {
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        queue: [
          {
            id: 'q-1',
            text: 'Next',
            enqueuedAtMs: 1,
            attachmentPaths: ['/host/only/a.png'],
          },
        ],
      };
      route.deliverLocalChatQueueUpdate(
        [main, bridge] as never,
        event as never,
        (contents) => contents === bridge.webContents,
      );
      expect(main.webContents.send).toHaveBeenCalledWith(
        'chat:queue-updated',
        event,
      );
      expect(bridge.webContents.send).not.toHaveBeenCalled();
      expect(observed).not.toHaveBeenCalled();
      expect(mirrored).not.toHaveBeenCalled();
    } finally {
      stopMirror();
      stopObserving();
    }
  });
});

registerDaemonCommitMessagesAndBranchNamingRouteSuite();
registerSharedMultiRepoCreateRouteSuite();
