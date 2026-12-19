import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename as fsRename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import { isStorageOutcomeUnknownError } from '../../../../storage';
import {
  renameReplacing,
  WINDOWS_RENAME_MAX_ATTEMPTS,
} from '../../../rename-replacing';
import {
  createApprovalRuleRevisions,
  createNodeApprovalsFileIo,
  createWorkspaceApprovalsStore,
  type ApprovalsFileIo,
} from '../approvals-persistence';

const EMPTY_DOC = '{"version":1,"rules":[]}';
const DENY_RULE: ApprovalRule = {
  id: 'deny-1',
  behavior: 'deny',
  target: { kind: 'command', pattern: 'rm' },
  createdAt: '2026-12-19T00:00:00.000Z',
  origin: 'settings',
};

const errnoError = (code: string, msg = `Simulated ${code}`): Error =>
  Object.assign(new Error(msg), { code });
const flushOk = (): Promise<'flushed'> => Promise.resolve('flushed');
const noopSleep = (): Promise<void> => Promise.resolve();
const listTmpFiles = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => name.endsWith('.approvals.tmp'));

export function registerApprovalsPersistenceWin32Suite(): void {
  describe('createNodeApprovalsFileIo Windows renameReplacing durability', () => {
    let tempRoot = '';
    let dataRoot = '';
    let workspaceDir = '';
    let targetPath = '';

    beforeEach(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), 'canopy-approvals-win32-'));
      dataRoot = join(tempRoot, 'data');
      workspaceDir = join(dataRoot, 'workspaces', 'ws-1');
      targetPath = join(workspaceDir, 'approvals.json');
    });

    afterEach(async () => {
      if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
    });

    function createIo(
      opts: Omit<
        Parameters<typeof createNodeApprovalsFileIo>[0],
        'dataRoot' | 'syncDirectory'
      > & {
        syncDirectory?: (path: string) => Promise<'flushed' | 'unsupported'>;
      },
    ): ApprovalsFileIo {
      return createNodeApprovalsFileIo({
        dataRoot,
        syncDirectory: opts.syncDirectory ?? flushOk,
        ...opts,
      });
    }

    it('retries transient EPERM/EBUSY/EACCES on win32 with linear backoff and flushes once', async () => {
      const transient = ['EPERM', 'EBUSY', 'EACCES'];
      const delays: number[] = [];
      const flushed: string[] = [];
      let calls = 0;
      const io = createIo({
        platform: 'win32',
        syncDirectory: (folder) => (flushed.push(folder), flushOk()),
        sleep: (ms) => (delays.push(ms), noopSleep()),
        rename: async (from, to) => {
          calls += 1;
          const code = transient[calls - 1];
          if (code !== undefined) throw errnoError(code);
          await fsRename(from, to);
        },
      });
      await io.ensureDirectoryDurably(workspaceDir);
      flushed.length = 0;
      await io.writeFileAtomically(targetPath, EMPTY_DOC);

      expect(calls).toBe(4);
      expect(delays).toEqual([50, 100, 150]);
      expect(flushed).toEqual([workspaceDir]);
      expect(await readFile(targetPath, 'utf8')).toBe(EMPTY_DOC);
      expect(await listTmpFiles(workspaceDir)).toEqual([]);
    });

    it('exhausts retries after WINDOWS_RENAME_MAX_ATTEMPTS on win32, cleans up temp file, and skips syncDirectory', async () => {
      const delays: number[] = [];
      const flushed: string[] = [];
      let calls = 0;
      const io = createIo({
        platform: 'win32',
        syncDirectory: (folder) => (flushed.push(folder), flushOk()),
        sleep: (ms) => (delays.push(ms), noopSleep()),
        rename: () => {
          calls += 1;
          return Promise.reject(errnoError('EBUSY', 'file locked'));
        },
      });
      await io.ensureDirectoryDurably(workspaceDir);
      flushed.length = 0;
      await expect(
        io.writeFileAtomically(targetPath, EMPTY_DOC),
      ).rejects.toThrow('file locked');
      expect(calls).toBe(WINDOWS_RENAME_MAX_ATTEMPTS);
      expect(delays).toEqual([50, 100, 150, 200, 250, 300, 350, 400, 450]);
      expect(flushed).toEqual([]);
      expect(await listTmpFiles(workspaceDir)).toEqual([]);
    });

    it('fails immediately without retrying on non-win32/omitted platform and non-transient errors', async () => {
      const cases: ReadonlyArray<{
        platform: string | null | undefined;
        code: string;
      }> = [
        { platform: 'darwin', code: 'EPERM' },
        { platform: 'linux', code: 'EPERM' },
        { platform: null, code: 'EPERM' },
        { platform: undefined, code: 'EPERM' },
        { platform: 'win32', code: 'ENOENT' },
        { platform: 'win32', code: 'EXDEV' },
      ];
      for (const { platform, code } of cases) {
        const delays: number[] = [];
        let calls = 0;
        let flushes = 0;
        const io = createIo({
          ...(platform !== undefined ? { platform } : {}),
          syncDirectory: () => ((flushes += 1), flushOk()),
          sleep: (ms) => (delays.push(ms), noopSleep()),
          rename: () => ((calls += 1), Promise.reject(errnoError(code))),
        });
        await io.ensureDirectoryDurably(workspaceDir);
        flushes = 0;
        await expect(
          io.writeFileAtomically(targetPath, EMPTY_DOC),
        ).rejects.toThrow(`Simulated ${code}`);
        expect({ calls, delays, flushes }).toEqual({
          calls: 1,
          delays: [],
          flushes: 0,
        });
        expect(await listTmpFiles(workspaceDir)).toEqual([]);
      }
    });

    it('aborts retry if target, parent, or staged file is swapped during backoff', async () => {
      const outsideFile = join(tempRoot, 'outside.json');
      const outsideDir = join(tempRoot, 'outside-dir');
      await writeFile(outsideFile, 'original', 'utf8');
      await mkdir(outsideDir, { recursive: true });
      const sentinel = join(outsideDir, 'keep.txt');
      await writeFile(sentinel, 'untouched', 'utf8');

      const scenarios: ReadonlyArray<{
        code: string;
        expected: string;
        tamper: (staged: string) => Promise<void>;
        checkTmp: boolean;
      }> = [
        {
          code: 'EPERM',
          expected: 'Approval storage path contains a symbolic link',
          tamper: () => symlink(outsideFile, targetPath),
          checkTmp: true,
        },
        {
          code: 'EBUSY',
          expected: 'Approval storage path contains a symbolic link',
          tamper: async (s) => {
            await rm(s, { force: true });
            await symlink(outsideFile, s);
          },
          checkTmp: true,
        },
        {
          code: 'EACCES',
          expected: 'Approval staging file identity changed before rename',
          tamper: async (s) => {
            // Create the replacement while the original staged file still holds
            // its inode so ext4 cannot immediately reuse the freed inode.
            const replacement = join(tempRoot, 'swapped-staged.json');
            await writeFile(replacement, EMPTY_DOC, 'utf8');
            await fsRename(replacement, s);
          },
          checkTmp: true,
        },
        {
          code: 'EPERM',
          expected: 'Approval storage path contains a symbolic link',
          tamper: async () => {
            await rm(workspaceDir, { recursive: true, force: true });
            await symlink(outsideDir, workspaceDir);
          },
          checkTmp: false,
        },
      ];

      await createIo({ platform: 'win32' }).ensureDirectoryDurably(
        workspaceDir,
      );
      for (const { code, expected, tamper, checkTmp } of scenarios) {
        let staged = '';
        let calls = 0;
        const io = createIo({
          platform: 'win32',
          sleep: () => tamper(staged),
          rename: (from) => {
            staged = from;
            calls += 1;
            return Promise.reject(errnoError(code));
          },
        });
        await expect(
          io.writeFileAtomically(targetPath, EMPTY_DOC),
        ).rejects.toThrow(expected);
        expect(calls).toBe(1);
        if (checkTmp) {
          expect(await listTmpFiles(workspaceDir)).toEqual([]);
          await rm(targetPath, { force: true });
        }
      }
      expect(await readFile(outsideFile, 'utf8')).toBe('original');
      expect(await readFile(sentinel, 'utf8')).toBe('untouched');
    });

    it('preserves StorageOutcomeUnknownError and fail-closed deny latch when flush fails after win32 retry', async () => {
      let calls = 0;
      const io = createIo({
        platform: 'win32',
        syncDirectory: (folder) =>
          folder === workspaceDir && calls >= 2
            ? Promise.reject(new Error('flush failed'))
            : flushOk(),
        sleep: noopSleep,
        rename: async (from, to) => {
          calls += 1;
          if (calls === 1) throw errnoError('EACCES');
          await fsRename(from, to);
        },
      });
      const store = createWorkspaceApprovalsStore({
        workspaceRootDir: (id) => join(dataRoot, 'workspaces', id),
        io,
        revisions: createApprovalRuleRevisions(),
      });

      expect(
        await store.writeWorkspaceApprovals('ws-1', {
          version: 1,
          rules: [DENY_RULE],
        }),
      ).toBe(false);
      expect(calls).toBe(2);
      const degraded = await store.readWorkspaceApprovalsResult('ws-1');
      expect(degraded.status).toBe('unreadable');
      expect(degraded.file.rules).toEqual([DENY_RULE]);

      let directCalls = 0;
      const ioUnsupported = createIo({
        platform: 'win32',
        syncDirectory: () => Promise.resolve('unsupported'),
        sleep: noopSleep,
        rename: async (from, to) => {
          directCalls += 1;
          if (directCalls === 1) throw errnoError('EPERM');
          await fsRename(from, to);
        },
      });
      let caught: unknown;
      try {
        await ioUnsupported.writeFileAtomically(targetPath, EMPTY_DOC);
      } catch (error) {
        caught = error;
      }
      expect(isStorageOutcomeUnknownError(caught)).toBe(true);
      expect(directCalls).toBe(2);
    });

    it('does not multiply retries when inner rename already exhausted renameReplacing', async () => {
      let outerCalls = 0;
      let innerCalls = 0;
      const io = createIo({
        platform: 'win32',
        sleep: noopSleep,
        rename: async (from, to) => {
          outerCalls += 1;
          await renameReplacing(from, to, {
            platform: 'win32',
            sleep: noopSleep,
            rename: () => {
              innerCalls += 1;
              return Promise.reject(errnoError('EPERM', 'inner exhausted'));
            },
          });
        },
      });
      await io.ensureDirectoryDurably(workspaceDir);
      await expect(
        io.writeFileAtomically(targetPath, EMPTY_DOC),
      ).rejects.toThrow('inner exhausted');
      expect({ outerCalls, innerCalls }).toEqual({
        outerCalls: 1,
        innerCalls: WINDOWS_RENAME_MAX_ATTEMPTS,
      });
    });
  });
}
