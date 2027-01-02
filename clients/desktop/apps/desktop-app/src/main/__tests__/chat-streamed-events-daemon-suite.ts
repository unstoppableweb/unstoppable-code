import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatCoreMutation,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type * as RepositoryModule from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type * as WorkCountersModule from '@canopy/desktop-shared/node/work-counters';
import type * as DaemonPortsModule from '../../../../core-daemon/src/chat-host-ports';
import type * as DaemonSearchModule from '../../../../core-daemon/src/chat-host-search';
import { registerChatPageFilesDaemonSuite } from './chat-page-files-daemon-suite';
import { registerChatSearchKeptTextSuite } from './chat-search-kept-text-suite';

interface DaemonModules {
  readonly counters: typeof WorkCountersModule;
  readonly ports: typeof DaemonPortsModule;
  readonly repositories: typeof RepositoryModule;
  readonly search: typeof DaemonSearchModule;
  readonly storage: typeof StorageModule;
}

type Repository = RepositoryModule.ChatStateV2Repository;
type Commit = Parameters<
  DaemonSearchModule.DaemonChatSearchEngine['indexCommit']
>[0];

const SCOPE = { projectId: 'app-advisor', worktreeId: 'entry-1' };
const CHAT = 'chat-1';
const OTHER_SCOPE = { projectId: 'app-advisor', worktreeId: 'entry-2' };
const IDLE = { queuedMessageIds: [] };
const row = (
  id: string,
  role: PersistedChatMessage['role'],
  text: string,
): PersistedChatMessage => ({
  id,
  role,
  timestamp: 1_700_000_000_000,
  blocks: [{ type: 'text', text }],
});

const says = (
  id: string,
  role: PersistedChatMessage['role'],
  text: string,
): ChatCoreMutation => ({
  type: 'message.upserted',
  chatId: CHAT,
  message: row(id, role, text),
});

const runs = (
  status: 'streaming' | 'completed',
  lastActivityAt: number,
): ChatCoreMutation => ({
  type: 'runtime.patched',
  chatId: CHAT,
  runtime: { ...IDLE, status, lastActivityAt },
});

async function loadDaemon(): Promise<DaemonModules> {
  let modules: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    modules = {
      storage: await import('@canopy/core-runtime/storage'),
      counters: await import('@canopy/desktop-shared/node/work-counters'),
      repositories:
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository'),
      ports: await import('../../../../core-daemon/src/chat-host-ports'),
      search: await import('../../../../core-daemon/src/chat-host-search'),
    };
  });
  if (!modules) throw new Error('core-daemon was not loaded');
  return modules;
}

export function registerChatStreamedEventsDaemonSuite(): void {
  describe('CAN-9913: streamed events in core-daemon', () => {
    jest.setTimeout(60_000);
    let daemon: DaemonModules;
    let root: string;
    let releasePorts: () => void;
    let repository: Repository;
    let step: number;

    const openRepository = (onCommit?: (commit: Commit) => void): Repository =>
      new daemon.repositories.ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows: daemon.storage.STORAGE_OWNERSHIP,
        enableFormat4: true,
        ...(onCommit && { onCommit }),
      });

    const commit = (
      mutations: ChatCoreMutation[],
      scope = SCOPE,
    ): ReturnType<Repository['transactWith']> =>
      repository.transactWith(scope, () => mutations, {
        source: 'provider',
        chatIds: [CHAT],
      });

    const stream = (
      id: string,
      text: string,
      scope = SCOPE,
    ): ReturnType<Repository['transactWith']> =>
      commit(
        [says(id, 'assistant', text), runs('streaming', (step += 1))],
        scope,
      );

    const startChat = (scope = SCOPE): ReturnType<Repository['transactWith']> =>
      commit(
        [
          {
            type: 'tab.created',
            tab: {
              id: CHAT,
              title: 'Chat',
              createdAt: '2026-12-25T00:00:00.000Z',
              messages: [],
            },
          },
          says('prompt-1', 'user', 'openingquestion'),
          runs('streaming', 0),
        ],
        scope,
      );

    beforeAll(async () => {
      daemon = await loadDaemon();
    });

    beforeEach(async () => {
      step = 0;
      root = await realpath(await mkdtemp(join(tmpdir(), 'streamed-events-')));
      releasePorts = daemon.ports.installDaemonChatHostPorts({
        dataRoot: root,
        toolsNamespace: 'canopy',
      });
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await repository.drainAll();
      releasePorts();
      await rm(root, { recursive: true, force: true });
    });

    describe('search', () => {
      let engine: DaemonSearchModule.DaemonChatSearchEngine;
      let indexing: Promise<void>[];
      let losesCommits: boolean;
      let failures: unknown[];
      let stateReads: jest.SpiedFunction<Repository['getState']>;
      let readTurn: Repository['activeTurnDelta'];
      let turnReads: jest.SpiedFunction<Repository['activeTurnDelta']>;

      const indexed = async (): Promise<void> => {
        await Promise.all(indexing);
      };

      const wholeChatReads = (): number =>
        stateReads.mock.calls.filter(
          ([, selection]) => selection?.fullTranscript === true,
        ).length;

      const titlesFor = async (
        query: string,
        scope = SCOPE,
      ): Promise<string[]> => {
        const { hits } = await engine.query(
          {
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
            query,
            sources: ['live_chat'],
            cursor: null,
            limit: 5,
          },
          'local',
        );
        return hits.map(({ document }) => document.title);
      };

      const finds = async (query: string, scope = SCOPE): Promise<boolean> =>
        (await titlesFor(query, scope)).length > 0;

      const indexedRevision = (): number | null =>
        engine.openIndexer().getScopeMark(SCOPE.projectId, SCOPE.worktreeId);

      const holdNextUpdate = (
        point: 'before' | 'after',
      ): {
        readonly started: Promise<void>;
        readonly release: () => void;
      } => {
        let release = (): void => undefined;
        let start = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const started = new Promise<void>((resolve) => {
          start = resolve;
        });
        turnReads.mockImplementationOnce(async (...args) => {
          const early = point === 'after' && (await readTurn(...args));
          start();
          await held;
          return early || readTurn(...args);
        });
        return { started, release: () => release() };
      };

      beforeEach(async () => {
        indexing = [];
        losesCommits = false;
        failures = [];
        repository = openRepository((change) => {
          if (losesCommits) return;
          indexing.push(engine.indexCommit(change));
        });
        engine = daemon.search.createDaemonChatSearchEngine({
          dataRoot: root,
          ownership: daemon.storage.STORAGE_OWNERSHIP,
          getRepository: () => repository,
          onError: (error) => failures.push(error),
        });
        await startChat();
        await indexed();
        expect(await finds('openingquestion')).toBe(true);
        await stream('answer-1', 'start');
        await indexed();
        stateReads = jest.spyOn(repository, 'getState');
        readTurn = repository.activeTurnDelta.bind(repository);
        turnReads = jest.spyOn(repository, 'activeTurnDelta');
      });

      afterEach(async () => {
        await engine.close();
      });

      it('indexes the events that wait with one update', async () => {
        const update = holdNextUpdate('after');
        await stream('answer-1', 'word0');
        await update.started;
        for (let count = 1; count <= 10; count += 1)
          await stream('answer-1', `word${count}`);
        update.release();
        await indexed();

        expect(turnReads).toHaveBeenCalledTimes(2);
        expect(wholeChatReads()).toBe(0);
        expect(await finds('word10')).toBe(true);
        expect(await finds('word9')).toBe(false);
      });

      it.each(['before', 'after'] as const)(
        'finds both turns when one ends and the next starts while an update waits %s its read',
        async (point) => {
          const update = holdNextUpdate(point);
          await stream('answer-1', 'earlyanswer');
          await update.started;
          await stream('answer-1', 'earlyanswer lastanswer');
          await commit([runs('completed', (step += 1))]);
          await commit([
            says('prompt-2', 'user', 'followupquestion'),
            runs('streaming', (step += 1)),
          ]);
          await stream('answer-2', 'nextanswer');
          update.release();
          await indexed();

          for (const text of [
            'openingquestion',
            'lastanswer',
            'followupquestion',
            'nextanswer',
          ])
            expect([text, await finds(text)]).toEqual([text, true]);

          await stream('answer-2', 'nextanswer finalanswer');
          await indexed();
          for (const text of ['lastanswer', 'finalanswer'])
            expect([text, await finds(text)]).toEqual([text, true]);
        },
      );

      it('keeps the waiting events of two worktrees apart', async () => {
        await startChat(OTHER_SCOPE);
        const level = (await repository.getRevision(SCOPE)) + 2;
        while ((await repository.getRevision(OTHER_SCOPE)) < level)
          await stream('answer-1', 'start', OTHER_SCOPE);
        await indexed();
        turnReads.mockClear();
        const update = holdNextUpdate('after');
        await stream('answer-1', 'word0');
        await update.started;

        await stream('answer-1', 'hereone');
        expect(await repository.getRevision(SCOPE)).toBe(level);
        await stream('answer-1', 'theretwo', OTHER_SCOPE);
        await stream('answer-1', 'herethree');
        update.release();
        await indexed();

        expect(turnReads.mock.calls.map(([scope]) => scope.worktreeId)).toEqual(
          [SCOPE, SCOPE, OTHER_SCOPE, SCOPE].map((scope) => scope.worktreeId),
        );
        expect(await finds('herethree')).toBe(true);
        expect(await finds('theretwo')).toBe(false);
        expect(await finds('theretwo', OTHER_SCOPE)).toBe(true);
        expect(await finds('herethree', OTHER_SCOPE)).toBe(false);
      });

      it('marks the index out of date when a waiting event is missing', async () => {
        expect(indexedRevision()).toBe(await repository.getRevision(SCOPE));
        const update = holdNextUpdate('after');
        await stream('answer-1', 'word0');
        await update.started;
        await stream('answer-1', 'word1');
        losesCommits = true;
        await stream('answer-1', 'word2');
        losesCommits = false;
        await stream('answer-1', 'word3');
        update.release();
        await indexed();

        expect(turnReads).toHaveBeenCalledTimes(3);
        expect(indexedRevision()).toBeNull();
        expect(await finds('word3')).toBe(true);
      });
      it('reads the whole chat when its title changes', async () => {
        await commit([
          {
            type: 'tab.metadata_patched',
            tabId: CHAT,
            patch: { customTitle: 'Renamedchat' },
          },
          says('answer-1', 'assistant', 'firstword'),
        ]);
        await indexed();

        expect(wholeChatReads()).toBe(1);
        expect(await titlesFor('firstword')).toEqual(['Renamedchat']);
      });
    });

    describe('chat revisions', () => {
      const saveAt = (
        expectedRevision: number,
        mutationId: string,
        text: string,
      ): ReturnType<Repository['transactWith']> =>
        repository.transactWith(
          SCOPE,
          () => [says('answer-1', 'assistant', text)],
          {
            source: 'provider',
            chatIds: [CHAT],
            expectedRevision,
            mutationId,
          },
        );

      beforeEach(async () => {
        repository = openRepository();
        await startChat();
      });

      it('refuses a change that was made against an older revision', async () => {
        const seen = await repository.getRevision(SCOPE);
        await stream('answer-1', 'saved');
        const current = await repository.getRevision(SCOPE);

        await expect(saveAt(seen, 'late', 'lost')).rejects.toMatchObject({
          name: 'ChatStateRevisionConflictError',
          expectedRevision: seen,
          actualRevision: current,
        });
        expect(current).toBe(seen + 1);
        expect(await repository.getRevision(SCOPE)).toBe(current);
      });

      it('accepts a stored change again as a repeat', async () => {
        const seen = await repository.getRevision(SCOPE);
        expect((await saveAt(seen, 'once', 'saved')).applied).toBe(true);
        await stream('answer-1', 'saved more');
        const current = await repository.getRevision(SCOPE);

        const repeat = await saveAt(seen, 'once', 'saved');

        expect(repeat.applied).toBe(false);
        expect(repeat.revision).toBe(current);
        expect(await repository.getRevision(SCOPE)).toBe(current);
      });
    });

    describe('a chat with many past turns', () => {
      const PAST = Array.from({ length: 2_000 }, (_, turn) => ({
        turnId: `past-turn-${turn}`,
        inputId: `past-input-${turn}`,
      }));
      const [FIRST] = PAST;
      if (!FIRST) throw new Error('The chat needs past turns');

      const storedChat = async (): Promise<PersistedChatTab> => {
        const { tabsFile } = await repository.getState(SCOPE, {
          chatIds: [CHAT],
        });
        const [tab] = tabsFile.tabs;
        if (!tab) throw new Error('The chat was not stored');
        return tab;
      };

      const editPastTurns = (tab: PersistedChatTab | undefined): void => {
        const inputs = tab?.rootTurnInputIds;
        const ended = tab?.reducedRootTerminalTurnIds;
        const first = inputs?.[FIRST.turnId];
        if (!inputs || !ended || !first)
          throw new Error('The chat has no past turns to edit');
        Reflect.set(first, 0, 'edited');
        Reflect.set(inputs, 'added', ['edited']);
        Reflect.deleteProperty(inputs, 'past-turn-1');
        Reflect.set(ended, 0, 'edited');
      };

      beforeEach(async () => {
        repository = openRepository();
        await startChat();
        await commit([
          {
            type: 'tab.metadata_patched',
            tabId: CHAT,
            patch: {
              rootTurnInputIds: Object.fromEntries(
                PAST.map(({ turnId, inputId }) => [turnId, [inputId]]),
              ),
              reducedRootTerminalTurnIds: PAST.map(({ turnId }) => turnId),
            },
          },
        ]);
        await stream('answer-1', 'first');
      });

      it('keeps the stored chat when a reader edits what it was given', async () => {
        const before = structuredClone(await storedChat());
        const mutationIds = [...(await repository.recordedMutationIds(SCOPE))];

        editPastTurns(await storedChat());
        const saved = await repository.transactWith(
          SCOPE,
          (state) => {
            editPastTurns(state.tabsFile.tabs[0]);
            return [runs('streaming', (step += 1))];
          },
          { source: 'provider', chatIds: [CHAT], mutationId: 'after-edit' },
        );
        editPastTurns(saved.state.tabsFile.tabs[0]);
        Reflect.set(await repository.recordedMutationIds(SCOPE), 0, 'edited');

        const after = await storedChat();
        expect(after.rootTurnInputIds).toEqual(before.rootTurnInputIds);
        expect(after.reducedRootTerminalTurnIds).toEqual(
          before.reducedRootTerminalTurnIds,
        );
        expect(await repository.recordedMutationIds(SCOPE)).toEqual([
          ...mutationIds,
          'after-edit',
        ]);
      });
    });
  });

  registerChatPageFilesDaemonSuite();
  registerChatSearchKeptTextSuite();
}
