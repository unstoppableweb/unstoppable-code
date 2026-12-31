import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import {
  buildChatChildSearchDoc,
  buildChatSearchDoc,
} from '@canopy/core-runtime/node/chat/search/indexer';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { createConsolidationScheduler } from '@canopy/core-runtime/node/memory/consolidation';
import { readChatLearningPreferences } from '@canopy/core-runtime/node/memory/transcript-learning/gate';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  createDaemonChatSearchEngine,
  createDaemonChatSearchModule,
  daemonChatSearchIndexPath,
  type DaemonChatSearchEngine,
} from '../../../../core-daemon/src/chat-host-search';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/desktop-shared/types';
import {
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { ChatSearchService } from '../chat-search/service';

const WORKSPACE = 'ws-b2-r0';
const WORKTREE = '33333333-3333-4333-8333-333333333333';

const daemonRows: readonly StorageOwnershipRow[] = [
  ...STORAGE_OWNERSHIP.filter(
    (row) => !AGENT_HOST_NAMESPACES.includes(row.id as never),
  ),
  ...AGENT_HOST_NAMESPACES.map((id): StorageOwnershipRow => ({
    id,
    transitionOwner: 'daemon',
    currentWriters: ['daemon'],
    schemaVersion: 1,
    backupPolicy: 'required_before_flip',
  })),
];

export async function startAdvisorSearchEngine(): Promise<{
  readonly engine: DaemonChatSearchEngine;
  loseText(chatId: string): void;
  close(): Promise<void>;
}> {
  const createdAt = '2026-12-14T10:00:00.000Z';
  const timestamp = Date.parse(createdAt);
  const memoryChat = (
    id: string,
    text: string,
  ): Parameters<
    ReturnType<DaemonChatSearchEngine['openIndexer']>['upsertLiveTab']
  >[2] => ({
    id,
    title: 'Memory chat',
    createdAt,
    messages: [
      {
        id: `${id}-m1`,
        role: 'user',
        timestamp,
        blocks: [{ type: 'text', text }],
      },
      {
        id: `${id}-m2`,
        role: 'assistant',
        timestamp,
        blocks: [
          {
            type: 'tool_result',
            toolUseId: `${id}-t1`,
            toolName: 'mcp__canopy__SearchMemory',
            output: 'secretmemo kept privately',
            isError: false,
          },
        ],
      },
    ],
  });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'advisor-search-')));
  const engine = createDaemonChatSearchEngine({
    dataRoot: root,
    ownership: daemonRows,
  });
  engine.openIndexer().replaceLiveTabs('app-advisor', 'entry-1', {
    version: 1,
    activeTabId: 'advisor-chat',
    tabs: [
      {
        id: 'advisor-chat',
        title: 'Advisor chat',
        createdAt: '2026-12-14T10:00:00.000Z',
        messages: [
          {
            id: 'advisor-m1',
            role: 'user',
            timestamp: Date.parse('2026-12-14T10:00:00.000Z'),
            blocks: [{ type: 'text', text: 'advisorneedle question' }],
          },
        ],
      },
    ],
  });
  const indexer = engine.openIndexer();
  indexer.upsertLiveTab(
    'app-advisor',
    'entry-2',
    memoryChat('memory-match', 'nothing of note'),
  );
  indexer.upsertLiveTab(
    'app-advisor',
    'entry-2',
    memoryChat('memory-excerpt', 'pairedword asked'),
  );
  const delegating = {
    id: 'delegating',
    title: 'Delegating chat',
    createdAt,
    messages: [],
  };
  indexer.upsertLiveTab('app-advisor', 'entry-3', delegating);
  const parent = buildChatSearchDoc(
    'app-advisor',
    'entry-3',
    'live',
    delegating,
  );
  const stage = indexer.beginChildDocumentStage(parent.docId);
  indexer.stageChildDocument(
    stage,
    buildChatChildSearchDoc(
      parent,
      {
        kind: 'delegation',
        chatId: delegating.id,
        delegationId: 'delegation-1',
        runGeneration: 1,
      },
      'fingerprint-1',
      'Assistant: delegateword found',
    ),
  );
  indexer.commitChildDocumentStage(stage);
  return {
    engine,
    loseText: (chatId): void => {
      const db = new DatabaseSync(daemonChatSearchIndexPath(root));
      db.prepare(
        `DELETE FROM chat_fts WHERE rowid IN
         (SELECT body_fts_rowid FROM chat_docs WHERE chat_id = ?)`,
      ).run(chatId);
      db.close();
    },
    close: async (): Promise<void> => {
      await engine.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export const MEMORY_REPO_PROJECT = 'memory-repo';
export const MEMORY_ORG_COWORK = 'memory-org-cowork';
export const MEMORY_BOT_PROJECT = projectIdForBotId(
  'bot_01j9x5m2k8p3q7r4s6t9v0w1x2',
);
export const MEMORY_DELETED_BOT_PROJECT = projectIdForBotId(
  'bot_01j9x5m2k8p3q7r4s6t9v0w1x3',
);

export async function startChatMemorySearch(): Promise<{
  query(
    operation: string,
    params: unknown,
    caller: CanopyCallerDescriptor,
  ): Promise<unknown>;
  setMemoryEnabled(enabled: boolean): Promise<void>;
  setBotsEnabled(enabled: boolean): Promise<void>;
  setReview(scopeKey: string, entry: object): Promise<void>;
  setWorkspaceIndex(value: unknown): Promise<void>;
  close(): Promise<void>;
}> {
  const createdAt = '2026-12-14T10:00:00.000Z';
  const root = await realpath(await mkdtemp(join(tmpdir(), 'memory-search-')));
  const write = async (path: string[], value: unknown): Promise<void> => {
    const file = join(root, ...path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value), 'utf8');
  };
  const workspace = (id: string, type: string, owner?: object): Promise<void> =>
    write(['workspaces', id, 'workspace.json'], {
      version: 1,
      type,
      repos: [],
      ...(owner && { owner }),
    });
  const bot = (botId: string, deletedAt: string | null): object => ({
    botId,
    kind: 'custom',
    name: 'Ops Bot',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: null,
    primaryRevision: 0,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
    deletedAt,
  });
  const setMemoryEnabled = (enabled: boolean): Promise<void> =>
    write(['preferences.json'], {
      version: 2,
      preferences: { localMemoryEnabled: enabled },
    });
  const setBotsEnabled = (enabled: boolean): Promise<void> =>
    write(['labs-experiments', 'bots-effective.json'], { version: 1, enabled });
  await workspace(DEFAULT_COWORK_WORKSPACE_ID, 'cowork');
  await workspace(MEMORY_ORG_COWORK, 'cowork', {
    type: 'organization',
    organizationId: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    instanceId: '33333333-3333-4333-8333-333333333333',
    bindingGeneration: 1,
  });
  await workspace(MEMORY_REPO_PROJECT, 'single-repo');
  await setMemoryEnabled(true);
  await setBotsEnabled(true);
  await write(['bots.json'], {
    version: 1,
    bots: [
      bot('bot_01j9x5m2k8p3q7r4s6t9v0w1x2', null),
      bot('bot_01j9x5m2k8p3q7r4s6t9v0w1x3', createdAt),
    ],
  });
  const reviews: Record<string, object> = {
    'review-1': { projectId: MEMORY_REPO_PROJECT, worktreeId: 'wt-1' },
    'review-gone': {
      projectId: MEMORY_REPO_PROJECT,
      worktreeId: 'wt-1',
      detached: true,
    },
  };
  const setReview = (scopeKey: string, entry: object): Promise<void> => {
    reviews[scopeKey] = entry;
    return write(
      ['app-workspaces', CODE_REVIEW_CHAT_PROJECT_ID, 'chats', 'registry.json'],
      { version: 1, targets: reviews },
    );
  };
  await setReview('review-2', {
    projectId: MEMORY_REPO_PROJECT,
    worktreeId: 'wt-1',
    state: 'active',
  });
  const engine = createDaemonChatSearchEngine({
    dataRoot: root,
    ownership: daemonRows,
  });
  const indexer = engine.openIndexer();
  const chats: ReadonlyArray<readonly [string, string, string, string?]> = [
    [DEFAULT_COWORK_WORKSPACE_ID, 'home', 'cowork-past'],
    [DEFAULT_COWORK_WORKSPACE_ID, 'home', 'cowork-now'],
    [MEMORY_ORG_COWORK, 'home', 'org-past'],
    [MEMORY_REPO_PROJECT, 'wt-1', 'repo-past'],
    [APP_ADVISOR_PROJECT_ID, 'home', 'advisor-past'],
    [MEMORY_BOT_PROJECT, 'home', 'bot-past', 'livedraft of the Bot'],
    [MEMORY_DELETED_BOT_PROJECT, 'home', 'deleted-bot-past'],
  ];
  for (const [projectId, worktreeId, id, activeBody] of chats)
    indexer.upsertDoc({
      ...buildChatSearchDoc(projectId, worktreeId, 'live', {
        id,
        title: id,
        createdAt,
        messages: [
          {
            id: `${id}-m1`,
            role: 'user',
            timestamp: Date.parse(createdAt),
            blocks: [{ type: 'text', text: `pastneedle written in ${id}` }],
          },
        ],
      }),
      ...(activeBody !== undefined && { activeBody }),
    });
  const module = createDaemonChatSearchModule({
    dataRoot: root,
    getSearch: () => engine,
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions.queries,
    handlers: module.handlers.queries,
  });
  return {
    query: async (operation, params, caller): Promise<unknown> => {
      try {
        return await dispatcher.query(operation as never, params, {
          caller,
        });
      } catch (error) {
        throw error instanceof CanopyOperationError
          ? new CanopyClientError(error.payload)
          : error;
      }
    },
    setMemoryEnabled,
    setBotsEnabled,
    setReview,
    setWorkspaceIndex: (value) => write(['workspaces', 'index.json'], value),
    close: async (): Promise<void> => {
      await dispatcher.shutdown();
      await engine.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function registerChatSearchDaemonWriterSuite(): void {
  describe('CAN-9199 B2: core-daemon is the only chat search index writer', () => {
    let root: string;
    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'b2-r0-')));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it("opens exactly one SQLite writer, the daemon's, when main and the daemon are both triggered", async () => {
      const sent: unknown[] = [];
      const service = new ChatSearchService({
        daemonIndexForwarder: (operation, params): boolean => {
          sent.push([operation, params]);
          return true;
        },
      });
      const tabs = {
        version: 1 as const,
        activeTabId: 'chat-r0',
        tabs: [
          {
            id: 'chat-r0',
            title: 'R0',
            createdAt: '2026-12-14T10:00:00.000Z',
            messages: [],
          },
        ],
      };
      const daemon = createDaemonChatSearchEngine({
        dataRoot: root,
        ownership: daemonRows,
      });
      try {
        service.indexWorktreePlans(WORKSPACE, WORKTREE);
        service.archivedContainerUpdated(WORKSPACE, 'arch-r0');
        await service.worktreeContainerArchived(WORKSPACE, 'arch-r0');
        await service.worktreeContainerRestored(WORKSPACE, 'arch-r0', WORKTREE);
        await service.worktreeContainerPurged(WORKSPACE, 'arch-r0');
        await service.deleteWorktreeDocs(WORKSPACE, WORKTREE);
        await service.deleteWorkspaceDocs(WORKSPACE);
        daemon.openIndexer().replaceLiveTabs(WORKSPACE, WORKTREE, tabs);
        expect(existsSync(daemonChatSearchIndexPath(root))).toBe(true);

        const container = {
          workspaceId: WORKSPACE,
          containerId: 'arch-r0',
          sources: ['archived_container'],
        };
        expect(sent).toEqual([
          [
            'core.search.index.refresh',
            { workspaceId: WORKSPACE, worktreeId: WORKTREE, sources: ['plan'] },
          ],
          ['core.search.index.refresh', container],
          [
            'core.search.index.delete',
            { workspaceId: WORKSPACE, worktreeId: 'arch-r0' },
          ],
          ['core.search.index.refresh', container],
          [
            'core.search.index.delete',
            { workspaceId: WORKSPACE, containerId: 'arch-r0' },
          ],
          [
            'core.search.index.refresh',
            {
              workspaceId: WORKSPACE,
              worktreeId: WORKTREE,
              sources: ['live', 'archive', 'plan'],
            },
          ],
          [
            'core.search.index.delete',
            { workspaceId: WORKSPACE, containerId: 'arch-r0' },
          ],
          [
            'core.search.index.delete',
            { workspaceId: WORKSPACE, worktreeId: WORKTREE },
          ],
          ['core.search.index.delete', { workspaceId: WORKSPACE }],
        ]);
      } finally {
        await daemon.close();
      }
    });

    it('searches past chats with no preferences saved yet, and not when the saved ones are damaged (CAN-9908)', async () => {
      const workspace = join(root, 'workspaces', WORKSPACE);
      await mkdir(workspace, { recursive: true });
      await writeFile(
        join(workspace, 'workspace.json'),
        JSON.stringify({ version: 1, type: 'single-repo', repos: [] }),
        'utf8',
      );
      const engine = createDaemonChatSearchEngine({
        dataRoot: root,
        ownership: daemonRows,
      });
      const module = createDaemonChatSearchModule({
        dataRoot: root,
        getSearch: () => engine,
      });
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: module.definitions.queries,
        handlers: module.handlers.queries,
      });
      const search = (): Promise<unknown> =>
        dispatcher.query(
          'core.memory.chats.search',
          {
            scope: {
              workspaceId: WORKSPACE,
              worktreeId: WORKTREE,
              chatId: 'chat-now',
            },
            query: 'pastneedle',
            limit: 5,
          },
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:memory-chats',
              authorityId: 'daemon',
              interfaceKind: 'desktop',
              grants: ['core.memory.read'],
            },
          },
        );
      const primary = join(root, 'preferences.json');
      const lastGood = join(root, 'preferences.last-good.json');
      const saved = (localMemoryEnabled: boolean): string =>
        JSON.stringify({ version: 1, preferences: { localMemoryEnabled } });
      const newer = JSON.stringify({ version: 99, preferences: {} });
      const found = { hits: [{ title: 'Past chat' }] };
      const off = { payload: { code: 'core.memory.disabled' } };
      try {
        engine.openIndexer().replaceLiveTabs(WORKSPACE, WORKTREE, {
          version: 1,
          activeTabId: 'chat-past',
          tabs: [
            {
              id: 'chat-past',
              title: 'Past chat',
              createdAt: '2026-12-14T10:00:00.000Z',
              messages: [
                {
                  id: 'past-m1',
                  role: 'user',
                  timestamp: Date.parse('2026-12-14T10:00:00.000Z'),
                  blocks: [{ type: 'text', text: 'pastneedle question' }],
                },
              ],
            },
          ],
        });
        await expect(search()).resolves.toMatchObject(found);

        await writeFile(primary, '{"version":1,"pref', 'utf8');
        await expect(search()).rejects.toMatchObject(off);
        await writeFile(lastGood, newer, 'utf8');
        await expect(search()).rejects.toMatchObject(off);
        await rm(primary);
        await expect(search()).rejects.toMatchObject(off);
        await mkdir(primary);
        await rm(lastGood);
        await expect(search()).rejects.toMatchObject(off);

        await writeFile(lastGood, saved(true), 'utf8');
        await expect(search()).resolves.toMatchObject(found);
        await writeFile(lastGood, saved(false), 'utf8');
        await expect(search()).rejects.toMatchObject(off);
      } finally {
        await dispatcher.shutdown();
        await engine.close();
      }
    });

    it('takes local memory as off for chat learning too when the saved preferences are damaged (CAN-9908)', async () => {
      const { createDaemonMemoryChatsLearnModule } =
        await import('../../../../core-daemon/src/memory-chats-learn');
      const learn = createDaemonMemoryChatsLearnModule({
        dataRoot: root,
        workspaceKnown: () => Promise.resolve(false),
      }).handlers.instructions['core.memory.chats.learn'];
      if (!learn) throw new Error('No chat learning.');
      const ask = async (): Promise<unknown> =>
        await learn(
          {
            memory: 'workspace',
            workspaceId: WORKSPACE,
            _meta: { idempotencyKey: 'learn-1' },
          },
          {
            requestId: 'learn-1',
            caller: {
              principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
              clientInstanceId: 'electron-main:memory-learn',
              authorityId: 'daemon',
              interfaceKind: 'desktop',
              grants: [],
            },
            metadata: { idempotencyKey: 'learn-1' },
            signal: new AbortController().signal,
          },
        );
      const on = { payload: { code: 'core.memory.workspace.notFound' } };
      const off = { payload: { code: 'core.memory.disabled' } };
      const primary = join(root, 'preferences.json');
      const lastGood = join(root, 'preferences.last-good.json');
      const expectSaved = (enabled: boolean): Promise<unknown> =>
        expect(readChatLearningPreferences(root)).resolves.toEqual({
          localMemoryEnabled: enabled,
          localMemoryLearnFromChats: false,
        });
      await expect(ask()).rejects.toMatchObject(on);
      await expectSaved(true);

      await writeFile(primary, '{"version":1,"pref', 'utf8');
      await writeFile(lastGood, 'damaged', 'utf8');
      await expect(ask()).rejects.toMatchObject(off);
      await expectSaved(false);

      await writeFile(
        lastGood,
        JSON.stringify({
          version: 1,
          preferences: { localMemoryEnabled: true },
        }),
        'utf8',
      );
      await expect(ask()).rejects.toMatchObject(on);
      await expectSaved(true);
    }, 60_000);

    it.each([
      { copy: 'as new as the latest save', recorded: 4, enabled: true },
      { copy: 'older than the latest save', recorded: 5, enabled: false },
      { copy: 'without a save record', recorded: null, enabled: false },
      { copy: 'with a damaged save record', recorded: 'x', enabled: false },
    ])(
      'with damaged preferences and a last good copy $copy, local memory and chat learning are on: $enabled (CAN-9908)',
      async ({ recorded, enabled }) => {
        await writeFile(
          join(root, 'preferences.json'),
          '{"version":1,"pref',
          'utf8',
        );
        await writeFile(
          join(root, 'preferences.last-good.json'),
          JSON.stringify({
            version: 1,
            generation: 4,
            preferences: {
              localMemoryEnabled: true,
              localMemoryLearnFromChats: true,
            },
          }),
          'utf8',
        );
        if (recorded !== null)
          await writeFile(
            join(root, 'preferences.generation.json'),
            JSON.stringify({ version: 1, generation: recorded }),
            'utf8',
          );
        await expect(readChatLearningPreferences(root)).resolves.toEqual({
          localMemoryEnabled: enabled,
          localMemoryLearnFromChats: enabled,
        });
      },
    );

    it('consolidates memory again once the damaged preferences are readable (CAN-9908)', async () => {
      const primary = join(root, 'preferences.json');
      await writeFile(primary, '{"version":1,"pref', 'utf8');
      const refused = Promise.withResolvers<void>();
      const ran = Promise.withResolvers<void>();
      const run = jest.fn(() => {
        ran.resolve();
        return Promise.resolve({
          result: 'success' as const,
          unresolvedLinks: 0,
        });
      });
      const scheduler = createConsolidationScheduler({
        timing: { debounceMs: 5, sweepMs: 20 },
        hostState: () =>
          Promise.resolve({
            reachable: true,
            idle: true,
            learnFromChats: false,
          }),
        memoryEnabled: async () => {
          const { localMemoryEnabled } =
            await readChatLearningPreferences(root);
          if (!localMemoryEnabled) refused.resolve();
          return localMemoryEnabled;
        },
        scopes: () => Promise.resolve([{ scope: 'user' }]),
        scopeDir: () => join(root, 'memory'),
        isReplica: () => false,
        readState: () => Promise.resolve(null),
        collectInput: () =>
          Promise.resolve({
            inputHash: 'notes',
            clean: false,
            omittedImportFiles: 0,
          }),
        run,
        warn: (message) => {
          ran.reject(new Error(message));
        },
      });
      try {
        scheduler.start();
        scheduler.request({ scope: 'user' });
        await refused.promise;
        expect(run).not.toHaveBeenCalled();

        await writeFile(
          primary,
          JSON.stringify({
            version: 1,
            preferences: { localMemoryEnabled: true },
          }),
          'utf8',
        );
        await ran.promise;
        expect(run).toHaveBeenCalledTimes(1);
      } finally {
        scheduler.stop();
      }
    });
  });
}
