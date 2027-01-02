import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRANSCRIPT_PAGE_SIZE } from '@canopy/agent-transcript/transcript-storage';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type * as RepositoryModule from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type * as StorageModule from '@canopy/core-runtime/storage';
import { readBotModeChangeMarker } from '@canopy/desktop-shared/lib/bot-mode-change';
import type * as CanopyPaths from '@canopy/execution-engine/canopy-paths';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import {
  CoreChatTranscriptPageParamsSchema,
  CoreChatUpdateParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import type { IpcMainInvokeEvent } from 'electron';
import type * as DaemonPorts from '../../../../../core-daemon/src/chat-host-ports';
import type * as DaemonLifecycle from '../../../../../core-daemon/src/chat-host-lifecycle';
import type * as DaemonReads from '../../../../../core-daemon/src/chat-host-reads';
import type * as DaemonRows from '../../../../../core-daemon/src/worktree-row-source';

const SCOPE = {
  projectId: APP_ADVISOR_PROJECT_ID,
  worktreeId: BOT_PRIMARY_SCOPE_ID,
};
const PRIMARY = 'primary-chat';
const OTHER = 'other-chat';
const AT = Date.parse('2026-12-25T09:00:00.000Z');
const OWN_APP: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:chat-lifecycle',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write', 'core.chat.ingest'],
};

const said = (id: string, text: string): PersistedChatMessage => ({
  id,
  role: 'user',
  timestamp: AT,
  blocks: [{ type: 'text', text }],
});

type Handler = (params: unknown, context: CanopyHandlerContext) => unknown;
type Handlers = Readonly<Record<string, Handler | undefined>>;
type Repository = Pick<
  RepositoryModule.ChatStateV2Repository,
  'getState' | 'transact' | 'transactWith'
>;

interface DaemonClient {
  readonly instruction: World['instruction'];
}

interface World {
  readonly repository: Repository;
  readonly instruction: jest.Mock<
    Promise<unknown>,
    [string, unknown, { metadata?: CanopyHandlerContext['metadata'] }?]
  >;
  readonly connect: jest.Mock<Promise<{ client: DaemonClient }>, []>;
  readonly save: (mode: BotMode) => Promise<unknown>;
  readonly mode: () => BotMode | undefined;
  readonly update: (
    action: object,
    caller?: Partial<CanopyCallerDescriptor>,
    scope?: { projectId: string; worktreeId: string },
  ) => Promise<unknown>;
  readonly messages: (chatId?: string) => Promise<PersistedChatMessage[]>;
  readonly page: () => Promise<PersistedChatMessage[]>;
}

type DaemonModules = Pick<typeof StorageModule, 'STORAGE_OWNERSHIP'> &
  Pick<typeof RepositoryModule, 'ChatStateV2Repository'> &
  Pick<typeof CanopyPaths, 'resetResolvedCanopyDataDirForTests'> &
  Pick<typeof DaemonRows, 'installDaemonWorktreeRowSource'> &
  Pick<typeof DaemonPorts, 'installDaemonChatHostPorts'> &
  Pick<typeof DaemonLifecycle, 'createDaemonChatLifecycleModule'> &
  Pick<typeof DaemonReads, 'createDaemonChatReadsModule'>;

async function loadDaemon(): Promise<DaemonModules> {
  let loaded: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    const { STORAGE_OWNERSHIP } = await import('@canopy/core-runtime/storage');
    const { ChatStateV2Repository } =
      await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
    const { resetResolvedCanopyDataDirForTests } =
      await import('@canopy/execution-engine/canopy-paths');
    const { installDaemonWorktreeRowSource } =
      await import('../../../../../core-daemon/src/worktree-row-source');
    const { installDaemonChatHostPorts } =
      await import('../../../../../core-daemon/src/chat-host-ports');
    const { createDaemonChatLifecycleModule } =
      await import('../../../../../core-daemon/src/chat-host-lifecycle');
    const { createDaemonChatReadsModule } =
      await import('../../../../../core-daemon/src/chat-host-reads');
    loaded = {
      STORAGE_OWNERSHIP,
      ChatStateV2Repository,
      resetResolvedCanopyDataDirForTests,
      installDaemonWorktreeRowSource,
      installDaemonChatHostPorts,
      createDaemonChatLifecycleModule,
      createDaemonChatReadsModule,
    };
  });
  if (!loaded) throw new Error('core-daemon was not loaded');
  return loaded;
}

async function withWorld(
  daemon: DaemonModules,
  run: (world: World) => Promise<void>,
): Promise<void> {
  const { resetResolvedCanopyDataDirForTests } =
    await import('@canopy/execution-engine/canopy-paths');
  const daemonAccess =
    await import('../../canopy-runtime/electron-daemon-access');
  const registry = await import('../../project-discovery/bots/registry');
  const primaryChat = await import('../primary-chat');
  const { createBotSettingsHandlers } = await import('../../ipc/bot-settings');
  const { createMainBotModeChangeRecorder } =
    await import('../bot-mode-change-row');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bot-mode-row-')));
  const dataDirBefore = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  daemon.resetResolvedCanopyDataDirForTests();
  const spies: jest.SpyInstance[] = [];
  let stop = (): Promise<void> => Promise.resolve();
  try {
    await mkdir(join(root, 'app-workspaces', APP_ADVISOR_PROJECT_ID), {
      recursive: true,
    });
    const ownership = daemon.STORAGE_OWNERSHIP;
    const releaseRows = daemon.installDaemonWorktreeRowSource(root);
    const releasePorts = daemon.installDaemonChatHostPorts({ dataRoot: root });
    const chats = new daemon.ChatStateV2Repository({
      writerPrincipal: 'daemon',
      ownershipRows: ownership,
      enableFormat4: true,
      format4Promotion: (): boolean => false,
    });
    stop = async (): Promise<void> => {
      await chats.drainAll();
      releasePorts();
      releaseRows();
    };
    const host = {
      dataRoot: root,
      getRepository: (): typeof chats => chats,
      ownership,
    };
    const instructions: Handlers =
      daemon.createDaemonChatLifecycleModule(host).handlers.instructions;
    const queries: Handlers =
      daemon.createDaemonChatReadsModule(host).handlers.queries;
    for (const [id, primary] of [
      [PRIMARY, true],
      [OTHER, false],
    ] as const)
      await chats.transact(
        SCOPE,
        [
          {
            type: 'tab.created',
            tab: {
              id,
              title: id,
              createdAt: new Date(AT).toISOString(),
              messages: [said(`${id}-hello`, 'Good morning')],
              ...(primary && { role: 'primary' as const }),
            },
          },
        ],
        {
          source: 'import',
          mutationId: `seed-${id}`,
          ...(primary && { trustedPrimaryRoleChange: true as const }),
        },
      );

    let calls = 0;
    const context = (
      metadata: CanopyHandlerContext['metadata'],
      caller: Partial<CanopyCallerDescriptor> = {},
    ): CanopyHandlerContext => ({
      requestId: `bot-mode-row-${(calls += 1)}`,
      caller: { ...OWN_APP, ...caller },
      metadata,
      signal: new AbortController().signal,
    });
    const serve = async (
      params: unknown,
      caller?: Partial<CanopyCallerDescriptor>,
    ): Promise<unknown> => {
      const handler = instructions['core.chat.update'];
      if (!handler) throw new Error('core.chat.update is not served');
      const parsed = CoreChatUpdateParamsSchema.parse(params);
      const answer: unknown = await handler(
        parsed,
        context({ idempotencyKey: parsed.commandId }, caller),
      );
      return answer;
    };
    const instruction: World['instruction'] = jest.fn((_name, params) =>
      serve(params),
    );
    const connect: World['connect'] = jest.fn(() =>
      Promise.resolve({ client: { instruction } }),
    );
    spies.push(
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local-desktop',
          canonicalDataRoot: root,
        }),
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: connect,
      } as never),
      jest.spyOn(registry, 'ensureBotRegistryLoaded').mockResolvedValue(),
      jest.spyOn(primaryChat, 'readBotPrimary').mockReturnValue({
        botId: APP_ADVISOR_BOT_ID,
        projectId: SCOPE.projectId,
        scopeId: BOT_PRIMARY_SCOPE_ID,
        chatId: PRIMARY,
        revision: 1,
      }),
    );
    let mode: BotMode | undefined = 'asks-first';
    const handlers = createBotSettingsHandlers({
      isTrustedSender: () => true,
      isEnabled: () => true,
      isBotModesEnabled: () => true,
      recordBotModeChange: createMainBotModeChangeRecorder(),
      runtime: () => {
        throw new Error('not used');
      },
      orchestratorBotMode: {
        read: () => Promise.resolve(mode),
        save: (next) => {
          mode = next;
          return Promise.resolve(mode);
        },
      },
      readAlwaysAllow: () => Promise.resolve(false),
      setAlwaysAllow: () => Promise.resolve(),
    });
    const messages = async (
      chatId = PRIMARY,
    ): Promise<PersistedChatMessage[]> =>
      (
        await chats.getState(SCOPE, {
          chatIds: [chatId],
          fullTranscript: true,
        })
      ).tabsFile.tabs.find(({ id }) => id === chatId)?.messages ?? [];
    await run({
      repository: chats,
      instruction,
      connect,
      save: (next) =>
        handlers.save({} as IpcMainInvokeEvent, {
          botId: APP_ADVISOR_BOT_ID,
          kind: 'botMode',
          botMode: next,
        }),
      mode: () => mode,
      update: (action, caller, scope = SCOPE) => {
        const commandId = `direct-${(calls += 1)}`;
        return serve(
          {
            ...scope,
            commandId,
            action,
            _meta: { idempotencyKey: commandId },
          },
          caller,
        );
      },
      messages,
      page: async () => {
        const read = queries['core.chat.transcript.page'];
        if (!read) throw new Error('The transcript page is not served');
        const page = (await read(
          CoreChatTranscriptPageParamsSchema.parse({
            scope: {
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
              chatId: PRIMARY,
            },
          }),
          context({}),
        )) as { messages: PersistedChatMessage[] };
        return page.messages;
      },
    });
  } finally {
    for (const each of spies.reverse()) each.mockRestore();
    await stop();
    if (dataDirBefore === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = dataDirBefore;
    resetResolvedCanopyDataDirForTests();
    daemon.resetResolvedCanopyDataDirForTests();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

const markers = (messages: readonly PersistedChatMessage[]): unknown[] =>
  messages.flatMap(({ role, blocks }) =>
    blocks.flatMap((block) => {
      const marker =
        role === 'system' && block.type === 'text'
          ? readBotModeChangeMarker(block.botModeChange)
          : null;
      return marker === null ? [] : [marker];
    }),
  );
const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
};
const waitFor = async (ready: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 500 && !ready(); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  if (!ready()) throw new Error('Waited too long');
};
const record = (mode: BotMode | null, tabId = PRIMARY): object => ({
  type: 'chat.record_bot_mode_change',
  tabId,
  before: 'asks-first',
  mode,
});

export function registerBotModeRowDaemonSuite(): void {
  describe('A Bot mode change leaves its row in the Primary chat core-daemon owns (CAN-9908)', () => {
    let daemon: DaemonModules;
    beforeAll(async () => {
      daemon = await loadDaemon();
    }, 120_000);

    it('saves withheld settings once per chat and text while the app cannot host chats', async () => {
      const before: unknown = Reflect.get(
        globalThis,
        '__CANOPY_SOURCE_BUILD__',
      );
      Reflect.set(globalThis, '__CANOPY_SOURCE_BUILD__', false);
      try {
        await jest.isolateModulesAsync(async () => {
          const { MAIN_MAY_HOST_CHATS } =
            await import('@canopy/desktop-shared/node/agent-host-route/main-chat-hosting');
          expect(MAIN_MAY_HOST_CHATS).toBe(false);
          const { checkClaudeStartsInApp } =
            await import('../../lib/claude-starts');
          const { claudeStarts } =
            await import('@canopy/execution-engine/node/claude/claude-query');
          checkClaudeStartsInApp();
          const starts = claudeStarts();
          if (!starts) throw new Error('Missing start checks');
          await withWorld(daemon, async ({ messages, instruction, update }) => {
            const notice = {
              files: [
                {
                  path: '/project/.mcp.json',
                  kind: 'changed' as const,
                  readable: true,
                },
              ],
              unsearched: false,
              endedBackgroundWork: false,
            };
            const action = {
              type: 'chat.record_withheld_settings',
              tabId: PRIMARY,
              ...notice,
            };
            const callers: Partial<CanopyCallerDescriptor>[] = [
              { grants: ['core.chat.write'] },
              { clientInstanceId: 'remote-bridge:1' },
              { principalId: 'remote-device:1' },
            ];
            for (const caller of callers)
              await expect(update(action, caller)).rejects.toMatchObject({
                payload: { kind: 'permission_denied' },
              });
            await expect(
              update({ ...action, text: 'arbitrary text' }),
            ).rejects.toThrow();
            for (const chatId of [PRIMARY, PRIMARY, OTHER])
              starts.tellChat({ ...SCOPE, chatId }, notice);
            await waitFor(() => instruction.mock.calls.length === 3);
            await Promise.all(
              instruction.mock.results.map((result) => {
                if (result.type !== 'return')
                  throw new Error('Missing daemon reply');
                return result.value;
              }),
            );
            await update({ ...action, unsearched: true });
            const changed: unknown = expect.stringContaining(
              '/project/.mcp.json (changed)',
            );
            const unsearched: unknown = expect.stringContaining('Some folders');
            const first = {
              role: 'system',
              blocks: [
                {
                  type: 'text',
                  text: changed,
                },
              ],
            };
            expect((await messages()).slice(1)).toMatchObject([
              first,
              {
                role: 'system',
                blocks: [{ text: unsearched }],
              },
            ]);
            expect((await messages(OTHER)).slice(1)).toMatchObject([first]);
          });
        });
      } finally {
        if (before === undefined)
          Reflect.deleteProperty(globalThis, '__CANOPY_SOURCE_BUILD__');
        else Reflect.set(globalThis, '__CANOPY_SOURCE_BUILD__', before);
      }
    }, 60_000);

    it('adds one row for each change, none for the same mode, and the window reads it back', async () => {
      await withWorld(daemon, async ({ save, messages, page }) => {
        await expect(save('autopilot')).resolves.toEqual({
          kind: 'botMode',
          botMode: 'autopilot',
        });
        await save('autopilot');
        await save('read-only');
        const stored = await messages();
        expect(stored.map(({ id }) => id)).toEqual([
          `${PRIMARY}-hello`,
          'bot-mode-change:1',
          'bot-mode-change:2',
        ]);
        expect(stored[1]).toMatchObject({
          role: 'system',
          blocks: [
            {
              type: 'text',
              text: 'Mode changed to Autopilot by you.',
              verbatim: true,
              botModeChange: { mode: 'autopilot', sequence: 1 },
            },
          ],
        });
        expect(markers(await page())).toEqual([
          { mode: 'autopilot', sequence: 1 },
          { mode: 'read-only', sequence: 2 },
        ]);
        expect(await messages(OTHER)).toHaveLength(1);
      });
    }, 60_000);

    it('keeps a message that arrives at the same time, decides on the rows stored by then, and starts no turn', async () => {
      await withWorld(daemon, async ({ repository, update, messages }) => {
        await Promise.all([
          update(record('autopilot')),
          repository.transact(
            SCOPE,
            [
              {
                type: 'message.upserted',
                chatId: PRIMARY,
                message: said('meanwhile', 'Is the release out?'),
              },
            ],
            { source: 'automation', chatIds: [PRIMARY] },
          ),
          update(record('read-only')),
        ]);
        const stored = await messages();
        expect(stored.map(({ id }) => id).sort()).toEqual([
          'bot-mode-change:1',
          'bot-mode-change:2',
          'meanwhile',
          `${PRIMARY}-hello`,
        ]);
        expect(
          stored
            .filter(({ role }) => role === 'user')
            .map(({ blocks }) => blocks),
        ).toEqual([
          [{ type: 'text', text: 'Good morning' }],
          [{ type: 'text', text: 'Is the release out?' }],
        ]);
        const runtime = (await repository.getState(SCOPE)).runtimeByChatId[
          PRIMARY
        ];
        expect(runtime?.activeTurn).toBeUndefined();
        expect(runtime?.queuedMessageIds ?? []).toEqual([]);
      });
    }, 60_000);

    it('counts a row that is more than a page of messages back, and leaves it as it was', async () => {
      await withWorld(daemon, async ({ repository, save, messages }) => {
        await save('autopilot');
        await repository.transact(
          SCOPE,
          Array.from({ length: TRANSCRIPT_PAGE_SIZE + 20 }, (_, index) => ({
            type: 'message.upserted' as const,
            chatId: PRIMARY,
            message: said(`later-${index}`, `Later message ${index}`),
          })),
          { source: 'automation', chatIds: [PRIMARY] },
        );
        await save('read-only');
        const stored = await messages();
        expect(markers(stored)).toEqual([
          { mode: 'autopilot', sequence: 1 },
          { mode: 'read-only', sequence: 2 },
        ]);
        expect(stored).toHaveLength(TRANSCRIPT_PAGE_SIZE + 23);
      });
    }, 60_000);

    it('saves the mode when the row cannot be written, and the next save adds the row that is due', async () => {
      await withWorld(daemon, async ({ instruction, save, mode, messages }) => {
        await save('autopilot');
        instruction.mockRejectedValueOnce(new Error('core-daemon stopped'));
        await expect(save('read-only')).resolves.toEqual({
          kind: 'botMode',
          botMode: 'read-only',
        });
        expect(mode()).toBe('read-only');
        expect(markers(await messages())).toEqual([
          { mode: 'autopilot', sequence: 1 },
        ]);
        await save('read-only');
        expect(markers(await messages())).toEqual([
          { mode: 'autopilot', sequence: 1 },
          { mode: 'read-only', sequence: 2 },
        ]);
      });
    }, 60_000);

    it('answers when the limit passes before core-daemon can be reached, and never sends that row late', async () => {
      await withWorld(
        daemon,
        async ({ instruction, connect, save, mode, messages }) => {
          await save('autopilot');
          instruction.mockClear();
          const limit = new AbortController();
          const timeout = jest
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValue(limit.signal);
          let reach = (): void => undefined;
          connect.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                reach = (): void => resolve({ client: { instruction } });
              }),
          );
          let answer: unknown = 'none yet';
          const saving = save('read-only').then((saved) => {
            answer = saved;
          });
          try {
            await waitFor(() => connect.mock.calls.length === 2);
            await turns();
            expect(answer).toBe('none yet');
            limit.abort(new DOMException('Timed out', 'TimeoutError'));
            await turns();
            expect(answer).toEqual({ kind: 'botMode', botMode: 'read-only' });
            expect(timeout).toHaveBeenCalledWith(10_000);
          } finally {
            timeout.mockRestore();
            reach();
            await saving;
          }
          await turns();
          expect(mode()).toBe('read-only');
          expect(instruction).not.toHaveBeenCalled();
          expect(markers(await messages())).toEqual([
            { mode: 'autopilot', sequence: 1 },
          ]);
          await save('read-only');
          expect(markers(await messages())).toEqual([
            { mode: 'autopilot', sequence: 1 },
            { mode: 'read-only', sequence: 2 },
          ]);
        },
      );
    }, 60_000);

    it("takes the row only from this computer's own app, and only for a Bot's Primary chat", async () => {
      await withWorld(daemon, async ({ repository, update, messages }) => {
        const callers: Partial<CanopyCallerDescriptor>[] = [
          { interfaceKind: 'cli' },
          { interfaceKind: 'mcp' },
          { grants: ['core.chat.write'] },
          { clientInstanceId: 'remote-bridge:1' },
          { principalId: 'remote-device:1' },
        ];
        for (const caller of callers)
          await expect(
            update(record('autopilot'), caller),
          ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        for (const tabId of [OTHER, 'no-such-chat'])
          await expect(
            update(record('autopilot', tabId)),
          ).resolves.toMatchObject({ outcome: 'not_found' });
        const task = { ...SCOPE, worktreeId: 'entry-mode-row' };
        await repository.transactWith(
          task,
          () => [
            {
              type: 'tab.created',
              tab: {
                id: PRIMARY,
                title: 'A task',
                createdAt: new Date(AT).toISOString(),
                messages: [said('task-hello', 'Start here')],
                role: 'primary',
              },
            },
          ],
          { source: 'import', trustedPrimaryRoleChange: true },
        );
        await expect(
          update(record('autopilot'), {}, task),
        ).resolves.toMatchObject({ outcome: 'not_found' });
        const { tabs } = (
          await repository.getState(task, {
            chatIds: [PRIMARY],
            fullTranscript: true,
          })
        ).tabsFile;
        expect(tabs.flatMap(({ messages }) => messages)).toHaveLength(1);
        expect(await messages()).toHaveLength(1);
        expect(await messages(OTHER)).toHaveLength(1);
      });
    }, 60_000);

    it("refuses the row on the app's own chat route, so no window, agent tool or paired computer can send it", async () => {
      const { createCoreChatCommandAdapter } =
        await import('../../canopy-runtime/core-chat-command-adapter');
      const { instructions } = createCoreChatCommandAdapter(() => null);
      await expect(
        instructions['core.chat.update']({
          ...SCOPE,
          commandId: 'through-main',
          action: record('autopilot'),
          _meta: { idempotencyKey: 'through-main' },
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { reason: 'unserved' },
        },
      });
    }, 60_000);
  });
}
