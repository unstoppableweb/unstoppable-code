/**
 * CAN-8201: Bot memory stays on this computer (phase 02 R3-D02, R3-D04,
 * R4-D03, R5-D05). Drives the real host session over an encrypted session
 * pair: a Bot chat's memory tool inputs and results, and injected local
 * memory, never reach a paired controller through live events, reloaded
 * transcripts, tool-output and content reads, in-chat search, the Audit
 * Trail transcript route or global chat search. The values this computer
 * holds are never changed, and a non-Bot chat reaches the controller exactly
 * as before. Only the bridge window is a fake that answers each channel.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as BotMemoryRemote from '../../memory/local/bot-memory-remote';
import type * as ChatSearchQuery from '../../chat-search/query';

const mockAuditEntries = new Map<
  string,
  { eventType: string; projectId?: string }
>();
const mockSearchBodies = new Map<string, string[]>();

jest.mock('../../observability', () => {
  const remote: typeof BotMemoryRemote = jest.requireActual(
    '../../memory/local/bot-memory-remote',
  );
  return {
    getObservabilityService: (): object => ({
      recordAppDiagnostic: (): void => undefined,
      auditTranscriptBotMemoryOrigin: (request: {
        id: string;
      }): Promise<BotMemoryRemote.BotMemoryOrigin> =>
        Promise.resolve(
          remote.botMemoryOriginForAuditEntry(mockAuditEntries.get(request.id)),
        ),
    }),
  };
});
jest.mock('../../chat-search/service', () => {
  const query: typeof ChatSearchQuery = jest.requireActual(
    '../../chat-search/query',
  );
  return {
    getChatSearchService: (): object => ({
      withoutBotMemoryMatches: (response: unknown, text: unknown): unknown =>
        query.withoutBotMemorySearchMatches(
          (docId) => {
            const bodies = mockSearchBodies.get(docId);
            if (bodies === undefined) throw new Error('no body');
            return bodies;
          },
          response,
          text,
        ),
    }),
  };
});

import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { RemoteUploadStore } from '../host/uploads';
import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';
import {
  BOT_MEMORY_INDEX_CLOSE,
  BOT_MEMORY_INDEX_OPEN,
} from '../../memory/local/bot-memory-remote';

const VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.4.0',
};

const NOTE = 'note-marker-8201-remote';
const RESULT = 'result-marker-8201-remote';
const FILE_KEY = 'notes/2026-11-28-key-8201.md';
const INJECTED = 'injected-marker-8201-remote';
const SAVE = 'mcp__canopy__SaveMemory';
const BOT = 'app-advisor';
const OTHER = 'project-8201';

type BridgeHandler = (args: readonly unknown[]) => Promise<unknown>;

interface Harness {
  controller: RpcPeer;
  pushes: Array<{ channel: string; args: unknown[] }>;
  mainPush: (channel: string, args: unknown[]) => void;
  close: () => void;
}

async function harness(
  handlers: Readonly<Record<string, BridgeHandler>> = {},
): Promise<Harness> {
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const mainListeners = new Set<(channel: string, args: unknown[]) => void>();
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: (channel: string, args: unknown[]): Promise<unknown> =>
      handlers[channel]?.(args) ?? Promise.resolve(null),
    post: (): void => undefined,
    onPush: (): (() => void) => (): void => undefined,
    onClosed: (): (() => void) => (): void => undefined,
    destroy: (): void => undefined,
  };
  const session = new RemoteHostSession({
    session: responder,
    kind: 'desktop',
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
    mainWindowPushes: {
      subscribe: (listener): (() => void) => {
        mainListeners.add(listener);
        return (): void => {
          mainListeners.delete(listener);
        };
      },
    },
    uploads: new RemoteUploadStore(join(tmpdir(), 'controller-bot-memory')),
    readFile: (): Promise<never> =>
      Promise.reject(new Error('no reads in this test')),
    disposition: (): 'tunnel' => 'tunnel',
    isAuthorized: (): boolean => true,
    version: VERSION,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): void => undefined,
  });
  const pushes: Array<{ channel: string; args: unknown[] }> = [];
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (name, payload): void => {
      if (
        name === REMOTE_EVENTS.push &&
        typeof payload === 'object' &&
        payload !== null &&
        'channel' in payload &&
        typeof payload.channel === 'string' &&
        'args' in payload &&
        Array.isArray(payload.args)
      )
        pushes.push({ channel: payload.channel, args: payload.args });
    },
  });
  await controller.request(REMOTE_METHODS.hello, { version: VERSION });
  await session.start();
  return {
    controller,
    pushes,
    mainPush: (channel, args): void => {
      for (const listener of Array.from(mainListeners)) listener(channel, args);
    },
    close: (): void => {
      controller.close('closed');
      session.rpc.close('closed');
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await flushRelay();
}

/** A Claude memory call and its result, as the provider streams them. */
function claudeEvents(
  projectId: string | undefined,
  callId: string,
): Array<Record<string, unknown>> {
  const scope = {
    ...(projectId === undefined ? {} : { projectId }),
    worktreeId: 'global',
    chatId: 'chat-1',
  };
  return [
    {
      ...scope,
      data: {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: callId,
              name: SAVE,
              input: { content: NOTE },
            },
          ],
        },
      },
    },
    {
      ...scope,
      data: {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: callId,
              content: [{ type: 'text', text: `${RESULT} saved ${FILE_KEY}` }],
            },
          ],
        },
      },
    },
  ];
}

function codexEvent(projectId: string): Record<string, unknown> {
  return {
    projectId,
    worktreeId: 'global',
    chatId: 'chat-1',
    data: {
      type: 'codex',
      event: {
        type: 'item.completed',
        item: {
          type: 'mcp_tool_call',
          id: 'codex-call-1',
          server: 'canopy',
          tool: 'canopy_save_memory',
          arguments: { content: NOTE },
          result: { content: [{ type: 'text', text: RESULT }] },
        },
      },
    },
  };
}

/** A persisted transcript page holding a memory call and a Bash call. */
function transcriptPage(): Record<string, unknown> {
  return {
    messages: [
      {
        id: 'm-user',
        role: 'user',
        timestamp: 1,
        blocks: [{ type: 'text', text: 'Remember this for me' }],
      },
      {
        id: 'm-memory',
        role: 'assistant',
        timestamp: 2,
        blocks: [
          {
            type: 'tool_use',
            toolUseId: 'page-memory-call',
            toolName: SAVE,
            input: JSON.stringify({ content: NOTE }),
          },
          {
            type: 'tool_result',
            toolUseId: 'page-memory-call',
            toolName: SAVE,
            output: `${RESULT} ${FILE_KEY}`,
            isError: false,
            fullOutputRef: { kind: 'chat-log', id: 'ref-1' },
          },
        ],
      },
      {
        id: 'm-bash',
        role: 'assistant',
        timestamp: 3,
        blocks: [
          {
            type: 'tool_use',
            toolUseId: 'page-bash-call',
            toolName: 'Bash',
            input: '{"command":"ls"}',
          },
          {
            type: 'tool_result',
            toolUseId: 'page-bash-call',
            toolName: 'Bash',
            output: 'bash-output-8201',
            isError: false,
          },
        ],
      },
    ],
    totalMessages: 3,
    transcriptRevision: 1,
  };
}

function auditTranscript(): Record<string, unknown> {
  return {
    type: 'success',
    lines: claudeEvents(BOT, 'audit-call').map((event) =>
      JSON.stringify(event.data),
    ),
    providerHint: 'claude',
    truncation: { truncated: false },
    injectedPrompts: [
      {
        kind: 'local_memory',
        provider: 'claude',
        applicationCondition: 'always',
        text: `<local_memory>${INJECTED}</local_memory>`,
      },
    ],
  };
}

function scopeRequest(projectId: string): Record<string, unknown> {
  return { projectId, worktreeId: 'global', chatId: 'chat-1' };
}

describe('Bot memory a paired controller receives (CAN-8201)', () => {
  let current: Harness | null = null;
  afterEach(() => {
    current?.close();
    current = null;
    mockAuditEntries.clear();
    mockSearchBodies.clear();
  });

  const invoke = (channel: string, request: unknown): Promise<unknown> => {
    if (!current) throw new Error('no harness');
    return current.controller.request(REMOTE_METHODS.invoke, {
      channel,
      args: [request],
    });
  };

  const pushedText = (): string => {
    if (!current) throw new Error('no harness');
    return JSON.stringify(current.pushes);
  };

  describe('live events (R3-D02)', () => {
    it("drops a Bot chat's memory tool input and result and keeps this computer's copy", async () => {
      current = await harness();
      const events = claudeEvents(BOT, 'live-call-1');
      const before = JSON.stringify(events);
      for (const event of events)
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      expect(current.pushes).toHaveLength(2);
      expect(pushedText()).not.toContain(NOTE);
      expect(pushedText()).not.toContain(RESULT);
      expect(pushedText()).not.toContain(FILE_KEY);
      // The controller still sees that the call ran.
      expect(pushedText()).toContain('SaveMemory');
      // This computer's own window keeps the text.
      expect(JSON.stringify(events)).toBe(before);
      expect(before).toContain(NOTE);
    });

    it("drops a Codex memory call's arguments and result", async () => {
      current = await harness();
      current.mainPush(IPC_CHANNELS.chatEvent, [codexEvent(BOT)]);
      await settle();
      expect(current.pushes).toHaveLength(1);
      expect(pushedText()).not.toContain(NOTE);
      expect(pushedText()).not.toContain(RESULT);
    });

    it('redacts a result whose call a controller that joined mid-turn never saw, and keeps a known Bash result', async () => {
      current = await harness();
      const scope = scopeRequest(BOT);
      current.mainPush(IPC_CHANNELS.chatEvent, [
        {
          ...scope,
          data: {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: 'bash-1', name: 'Bash', input: {} },
              ],
            },
          },
        },
      ]);
      for (const id of ['bash-1', 'never-seen-call'])
        current.mainPush(IPC_CHANNELS.chatEvent, [
          {
            ...scope,
            data: {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: id,
                    content: [{ type: 'text', text: `${id}-${RESULT}` }],
                  },
                ],
              },
            },
          },
        ]);
      await settle();
      expect(pushedText()).toContain(`bash-1-${RESULT}`);
      expect(pushedText()).not.toContain(`never-seen-call-${RESULT}`);
    });

    it('redacts a replayed event again', async () => {
      current = await harness();
      const events = claudeEvents(BOT, 'replayed-call');
      for (const event of [...events, ...events, { ...events[1] }])
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      // The host may skip an exact repeat; every copy it sends is redacted.
      expect(current.pushes.length).toBeGreaterThanOrEqual(2);
      expect(pushedText()).not.toContain(NOTE);
      expect(pushedText()).not.toContain(RESULT);
    });

    it('redacts without the Bot registry: a deleted Bot, Bots off or an unreadable registry change nothing', async () => {
      current = await harness();
      for (const event of claudeEvents(
        `bot--01jd8201${'z'.repeat(18)}`,
        'deleted-call',
      ))
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      expect(pushedText()).not.toContain(NOTE);
      expect(pushedText()).not.toContain(RESULT);
    });

    it('redacts a chat event whose origin cannot be told', async () => {
      current = await harness();
      for (const event of claudeEvents(undefined, 'unknown-call'))
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      expect(pushedText()).not.toContain(NOTE);
      expect(pushedText()).not.toContain(RESULT);
    });

    it("drops a memory result's structured copy beside its tool_result, and keeps a Bash one", async () => {
      const STRUCTURED = 'structured-marker-8201-remote';
      const frames = (projectId: string): Array<Record<string, unknown>> => {
        const scope = scopeRequest(projectId);
        const call = (id: string, name: string): Record<string, unknown> => ({
          ...scope,
          data: {
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id, name, input: {} }],
            },
          },
        });
        // The SDK repeats a result as `tool_use_result`, with no name or ID.
        const result = (id: string): Record<string, unknown> => ({
          ...scope,
          data: {
            type: 'user',
            parent_tool_use_id: null,
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id,
                  content: [{ type: 'text', text: 'ok' }],
                },
              ],
            },
            tool_use_result: { content: `${id}-${STRUCTURED}` },
          },
        });
        return [
          call('struct-memory', SAVE),
          result('struct-memory'),
          call('struct-bash', 'Bash'),
          result('struct-bash'),
          result('struct-unseen'),
        ];
      };
      current = await harness();
      const events = frames(BOT);
      const before = JSON.stringify(events);
      for (const event of events)
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      expect(pushedText()).not.toContain(`struct-memory-${STRUCTURED}`);
      expect(pushedText()).not.toContain(`struct-unseen-${STRUCTURED}`);
      expect(pushedText()).toContain(`struct-bash-${STRUCTURED}`);
      expect(JSON.stringify(events)).toBe(before);
      expect(before).toContain(`struct-memory-${STRUCTURED}`);
      current.close();

      current = await harness();
      const others = frames(OTHER);
      for (const event of others)
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      expect(current.pushes.map((push) => push.args[0])).toEqual(others);
    });

    it("sends a non-Bot chat's memory call exactly as before", async () => {
      current = await harness();
      const events = [...claudeEvents(OTHER, 'other-call'), codexEvent(OTHER)];
      for (const event of events)
        current.mainPush(IPC_CHANNELS.chatEvent, [event]);
      await settle();
      expect(current.pushes.map((push) => push.args[0])).toEqual(events);
    });
  });

  describe('reloaded history and explicit reads (R3-D04)', () => {
    it("drops a Bot chat's memory text from a transcript page, and not a non-Bot one's", async () => {
      current = await harness({
        [IPC_CHANNELS.chatGetTranscriptPage]: () =>
          Promise.resolve(transcriptPage()),
      });
      const local = JSON.stringify(transcriptPage());
      expect(local).toContain(NOTE);
      expect(local).toContain(FILE_KEY);
      const bot = JSON.stringify(
        await invoke(IPC_CHANNELS.chatGetTranscriptPage, scopeRequest(BOT)),
      );
      expect(bot).not.toContain(NOTE);
      expect(bot).not.toContain(RESULT);
      expect(bot).not.toContain(FILE_KEY);
      expect(bot).not.toContain('ref-1');
      expect(bot).toContain('bash-output-8201');
      expect(
        await invoke(IPC_CHANNELS.chatGetTranscriptPage, scopeRequest(OTHER)),
      ).toEqual(transcriptPage());
    });

    it('reads tool output: a memory result is replaced, a Bash result found by paging is kept', async () => {
      current = await harness({
        [IPC_CHANNELS.chatGetTranscriptPage]: () =>
          Promise.resolve(transcriptPage()),
        [IPC_CHANNELS.chatReadToolOutput]: ([request]) =>
          Promise.resolve({
            text:
              typeof request === 'object' &&
              request !== null &&
              Reflect.get(request, 'toolUseId') === 'page-bash-call'
                ? 'bash-output-8201'
                : `${RESULT} ${FILE_KEY}`,
            byteLength: 64,
            nextOffset: 64,
          }),
      });
      const read = (projectId: string, toolUseId: string): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatReadToolOutput, {
          ...scopeRequest(projectId),
          messageId: 'm',
          toolUseId,
          requestId: 'r',
          reference: { kind: 'chat-log', id: 'ref-1' },
          offset: 0,
          limit: 64,
        });
      const memory = JSON.stringify(await read(BOT, 'page-memory-call'));
      expect(memory).not.toContain(RESULT);
      expect(memory).not.toContain(FILE_KEY);
      expect(memory).not.toContain('nextOffset');
      expect(JSON.stringify(await read(BOT, 'page-bash-call'))).toContain(
        'bash-output-8201',
      );
      expect(JSON.stringify(await read(BOT, 'call-on-no-page'))).not.toContain(
        RESULT,
      );
      expect(await read(OTHER, 'page-memory-call')).toEqual({
        text: `${RESULT} ${FILE_KEY}`,
        byteLength: 64,
        nextOffset: 64,
      });
    });

    it('in-chat search drops matches in memory messages, and not in a non-Bot chat', async () => {
      const result = {
        matches: [
          { messageId: 'm-user', turnId: 't', count: 1 },
          { messageId: 'm-memory', turnId: 't', count: 2 },
        ],
        totalCount: 3,
      };
      current = await harness({
        [IPC_CHANNELS.chatGetTranscriptPage]: () =>
          Promise.resolve(transcriptPage()),
        [IPC_CHANNELS.chatSearchTranscript]: () => Promise.resolve(result),
      });
      const search = (projectId: string): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatSearchTranscript, {
          ...scopeRequest(projectId),
          query: NOTE,
          requestId: 'r',
        });
      expect(await search(BOT)).toEqual({
        matches: [{ messageId: 'm-user', turnId: 't', count: 1 }],
        totalCount: 1,
      });
      expect(await search(OTHER)).toEqual(result);
    });

    it("in-chat search drops a Claude result message decided by its memory call, in page order or reversed, and keeps a Bash one's", async () => {
      // Claude keeps each tool result in its own message, with no tool name:
      // only the call in the assistant message before it names the tool.
      const MARKER = 'claude-result-marker-8201';
      const call = (id: string, name: string): Record<string, unknown> => ({
        id: `${id}-use`,
        role: 'assistant',
        timestamp: 1,
        blocks: [
          { type: 'tool_use', toolUseId: id, toolName: name, input: '{}' },
        ],
      });
      const result = (id: string): Record<string, unknown> => ({
        id: `${id}-result`,
        role: 'system',
        timestamp: 2,
        blocks: [
          {
            type: 'tool_result',
            toolUseId: id,
            toolName: '',
            output: `${MARKER} ${id}`,
            isError: false,
          },
        ],
      });
      const page = (
        items: Array<Record<string, unknown>>,
        before?: number,
      ): Record<string, unknown> => ({
        messages: items,
        totalMessages: 4,
        transcriptRevision: 1,
        ...(before === undefined ? {} : { before }),
      });
      // `same`: both calls and results on one page, in transcript order.
      // `paged`: the newest page holds the results; their calls are older.
      const pages = (
        chatId: unknown,
        before: unknown,
      ): Record<string, unknown> => {
        if (chatId === 'chat-same')
          return page([
            call('same-memory', SAVE),
            result('same-memory'),
            call('same-bash', 'Bash'),
            result('same-bash'),
          ]);
        if (before === undefined)
          return page([result('paged-memory'), result('paged-bash')], 2);
        if (before === 2)
          return page(
            [call('paged-memory', SAVE), call('paged-bash', 'Bash')],
            0,
          );
        return page([]);
      };
      const matchesFor = (
        prefix: string,
      ): { matches: Array<Record<string, unknown>>; totalCount: number } => ({
        matches: [
          { messageId: `${prefix}-memory-result`, turnId: 't', count: 2 },
          { messageId: `${prefix}-bash-result`, turnId: 't', count: 1 },
        ],
        totalCount: 3,
      });
      const local = {
        same: matchesFor('same'),
        paged: matchesFor('paged'),
      };
      current = await harness({
        [IPC_CHANNELS.chatGetTranscriptPage]: ([request]) =>
          Promise.resolve(
            pages(
              typeof request === 'object' && request !== null
                ? Reflect.get(request, 'chatId')
                : undefined,
              typeof request === 'object' && request !== null
                ? Reflect.get(request, 'before')
                : undefined,
            ),
          ),
        [IPC_CHANNELS.chatSearchTranscript]: ([request]) =>
          Promise.resolve(
            typeof request === 'object' &&
              request !== null &&
              Reflect.get(request, 'chatId') === 'chat-same'
              ? local.same
              : local.paged,
          ),
      });
      const search = (projectId: string, chatId: string): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatSearchTranscript, {
          projectId,
          worktreeId: 'global',
          chatId,
          query: MARKER,
          requestId: 'r',
        });
      for (const prefix of ['same', 'paged'] as const) {
        const remote = await search(BOT, `chat-${prefix}`);
        expect(remote).toEqual({
          matches: [
            { messageId: `${prefix}-bash-result`, turnId: 't', count: 1 },
          ],
          totalCount: 1,
        });
        expect(JSON.stringify(remote)).not.toContain(`${prefix}-memory`);
        // This computer's own search still finds the memory result.
        expect(local[prefix].matches).toContainEqual({
          messageId: `${prefix}-memory-result`,
          turnId: 't',
          count: 2,
        });
        expect(await search(OTHER, `chat-${prefix}`)).toEqual(local[prefix]);
      }
    });

    it("reads a delegated Claude result message's content: a memory call's is replaced, a Bash one's is kept", async () => {
      const MARKER = 'delegated-result-marker-8201';
      const delegationPage = {
        messages: [
          {
            id: 'd-use',
            role: 'assistant',
            timestamp: 1,
            blocks: [
              { type: 'tool_use', toolUseId: 'd-memory', toolName: SAVE },
              { type: 'tool_use', toolUseId: 'd-bash', toolName: 'Bash' },
            ],
          },
          ...['d-memory', 'd-bash'].map((id) => ({
            id: `${id}-result`,
            role: 'system',
            timestamp: 2,
            blocks: [
              {
                type: 'tool_result',
                toolUseId: id,
                toolName: '',
                output: `${MARKER} ${id}`,
                isError: false,
              },
            ],
          })),
        ],
      };
      current = await harness({
        [IPC_CHANNELS.chatReadDelegationPage]: () =>
          Promise.resolve(delegationPage),
        [IPC_CHANNELS.chatReadDelegationContent]: ([request]) =>
          Promise.resolve({
            ok: true,
            value: {
              text: `${MARKER} ${String(
                typeof request === 'object' && request !== null
                  ? Reflect.get(request, 'messageId')
                  : '',
              )}`,
              byteLength: 64,
              nextOffset: 64,
            },
          }),
      });
      await invoke(IPC_CHANNELS.chatReadDelegationPage, scopeRequest(BOT));
      const read = (projectId: string, messageId: string): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatReadDelegationContent, {
          ...scopeRequest(projectId),
          messageId,
        });
      expect(JSON.stringify(await read(BOT, 'd-memory-result'))).not.toContain(
        MARKER,
      );
      expect(JSON.stringify(await read(BOT, 'd-bash-result'))).toContain(
        `${MARKER} d-bash-result`,
      );
      expect(await read(OTHER, 'd-memory-result')).toEqual({
        ok: true,
        value: {
          text: `${MARKER} d-memory-result`,
          byteLength: 64,
          nextOffset: 64,
        },
      });
    });
  });

  describe('Audit Trail transcripts (R4-D03)', () => {
    it("drops a Bot turn's memory text and injected memory; an unknown turn fails closed; a non-Bot turn is unchanged", async () => {
      mockAuditEntries.set('bot-turn', { eventType: 'app_advisor' });
      mockAuditEntries.set('other-turn', {
        eventType: 'worktree_chat',
        projectId: OTHER,
      });
      current = await harness({
        [IPC_CHANNELS.observabilityLoadTranscript]: () =>
          Promise.resolve(auditTranscript()),
      });
      const local = JSON.stringify(auditTranscript());
      expect(local).toContain(NOTE);
      expect(local).toContain(INJECTED);
      const load = (id: string): Promise<unknown> =>
        invoke(IPC_CHANNELS.observabilityLoadTranscript, {
          id,
          eventType: 'worktree_chat',
          startedAt: '2026-11-28T10:00:00.000Z',
        });
      for (const id of ['bot-turn', 'missing-turn']) {
        const remote = JSON.stringify(await load(id));
        expect(remote).not.toContain(NOTE);
        expect(remote).not.toContain(RESULT);
        expect(remote).not.toContain(INJECTED);
        expect(remote).toContain('SaveMemory');
      }
      expect(await load('other-turn')).toEqual(auditTranscript());
    });
  });

  describe('paired global chat search (R5-D05)', () => {
    it('drops a Bot hit that only memory text matches; a non-Bot hit is unchanged', async () => {
      const botHit = {
        docId: `${BOT}/global/chat-1/live`,
        projectId: BOT,
        worktreeId: 'global',
        chatId: 'chat-1',
        title: 'Memory chat',
        snippet: `note says ${NOTE}`,
        matchRanges: [{ start: 10, end: 10 + NOTE.length }],
      };
      const otherHit = {
        ...botHit,
        docId: `${OTHER}/wt/chat-2/live`,
        projectId: OTHER,
        chatId: 'chat-2',
      };
      mockSearchBodies.set(botHit.docId, [
        `User: hello\nAssistant:${BOT_MEMORY_INDEX_OPEN}note says ${NOTE}${BOT_MEMORY_INDEX_CLOSE}`,
      ]);
      current = await harness({
        [IPC_CHANNELS.chatSearchQuery]: () =>
          Promise.resolve({ results: [botHit, otherHit] }),
      });
      expect(
        await invoke(IPC_CHANNELS.chatSearchQuery, { query: NOTE }),
      ).toEqual({ results: [otherHit] });
    });
  });
});
