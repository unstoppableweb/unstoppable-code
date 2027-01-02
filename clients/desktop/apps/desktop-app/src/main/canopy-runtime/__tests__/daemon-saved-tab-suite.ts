import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CORE_QUERY_DEFINITIONS,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { cutPairedChatState } from '../../remote-control/host/paired-chat-fields';
import * as filesService from '../../services/files-service';
import { withWindowFilePaths } from '../daemon-chat-file-tabs';
import { daemonChatSnapshot } from '../daemon-chat-view';
import {
  dataRootWith,
  projectFiles,
  startDaemonChatHost,
  type DaemonChatHost,
} from './daemon-chat-host-fixture';

type Snapshot = CanopyQueryResult<'core.chat.snapshot.get'>;
type Mutations = Parameters<ChatStateV2Repository['transact']>[1];

const SCOPE = {
  projectId: 'ws-saved-tab',
  worktreeId: '00000000-0000-4000-8000-000000009905',
};
const CREATED_AT = '2026-12-11T00:00:00.000Z';
const OWN_WINDOW = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.read' as const],
};
const PAIRED_WINDOW = {
  ...OWN_WINDOW,
  principalId: 'remote-device:phone-3',
  clientInstanceId: 'remote-bridge:3',
};
const FACT = {
  factId: 'fact-1',
  factText: 'secret fact',
  validAt: null,
  sourceTurnIds: ['turn-1'],
};
const SAVED = {
  pinned: true,
  interruptedTurns: { 'user-0': { resumedBy: 'user-1' } },
  turnEnds: { 'user-1': { outcome: 'completed', endedAt: 5 } },
  lastAcceptedUserMessageId: 'user-1',
  forkedFrom: { ...SCOPE, chatId: 'chat-source', atMessageId: 'user-0' },
  adhocMigrationSource: { ...SCOPE, tabId: 'chat-before-combine' },
  modelExplicitlyChosen: true,
  automaticTitleState: 'closed',
};
const tab = (id: string, fields: object = {}): object => ({
  id,
  title: id,
  createdAt: CREATED_AT,
  messages: [],
  ...fields,
});
export function registerDaemonSavedTabSuite(): void {
  describe('chat tabs core-daemon saved, after a restart', () => {
    let dataRoot: string;
    let checkout: string;
    let daemon: DaemonChatHost;

    const start = async (): Promise<void> => {
      daemon = await startDaemonChatHost(dataRoot, async () => {
        const { daemonChatFileRoots } =
          await import('../../../../../core-daemon/src/chat-host-file-roots');
        const { createFilesystemScopeResolver } =
          await import('@canopy/core-runtime/node');
        return {
          fileRoots: daemonChatFileRoots(
            await createFilesystemScopeResolver({
              canonicalDataRoot: dataRoot,
              authorityId: 'daemon',
              targetId: 'in_process_worker',
              coworkManagedDirName: '.canopy',
              paths: nodePath,
              rootIdentity: () => Promise.resolve('root'),
            }),
            { canonicalDataRoot: dataRoot },
          ),
        };
      });
    };
    const restart = async (): Promise<void> => {
      await daemon.stop();
      await start();
    };
    const save = async (...tabs: object[]): Promise<void> => {
      await daemon.repository.transact(
        SCOPE,
        tabs.map((saved) => ({
          type: 'tab.created',
          tab: saved,
        })) as unknown as Mutations,
        { source: 'automation', mutationId: `save-${String(Math.random())}` },
      );
    };
    const read = async (host = true): Promise<Snapshot> =>
      CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(
        await daemon.call(
          'core.chat.snapshot.get',
          {
            scope: {
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
            },
          },
          host ? {} : { grants: ['core.chat.read'] },
        ),
      );
    const tabOf = (state: ChatStateSnapshot, id: string): PersistedChatTab => {
      const found = state.tabsFile.tabs.find((each) => each.id === id);
      if (!found) throw new Error(`Expected ${id}`);
      return found;
    };

    beforeEach(async () => {
      dataRoot = await dataRootWith(
        projectFiles(SCOPE.projectId, SCOPE.worktreeId),
      );
      const project = join(dataRoot, 'workspaces', SCOPE.projectId);
      checkout = join(project, 'worktrees', 'wt-main');
      await mkdir(join(checkout, 'docs'), { recursive: true });
      await writeFile(join(checkout, 'docs', 'plan.md'), '# Plan');
      jest.spyOn(filesService, 'listFileTreeRoots').mockResolvedValue({
        roots: [
          {
            repoId: SCOPE.projectId,
            repoName: SCOPE.projectId,
            absolutePath: checkout,
            rootKind: 'git-repo',
          },
        ],
      });
      await start();
    }, 60_000);

    afterEach(async () => {
      jest.restoreAllMocks();
      await daemon.stop();
      await rm(dataRoot, { recursive: true, force: true });
    });

    it('come back with what was saved, and lose only the damaged entries', async () => {
      await save(
        tab('whole', SAVED),
        tab('damaged', {
          ...SAVED,
          pinned: 'yes',
          interruptedTurns: { wrong: { resumedBy: 5 }, good: {} },
          turnEnds: {
            wrong: { outcome: 'odd', endedAt: 1 },
            good: { outcome: 'failed', endedAt: 2 },
          },
          forkedFrom: { ...SAVED.forkedFrom, chatId: 5 },
          adhocMigrationSource: { ...SAVED.adhocMigrationSource, tabId: 5 },
        }),
      );
      await restart();
      const state = daemonChatSnapshot(await read());
      expect(tabOf(state, 'whole')).toMatchObject(SAVED);
      const damaged = tabOf(state, 'damaged');
      expect(damaged).toMatchObject({
        title: 'damaged',
        interruptedTurns: { good: {} },
        turnEnds: { good: { outcome: 'failed', endedAt: 2 } },
        lastAcceptedUserMessageId: 'user-1',
      });
      expect(damaged.interruptedTurns).not.toHaveProperty('wrong');
      expect(damaged.forkedFrom).toBeUndefined();
      expect(damaged.adhocMigrationSource).toBeUndefined();
    }, 60_000);

    it('give memory and terminal identifiers to the desktop alone, never to another client or a paired computer', async () => {
      await save(
        tab('chat', {
          ...SAVED,
          providerType: 'claude',
          interfaceMode: 'claude-code',
          memoryByMessageId: {
            'user-1': { organizationExternalId: 'org-1', facts: [FACT] },
          },
          claudeTerminal: {
            turnState: 'idle',
            terminalId: 'terminal-secret',
            sdkSessionId: 'session-secret',
            sessionKey: 'route-secret',
            lastError: '/Users/someone/secret-folder',
          },
          remoteTurnLatch: 'latch-secret',
        }),
      );
      const desktop = await read();
      const view = daemonChatSnapshot(desktop);
      expect(tabOf(view, 'chat').claudeTerminal).toEqual({
        turnState: 'idle',
        terminalId: 'terminal-secret',
        sdkSessionId: 'session-secret',
      });
      expect(JSON.stringify(desktop)).toContain('secret fact');
      expect(JSON.stringify(desktop)).not.toMatch(
        /route-secret|secret-folder|latch-secret/,
      );
      const other = await read(false);
      expect(tabOf(daemonChatSnapshot(other), 'chat').pinned).toBe(true);
      expect(JSON.stringify(other)).not.toContain('secret');
      const paired = cutPairedChatState(view);
      expect(JSON.stringify(paired)).toContain('"pinned":true');
      expect(JSON.stringify(paired)).not.toMatch(/secret|chat-before-combine/);
    }, 60_000);

    it('open on their file, unless it lies outside the task, and name no path to anyone else', async () => {
      const outside = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-outside-')),
      );
      try {
        await writeFile(join(outside, 'private.txt'), 'private');
        await symlink(outside, join(checkout, 'linked'), 'dir');
        const plan = join(checkout, 'docs', 'plan.md');
        const gone = join(checkout, 'docs', 'gone.md');
        const file = (id: string, filePath: unknown): object =>
          tab(id, { kind: 'file', filePath, fileViewMode: 'preview' });
        await save(
          file('plan', plan),
          file('gone', gone),
          file('outside', join(outside, 'private.txt')),
          file('linked', join(checkout, 'linked', 'private.txt')),
          file('damaged', 42),
        );
        await restart();
        const snapshot = await read();
        const shownTo = async (
          caller: typeof OWN_WINDOW,
        ): Promise<(string | undefined)[]> => {
          const state = await withWindowFilePaths(
            daemonChatSnapshot(snapshot, { forWindow: true }),
            snapshot,
            caller,
          );
          return state.tabsFile.tabs.map(({ filePath }) => filePath);
        };
        await expect(shownTo(OWN_WINDOW)).resolves.toEqual([
          plan,
          gone,
          undefined,
          undefined,
          undefined,
        ]);
        const paired = await shownTo(PAIRED_WINDOW);
        expect(paired.filter(Boolean)).toEqual([]);
        expect(JSON.stringify(snapshot)).not.toContain(dataRoot);
        expect(JSON.stringify(snapshot)).not.toContain('private.txt');
        expect(JSON.stringify(await read(false))).not.toContain('plan.md');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    }, 60_000);
  });
}
