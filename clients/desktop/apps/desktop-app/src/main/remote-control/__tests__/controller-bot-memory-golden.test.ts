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
import { projectControllerHostOnly } from '../host/controller-host-only';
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

// CAN-8335: which inputs, answers and turns another computer drove decides
// this computer's host-only actions; no controller reads it.
describe('host-only remote provenance a paired controller receives (CAN-8335)', () => {
  let current: Harness | null = null;
  afterEach(() => {
    current?.close();
    current = null;
  });

  const scope = { projectId: OTHER, worktreeId: 'global', chatId: 'chat-1' };
  const remoteMessage = (): Record<string, unknown> => ({
    id: 'message-1',
    role: 'user',
    timestamp: 1,
    remoteInput: true,
    blocks: [
      { type: 'text', text: 'Go' },
      // Content that only uses the word keeps it.
      { type: 'tool_use', id: 'call-1', input: { remoteInput: true } },
    ],
  });
  const stripped = {
    id: 'message-1',
    role: 'user',
    timestamp: 1,
    blocks: [
      { type: 'text', text: 'Go' },
      { type: 'tool_use', id: 'call-1', input: { remoteInput: true } },
    ],
  };

  it('returns binary payloads as they are, without walking them', () => {
    const preview = new Uint8Array(4 * 1024 * 1024);
    const entries = jest.spyOn(Object, 'entries');
    try {
      expect(projectControllerHostOnly(preview)).toBe(preview);
      const wrapped = { data: preview.buffer, view: preview };
      expect(projectControllerHostOnly(wrapped)).toBe(wrapped);
      // Walked whole, never byte by byte.
      expect(
        entries.mock.calls.some(
          ([value]) => value === preview || value === preview.buffer,
        ),
      ).toBe(false);
    } finally {
      entries.mockRestore();
    }
  });

  // Census: every carrier of the three fields, filled at once. A carrier
  // the strip misses fails here, not in a review.
  it('leaves no host-only key anywhere in a fully populated payload, outside a tool input', () => {
    const mcpArguments = {
      role: 'user',
      remoteInput: true,
      messages: [{ role: 'user', remoteInput: true }],
    };
    const request = {
      ...scope,
      userMessageId: 'row-1',
      text: 'Go',
      remoteInput: true,
    };
    const tab = (id: string): Record<string, unknown> => ({
      id,
      title: 'Chat',
      createdAt: '2026-11-30T00:00:00.000Z',
      remoteTurnLatch: 'message-1',
      remoteTurnPendingBind: { turnId: 'turn-1', inputId: 'message-1' },
      messages: [
        {
          ...remoteMessage(),
          // A Codex MCP call's arguments are the tool's own content.
          blocks: [{ type: 'codex_mcp_call', arguments: mcpArguments }],
        },
      ],
      inputDelivery: {
        version: 1,
        epoch: 1,
        rows: [
          {
            id: 'delivery-1',
            state: 'picked-up',
            text: 'Go',
            createdAt: 1,
            payload: request,
            attempts: [
              { id: 'attempt-1', payloadSnapshot: request, pickedUpAt: 1 },
            ],
          },
        ],
      },
    });
    // A tab whose transcript wasn't loaded has no enumerable messages.
    const metadataTab = {
      id: 'chat-5',
      title: 'Chat',
      createdAt: '2026-11-30T00:00:00.000Z',
      remoteTurnLatch: 'message-1',
      remoteTurnPendingBind: { turnId: 'turn-1', inputId: 'message-1' },
      transcriptWindow: {
        totalMessages: 40,
        transcriptRevision: 1,
        latestHumanMessage: remoteMessage(),
      },
    };
    const payload = {
      // A transcript page's sticky latest prompt.
      latestHumanMessage: remoteMessage(),
      tabsFile: {
        tabs: [tab('chat-1'), metadataTab],
        pendingQuestions: [
          {
            requestId: 'question-1',
            chatId: 'chat-1',
            questions: [],
            remoteAnswerTurnId: 'turn-1',
          },
        ],
      },
      archivesFile: {
        archived: [{ archivedAt: 'x', turnCount: 1, tab: tab('chat-2') }],
      },
      runtimeByChatId: {
        'chat-1': {
          queuedMessages: [
            { id: 'row-1', origin: 'desktop', enqueuedAtMs: 1, request },
          ],
        },
      },
      changes: [
        { type: 'tab.upserted', tab: tab('chat-3') },
        { type: 'tab.upserted', tab: metadataTab },
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-1',
          patch: {
            remoteTurnLatch: 'message-1',
            remoteTurnPendingBind: { turnId: 'turn-1', inputId: 'message-1' },
            inputDelivery: tab('chat-4').inputDelivery,
          },
        },
        {
          type: 'message.upserted',
          chatId: 'chat-1',
          message: remoteMessage(),
        },
      ],
    };
    const survivors: string[] = [];
    const scan = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => scan(item, `${path}[${String(index)}]`));
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const record: Record<string, unknown> = Object.fromEntries(
        Object.entries(value),
      );
      // A tool call's input or arguments are its own content: allowlisted.
      if (record.type === 'tool_use') return;
      for (const [key, child] of Object.entries(record)) {
        if (key === 'arguments') continue;
        if (
          key === 'remoteInput' ||
          key === 'remoteTurnLatch' ||
          key === 'remoteTurnPendingBind' ||
          key === 'remoteAnswerTurnId'
        )
          survivors.push(`${path}.${key}`);
        scan(child, `${path}.${key}`);
      }
    };
    const projected = projectControllerHostOnly(payload);
    scan(projected, 'payload');
    expect(survivors).toEqual([]);
    // Content with a user role keeps its keys.
    expect(JSON.stringify(projected)).toContain(JSON.stringify(mcpArguments));
    // This computer's copy keeps them.
    scan(payload, 'payload');
    expect(survivors.length).toBeGreaterThan(0);
  });

  it("drops who asked for a Queue from a delivery row's intent, and keeps the intent (CAN-8457)", () => {
    const payload = {
      inputDelivery: {
        epoch: 0,
        rows: [
          {
            id: 'row-1',
            state: 'cancelled',
            queueIntent: { commandId: 'queue-1', epoch: 0, remote: true },
          },
        ],
      },
    };
    const projected = JSON.stringify(projectControllerHostOnly(payload));
    expect(projected).toContain('"commandId":"queue-1"');
    expect(projected).not.toContain('"remote"');
    // This computer's copy keeps it.
    expect(payload.inputDelivery.rows[0]?.queueIntent.remote).toBe(true);
  });

  it('drops them on every chat and archive channel, taken from the channel list itself, and keeps content that only uses the names', async () => {
    const channels = Object.values(IPC_CHANNELS).filter((channel) =>
      /chat|archiv/i.test(channel),
    );
    expect(channels).toContain(IPC_CHANNELS.archivedContainersReadChat);
    // A tool's input that only uses the names, even next to a message id.
    const toolInput = {
      userMessageId: 'kept',
      remoteInput: true,
      remoteTurnLatch: 'kept',
      remoteAnswerTurnId: 'kept',
    };
    const payload = (): Record<string, unknown> => ({
      tab: {
        id: 'chat-1',
        title: 'Chat',
        remoteTurnLatch: 'message-1',
        messages: [remoteMessage()],
      },
      changes: [
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-1',
          patch: { title: 'Chat', remoteTurnLatch: 'message-1' },
        },
      ],
      question: {
        requestId: 'question-1',
        chatId: 'chat-1',
        questions: [],
        remoteAnswerTurnId: 'turn-1',
      },
      queuedMessages: [
        {
          id: 'row-1',
          origin: 'desktop',
          enqueuedAtMs: 1,
          request: { ...scope, userMessageId: 'row-1', remoteInput: true },
        },
      ],
      // A record outside a queued row keeps a key of the same name.
      note: { userMessageId: 'row-1', remoteInput: true },
      tool: { type: 'tool_use', id: 'call-2', input: toolInput },
    });
    const expected = {
      tab: { id: 'chat-1', title: 'Chat', messages: [stripped] },
      changes: [
        {
          type: 'tab.metadata_patched',
          tabId: 'chat-1',
          patch: { title: 'Chat' },
        },
      ],
      question: { requestId: 'question-1', chatId: 'chat-1', questions: [] },
      queuedMessages: [
        {
          id: 'row-1',
          origin: 'desktop',
          enqueuedAtMs: 1,
          request: { ...scope, userMessageId: 'row-1' },
        },
      ],
      note: { userMessageId: 'row-1', remoteInput: true },
      tool: { type: 'tool_use', id: 'call-2', input: toolInput },
    };
    current = await harness(
      Object.fromEntries(
        channels.map((channel) => [
          channel,
          (): Promise<unknown> => Promise.resolve(payload()),
        ]),
      ),
    );
    const reached: string[] = [];
    for (const channel of channels) {
      let result: unknown;
      try {
        result = await current.controller.request(REMOTE_METHODS.invoke, {
          channel,
          args: [scope],
        });
      } catch {
        // A channel the host session refuses a desktop controller never
        // reaches its handler, so it carries nothing.
        continue;
      }
      reached.push(channel);
      expect({ channel, result }).toEqual({ channel, result: expected });
    }
    expect(reached).toContain(IPC_CHANNELS.archivedContainersReadChat);
    expect(reached).toContain(IPC_CHANNELS.chatGetState);
  });

  it('drops the latch, the message and request marks and the answer stamp from results and pushes, and keeps this computer copy', async () => {
    const state = {
      tabsFile: {
        tabs: [
          {
            id: 'chat-1',
            title: 'Chat',
            createdAt: '2026-11-30T00:00:00.000Z',
            remoteTurnLatch: 'message-1',
            messages: [remoteMessage()],
          },
        ],
        pendingQuestions: [
          {
            requestId: 'question-1',
            chatId: 'chat-1',
            questions: [],
            remoteAnswerTurnId: 'turn-1',
          },
        ],
      },
      runtimeByChatId: {
        'chat-1': {
          status: 'queued',
          queuedMessageIds: ['row-1'],
          queuedMessages: [
            {
              id: 'row-1',
              origin: 'desktop',
              enqueuedAtMs: 1,
              request: { ...scope, userMessageId: 'row-1', remoteInput: true },
            },
          ],
        },
      },
    };
    const page = { messages: [remoteMessage()], before: 0 };
    current = await harness({
      [IPC_CHANNELS.chatGetState]: () => Promise.resolve(state),
      [IPC_CHANNELS.chatGetTranscriptPage]: () => Promise.resolve(page),
    });
    const invoke = (channel: string): Promise<unknown> => {
      if (!current) throw new Error('no harness');
      return current.controller.request(REMOTE_METHODS.invoke, {
        channel,
        args: [scope],
      });
    };
    expect(await invoke(IPC_CHANNELS.chatGetState)).toEqual({
      tabsFile: {
        tabs: [
          {
            id: 'chat-1',
            title: 'Chat',
            createdAt: '2026-11-30T00:00:00.000Z',
            messages: [stripped],
          },
        ],
        pendingQuestions: [
          { requestId: 'question-1', chatId: 'chat-1', questions: [] },
        ],
      },
      runtimeByChatId: {
        'chat-1': {
          status: 'queued',
          queuedMessageIds: ['row-1'],
          queuedMessages: [
            {
              id: 'row-1',
              origin: 'desktop',
              enqueuedAtMs: 1,
              request: { ...scope, userMessageId: 'row-1' },
            },
          ],
        },
      },
    });
    expect(await invoke(IPC_CHANNELS.chatGetTranscriptPage)).toEqual({
      messages: [stripped],
      before: 0,
    });
    const event = {
      ...scope,
      data: {
        type: 'canopy_user_prompt',
        canopy_persisted_messages: [remoteMessage()],
      },
    };
    current.mainPush(IPC_CHANNELS.chatEvent, [event]);
    await settle();
    expect(current.pushes).toEqual([
      {
        channel: IPC_CHANNELS.chatEvent,
        args: [
          {
            ...scope,
            data: {
              type: 'canopy_user_prompt',
              canopy_persisted_messages: [stripped],
            },
          },
        ],
      },
    ]);
    // This computer's own values are unchanged.
    expect(state.tabsFile.tabs[0]?.remoteTurnLatch).toBe('message-1');
    expect(event.data.canopy_persisted_messages[0]).toMatchObject({
      remoteInput: true,
    });
  });
});
