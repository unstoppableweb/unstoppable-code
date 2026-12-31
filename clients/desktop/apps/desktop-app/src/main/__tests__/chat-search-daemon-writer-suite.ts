import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  createDaemonChatSearchEngine,
  daemonChatSearchIndexPath,
} from '../../../../core-daemon/src/chat-host-search';
import { ChatSearchService } from '../chat-search/service';

const WORKSPACE = 'ws-b2-r0';
const WORKTREE = '33333333-3333-4333-8333-333333333333';

const daemonRows: readonly StorageOwnershipRow[] = [
  ...STORAGE_OWNERSHIP.filter(
    (row) => !AGENT_HOST_NAMESPACES.includes(row.id as never),
  ),
  ...AGENT_HOST_NAMESPACES.map(
    (id): StorageOwnershipRow => ({
      id,
      transitionOwner: 'daemon',
      currentWriters: ['daemon'],
      schemaVersion: 1,
      backupPolicy: 'required_before_flip',
    }),
  ),
];

/**
 * CAN-9199 B2 (Q1 = B) R0 two-writer golden: with every index trigger fired
 * on both sides, Electron main opens no chat search index, starts no index
 * worker and purges nothing, while core-daemon opens the one writer. Main's
 * reads refuse typed instead of falling back to a local copy.
 */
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
      const mainDbPath = join(root, 'main', 'chat-search.sqlite');
      const legacyDbPath = join(root, 'main', 'chat-search-legacy.sqlite');
      await mkdir(join(root, 'main'), { recursive: true });
      await writeFile(legacyDbPath, 'legacy', 'utf8');
      const threadedIndexerFactory = jest.fn(() => {
        throw new Error('main must not start its index worker');
      });
      const service = new ChatSearchService({
        dbPath: mainDbPath,
        legacyDbPath,
        threadedIndexerFactory,
        debounceMs: 0,
        broadcastUpdated: jest.fn(),
        daemonOwnsIndex: (): boolean => true,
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
        // Main's triggers, as the 19 unedited trigger files fire them.
        service.ensureInitialScan();
        await service.scanAllSources();
        await service.purgeStaleStorage();
        service.indexLiveTabs(WORKSPACE, WORKTREE, tabs);
        await service.projectLiveTabs(WORKSPACE, WORKTREE, tabs, undefined);
        service.indexWorktreeArchives(WORKSPACE, WORKTREE);
        service.indexWorktreePlans(WORKSPACE, WORKTREE, []);
        service.archivedContainerUpdated(WORKSPACE, 'arch-r0');
        await service.worktreeContainerArchived(WORKSPACE, 'arch-r0');
        await service.worktreeContainerRestored(WORKSPACE, 'arch-r0', WORKTREE);
        await service.worktreeContainerPurged(WORKSPACE, 'arch-r0');
        await service.deleteWorktreeDocs(WORKSPACE, WORKTREE);
        await service.deleteWorkspaceDocs(WORKSPACE);
        // The daemon's side of the same commit.
        daemon.openIndexer().replaceLiveTabs(WORKSPACE, WORKTREE, tabs);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(threadedIndexerFactory).not.toHaveBeenCalled();
        expect(existsSync(mainDbPath)).toBe(false);
        expect(existsSync(legacyDbPath)).toBe(true);
        expect(existsSync(daemonChatSearchIndexPath(root))).toBe(true);
        // No main fallback: its reads refuse typed.
        expect(() => service.getCatalog()).toThrow(StorageWriteRefusedError);
        await expect(
          service.queryResponsive({ query: 'r0' }),
        ).rejects.toBeInstanceOf(StorageWriteRefusedError);
        // The paired Bot-memory filter fails closed: Bot hits are dropped.
        const botHit = { projectId: 'app-advisor', docId: 'd', chatId: 'c' };
        const filtered = service.withoutBotMemoryMatches(
          { results: [botHit] },
          'r0',
        );
        expect(JSON.stringify(filtered)).not.toContain('"docId":"d"');
        expect(threadedIndexerFactory).not.toHaveBeenCalled();
      } finally {
        await service.close();
        await daemon.close();
      }
    });
  });
}
