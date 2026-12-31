import { mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { loadCoworkMigrationMapCache } from '../../lib/cowork-migration-map';
import { getWorktreeDataDir } from '../../lib/paths';
import { resolveWorktreeTargetIds } from '../../lib/resolve-worktree';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import { installDaemonWorktreeRowSource } from '../../../../../core-daemon/src/worktree-row-source';
import {
  dataRootWith,
  PROJECT,
  projectFiles,
  WORKTREE,
} from './daemon-chat-host-fixture';

const COWORK = 'cowork-ws';
const OLD_CHAT_PROJECT = 'old-chat-project';

function appFolder(projectId: string, worktreeId: string): string {
  const target = (projectId === STANDALONE_CHAT_PROJECT_ID
    ? resolveWorktreeTargetIds(projectId, worktreeId)
    : null) ?? { projectId, worktreeId };
  return getWorktreeDataDir(target.projectId, target.worktreeId);
}

export function registerDaemonCursorFolderSuite(): void {
  describe('CAN-9912 the folder of a Cursor chat’s saved conversation', () => {
    const previous = process.env.CANOPY_DATA_DIR;
    const undo: (() => void)[] = [];
    let root = '';
    let daemonFolder: (
      projectId: string,
      worktreeId: string,
    ) => Promise<string>;

    beforeEach(async () => {
      root = await dataRootWith({
        ...projectFiles(PROJECT, WORKTREE),
        [`workspaces/${COWORK}/workspace.json`]: {
          version: 1,
          id: COWORK,
          type: 'cowork',
        },
        'cowork-migration.json': {
          version: 1,
          idMap: { [OLD_CHAT_PROJECT]: COWORK },
        },
      });
      process.env.CANOPY_DATA_DIR = root;
      registerWorkspaceTypes(
        new Map([
          [PROJECT, 'single-repo'],
          [COWORK, 'cowork'],
        ]),
      );
      await loadCoworkMigrationMapCache();
      undo.push(installDaemonWorktreeRowSource(root));
      await jest.isolateModulesAsync(async () => {
        const rows =
          await import('../../../../../core-daemon/src/worktree-row-source');
        const ports =
          await import('../../../../../core-daemon/src/chat-host-ports');
        undo.push(
          rows.installDaemonWorktreeRowSource(root),
          ports.installDaemonChatHostPorts({ dataRoot: root }),
        );
        daemonFolder = (workspaceId, worktreeId): Promise<string> =>
          ports.daemonChatDataDirectory({ workspaceId, worktreeId });
      });
    });

    afterEach(async () => {
      for (const release of undo.splice(0).reverse()) release();
      resetWorkspaceRegistry();
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      await rm(root, { recursive: true, force: true });
    });

    it.each([
      [
        'a worktree chat',
        PROJECT,
        WORKTREE,
        `${PROJECT}/worktree-data/wt-main`,
      ],
      [
        'a standalone chat',
        STANDALONE_CHAT_PROJECT_ID,
        COWORK,
        `${COWORK}/worktree-data/home`,
      ],
      [
        'a standalone chat from before its project moved to Cowork',
        STANDALONE_CHAT_PROJECT_ID,
        OLD_CHAT_PROJECT,
        `${COWORK}/worktree-data/home`,
      ],
    ])(
      'is the same in core-daemon and the app for %s',
      async (_chat, projectId, worktreeId, folder) => {
        const app = appFolder(projectId, worktreeId);
        expect(await daemonFolder(projectId, worktreeId)).toBe(app);
        expect(app).toBe(join(root, 'workspaces', folder));
      },
    );

    it('is refused for an unknown worktree, a project that is not Cowork and a link out of the data folder', async () => {
      await expect(daemonFolder(PROJECT, 'unknown')).rejects.toThrow(
        'not registered',
      );
      await expect(
        daemonFolder(STANDALONE_CHAT_PROJECT_ID, PROJECT),
      ).rejects.toThrow('Cowork workspace');
      await mkdir(join(root, 'elsewhere'));
      await symlink(
        join(root, 'elsewhere'),
        join(root, 'workspaces', COWORK, 'worktree-data'),
        'dir',
      );
      await expect(
        daemonFolder(STANDALONE_CHAT_PROJECT_ID, COWORK),
      ).rejects.toThrow('symbolic link');
    });
  });
}
