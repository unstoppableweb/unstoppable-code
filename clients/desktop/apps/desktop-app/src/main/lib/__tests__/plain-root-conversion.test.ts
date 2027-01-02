import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof IdentityTestHost>(
      '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host',
    )
    .createTsxWorkerThreads(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../workspace-worktree-runtime', () => ({
  ...jest.requireActual<object>('../workspace-worktree-runtime'),
  startWorkspaceWorktreePostCreateSetup: (): Promise<void> => Promise.resolve(),
}));

import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import {
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import { applyWorkspaceManifestDecision } from '../workspace-record-decision-port';
import * as mainProcessLogging from '../main-process-logging';
import { repairExistingWorkspaceRootWorktrees } from '../workspace-source-control';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { createWorktreeFromSelection } from '../worktree-creation';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import * as workspacePersistence from '../workspace-persistence';
import { resolveApprovalMode } from '../approval-mode-resolution';
import {
  readWorkspaceApprovalsManifest,
  stopWorkspaceApprovalsManifestWatchers,
} from '../workspace-approvals-manifest';
import * as preferencesStore from '../preferences-store';
import { createApprovalSession } from '../../approvals/approval-service';
import type { ApprovalMode, ApprovalRule } from '@canopy/desktop-shared/types';

const TEST_TIMEOUT_MS = 60_000;
const SINGLE = 'single';
const MULTI = 'multi';
const COMMITTED = {
  '.gitignore': 'repos/\n',
  'canopy.json': '{"version":1,"repos":[]}\n',
  'CLAUDE.md': '# Committed rules\n',
  'notes.md': 'committed notes\n',
  'docs/guide.md': 'committed guide\n',
  'docs/same.md': 'same\n',
  'docs/unreadable.md': 'unreadable\n',
};
type Files = Readonly<Record<string, string>>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function put(dir: string, files: Files): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
}

async function createRepository(
  root: string,
  name: string,
  files: Files,
): Promise<string> {
  const origin = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', '-o', 'origin', origin, work);
  for (const [key = '', value = ''] of [
    ['core.hooksPath', os.devNull],
    ['user.name', 'Canopy Test'],
    ['user.email', 'test@canopy.example'],
    ['commit.gpgsign', 'false'],
  ])
    git(work, 'config', key, value);
  git(work, 'checkout', '-q', '-B', 'main');
  await put(work, files);
  if ('CLAUDE.md' in files)
    await symlink('CLAUDE.md', path.join(work, 'AGENTS.md'));
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  git(work, 'push', '-q', '-u', 'origin', 'main');
  return work;
}

describe('plain project folders', () => {
  let root: string;
  let originalDataDir: string | undefined;
  let singleRepo: string;
  let apiRepo: string;
  let sourceRepo: string;
  let rulesRepo: string;
  let uninstallRowSource: () => void;
  let closeW5Store: (() => Promise<void>) | undefined;
  let gitRuntime: DesktopCanopyDispatcher;

  beforeAll(async () => {
    uninstallRowSource = installDesktopWorktreeRowSource();
    root = await mkdtemp(path.join(os.tmpdir(), 'canopy-plain-root-'));
    const base = { 'README.md': 'base\n' };
    singleRepo = await createRepository(root, 'app', base);
    apiRepo = await createRepository(root, 'api', base);
    sourceRepo = await createRepository(root, 'stack', base);
    rulesRepo = await createRepository(root, 'rules', COMMITTED);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    uninstallRowSource();
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = await mkdtemp(path.join(root, 'data-'));
    const workspaces = [
      { id: SINGLE, type: 'single-repo', repoPath: singleRepo },
      {
        id: MULTI,
        type: 'multi-repo',
        repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
      },
    ];
    await put('/', {
      [getWorkspaceIndexFilePath()]: JSON.stringify({
        version: 1,
        workspaces: workspaces.map(({ id, type }, order) => ({
          id,
          type,
          name: 'Stack',
          color: 'blue',
          collapsed: false,
          order,
        })),
      }),
      ...Object.fromEntries(
        workspaces.map(({ id, ...config }) => [
          getWorkspaceConfigPath(id),
          JSON.stringify({ version: 1, ...config }),
        ]),
      ),
    });
    const { refreshWorkspaceRegistries } = await import('../sidebar-items');
    await refreshWorkspaceRegistries();
    closeW5Store = await installRoutedW5GoldenStore({
      onStore: () => undefined,
    });
    gitRuntime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  }, TEST_TIMEOUT_MS);

  afterEach(async () => {
    await settleDetachedWork();
    await gitRuntime.shutdown();
    await closeW5Store?.();
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
  }, TEST_TIMEOUT_MS);

  describe("the approvals of a repository's canopy.json", () => {
    const rule = (
      behavior: 'allow' | 'deny',
      origin: ApprovalRule['origin'],
    ): ApprovalRule => ({
      id: `${behavior}-rule`,
      behavior,
      target: { kind: 'tool', toolName: 'NotebookEdit' },
      createdAt: '2026-12-25T00:00:00.000Z',
      origin,
    });
    const restricting = JSON.stringify({
      version: 1,
      approvals: { defaultMode: 'ask', rules: [rule('deny', 'canopy-json')] },
    });
    const file = (): string => path.join(singleRepo, 'canopy.json');

    afterEach(async () => {
      stopWorkspaceApprovalsManifestWatchers();
      await chmod(singleRepo, 0o755);
      await rm(file(), { recursive: true, force: true });
    });

    async function decision(
      mode: ApprovalMode,
      projectId: string,
    ): Promise<string | undefined> {
      const session = createApprovalSession({
        sessionKey: `rules-${projectId}-${mode}`,
        projectId,
        worktreeId: 'rules',
        chatId: 'rules',
        chatTurn: false,
        trackChatTurn: false,
        provider: 'claude',
        workspaceRoot: root,
        mode,
        sessionRules: [],
        getWindow: () => null,
      });
      try {
        return await session.evaluate?.({
          kind: 'tool',
          toolName: 'NotebookEdit',
        });
      } finally {
        session.dispose();
      }
    }

    const UNREADABLE = ['unreadable', 'ask', 'prompt'];
    const ABSENT = ['missing', 'full-access', 'allow'];
    it.each<[string, string[], () => Promise<unknown>, string?]>([
      [
        'is a link loop',
        UNREADABLE,
        (): Promise<void> => symlink('canopy.json', file()),
      ],
      [
        'is a link to a missing file',
        UNREADABLE,
        (): Promise<void> => symlink('moved-canopy.json', file()),
      ],
      [
        'is in a folder that does not allow the lookup',
        UNREADABLE,
        (): Promise<unknown> =>
          writeFile(file(), restricting).then(() => chmod(singleRepo, 0o600)),
      ],
      [
        'does not allow reading',
        UNREADABLE,
        (): Promise<unknown> =>
          writeFile(file(), restricting).then(() => chmod(file(), 0)),
      ],
      [
        'is damaged',
        UNREADABLE,
        (): Promise<void> => writeFile(file(), restricting.slice(0, -2)),
      ],
      [
        'belongs to a project with a damaged configuration',
        UNREADABLE,
        (): Promise<void> =>
          put('/', { [getWorkspaceConfigPath('damaged')]: '{' }),
        'damaged',
      ],
      [
        'can be read and restricts',
        ['ok', 'ask', 'deny'],
        (): Promise<void> => writeFile(file(), restricting),
      ],
      [
        'can be read and does not restrict',
        ['ok', 'full-access', 'allow'],
        (): Promise<void> => writeFile(file(), '{"version":1}'),
      ],
      ['is absent', ABSENT, (): Promise<void> => Promise.resolve()],
      [
        'has no saved project',
        ABSENT,
        (): Promise<void> => Promise.resolve(),
        'never-saved',
      ],
    ])(
      'hold Full Access and a saved allow rule back only when they restrict or cannot be read: the file %s',
      async (_case, [status, hookMode, answer], arrange, id = SINGLE) => {
        jest
          .spyOn(preferencesStore, 'readPreferencesFileDetailed')
          .mockResolvedValue({
            authority: 'ok',
            preferences: {
              ...preferencesStore.DEFAULT_PREFERENCES,
              globalApprovalRules: [rule('allow', 'settings')],
            },
          });
        await arrange();
        const manifest = await readWorkspaceApprovalsManifest(id);
        const defaults = {
          worktree: 'full-access',
          cowork: 'full-access',
          appAdvisor: 'full-access',
        } as const;
        expect({
          status: manifest.status,
          hookMode: resolveApprovalMode({
            hookMode: 'full-access',
            canopyJsonDefault: manifest.defaultMode,
            surface: 'worktree',
            defaults,
          }),
          ask: await decision('ask', id),
          fullAccess: await decision('full-access', id),
        }).toEqual({ status, hookMode, ask: answer, fullAccess: answer });
      },
    );
  });

  describe('a plain root that becomes a checkout keeps the files in it', () => {
    const text = (...parts: string[]): Promise<string | null> =>
      readFile(path.join(...parts), 'utf8').catch((error: unknown): null => {
        if (Reflect.get(Object(error), 'code') === 'ENOENT') return null;
        throw error;
      });
    const beside = (dir: string, name: string): string =>
      path.join(path.dirname(dir), `.${path.basename(dir)}-${name}`);
    const siblings = async (dir: string): Promise<string[]> =>
      (await readdir(path.dirname(dir)))
        .filter((name) => name.includes(path.basename(dir)))
        .sort();
    const repair = (): Promise<'done' | 'refused'> =>
      repairExistingWorkspaceRootWorktrees(MULTI).then(
        () => 'done',
        (error: unknown): 'refused' => {
          expect(error).toBeInstanceOf(Error);
          expect(String(error)).toMatch(
            /^Error: Failed to repair 1 project root worktrees:\n/,
          );
          return 'refused';
        },
      );
    const age = (dir: string): Promise<void> => {
      const anHourAgo = new Date(Date.now() - 60 * 60_000);
      return utimes(dir, anHourAgo, anHourAgo);
    };
    async function expectFiles(
      dir: string,
      files: Readonly<Record<string, string | null>>,
    ): Promise<void> {
      const found = await Promise.all(
        Object.keys(files).map(async (name) => [name, await text(dir, name)]),
      );
      expect(Object.fromEntries(found)).toEqual(files);
    }

    async function plainRoot(
      slug: string,
      files: Files,
      sourceRepoPath = rulesRepo,
    ): Promise<string> {
      const created = await createWorktreeFromSelection({
        workspaceId: MULTI,
        workspaceKind: 'multi-repo',
        branch: { kind: 'new', branchName: `plain/${slug}` },
        base: { kind: 'per-repository', baseBranches: { api: 'main' } },
      });
      if (created.status !== 'created')
        throw new Error('Setup: expected a create');
      const { repos } = await workspacePersistence.readWorkspaceConfig(MULTI);
      await applyWorkspaceManifestDecision(MULTI, {
        kind: 'workspace.source.initialize',
        repositories: repos,
        sourceRepoPath,
      });
      const dir = getWorkspaceWorktreeDir(MULTI, created.record.worktreeId);
      expect(await readdir(dir)).not.toContain('.git');
      await put(dir, files);
      return dir;
    }

    it(
      'keeps edited files beside the root and the rest in it, and a second run changes nothing',
      async () => {
        const edited = {
          '.gitignore': 'mine.log\n',
          'canopy.json': '{"version":1,"scripts":{"mine":"true"}}\n',
          'CLAUDE.md': '# My rules\n',
          'AGENTS.md': '# My agents\n',
          'notes.md': 'my notes\n',
          'docs/guide.md': 'my guide\n',
        };
        const dir = await plainRoot('edited', {
          ...edited,
          'docs/same.md': 'same\n',
          'docs/mine.md': 'mine\n',
          'docs/unreadable.md': 'unreadable\n',
        });
        await symlink('mine.md', path.join(dir, 'docs', 'link'));
        await chmod(path.join(dir, 'docs', 'unreadable.md'), 0);
        const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
        expect(await repair()).toBe('done');
        const kept = beside(dir, 'root-kept');
        await expectFiles(kept, edited);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('[project-root]'),
          expect.objectContaining({ kept, entries: await readdir(kept) }),
        );
        expect((await readdir(path.join(kept, 'docs'))).sort()).toEqual([
          'guide.md',
          'unreadable.md',
        ]);
        await expectFiles(dir, { ...COMMITTED, 'docs/mine.md': 'mine\n' });
        expect(await readlink(path.join(dir, 'docs', 'link'))).toBe('mine.md');
        const status = '?? docs/link\n?? docs/mine.md';
        expect(git(dir, 'status', '--porcelain')).toBe(status);
        const names = await siblings(dir);
        expect(await repair()).toBe('done');
        expect(await siblings(dir)).toEqual(names);
        expect(git(dir, 'status', '--porcelain')).toBe(status);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "leaves nothing behind for an unedited root, and Canopy's own default instructions give way to the project's",
      async () => {
        const dir = await plainRoot('unedited', {
          ...COMMITTED,
          'CLAUDE.md': getDefaultWorkspaceClaudeMd('Stack'),
          'repos/api/work.txt': 'work\n',
        });
        await symlink('CLAUDE.md', path.join(dir, 'AGENTS.md'));
        for (const run of ['first', 'second']) {
          expect([run, await repair()]).toEqual([run, 'done']);
          expect(await siblings(dir)).toEqual([path.basename(dir)]);
          expect(git(dir, 'branch', '--show-current')).toBe('plain/unedited');
          expect(git(dir, 'status', '--porcelain')).toBe('');
          expect(
            git(path.join(dir, 'repos', 'api'), 'status', '--porcelain'),
          ).toBe('?? work.txt');
        }
        expect(await text(dir, 'AGENTS.md')).toBe(COMMITTED['CLAUDE.md']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "keeps the user's .gitignore and canopy.json when the repair writes its own",
      async () => {
        const mine = {
          '.gitignore': 'mine.log\n',
          'canopy.json': '{"version":1,"scripts":{"mine":"true"}}\n',
        };
        const rules = { 'CLAUDE.md': '# My rules\n' };
        const dir = await plainRoot(
          'repair-writes',
          { ...mine, ...rules },
          sourceRepo,
        );
        expect(await repair()).toBe('done');
        await expectFiles(beside(dir, 'root-kept'), mine);
        await expectFiles(dir, { ...rules, '.gitignore': 'repos/\n' });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'puts the files back in the root when the conversion fails after moving them',
      async () => {
        git(rulesRepo, 'checkout', '-q', '-b', 'plain/broken-config');
        await rm(path.join(rulesRepo, 'canopy.json'));
        await put(rulesRepo, { 'canopy.json/keep': '' });
        git(rulesRepo, 'add', '-A');
        git(rulesRepo, 'commit', '-q', '-m', 'a folder');
        git(rulesRepo, 'checkout', '-q', 'main');
        const mine = { 'mine.md': 'mine\n', 'repos/api/work.txt': 'work\n' };
        const dir = await plainRoot('broken-config', mine);
        for (const run of ['first', 'second']) {
          expect([run, await repair()]).toEqual([run, 'refused']);
          await expectFiles(dir, mine);
        }
        expect(await siblings(dir)).toEqual([path.basename(dir)]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "leaves the root as it was when a folder can't be moved or the checkout can't be made",
      async () => {
        const locked = await plainRoot('locked', { 'mine.md': 'mine\n' });
        const folder = path.join(locked, 'zz-locked');
        await mkdir(folder);
        await chmod(folder, 0o555);
        const whole = { 'mine.md': 'mine\n', 'repos/api/README.md': 'base\n' };
        expect(await repair()).toBe('refused');
        await expectFiles(locked, whole);
        expect(await siblings(locked)).toEqual([path.basename(locked)]);
        await chmod(folder, 0o755);

        const elsewhere = path.join(root, 'taken');
        git(
          rulesRepo,
          'worktree',
          'add',
          '-q',
          '-b',
          'plain/locked',
          elsewhere,
        );
        const names = (await readdir(locked)).sort();
        expect(await repair()).toBe('refused');
        expect((await readdir(locked)).sort()).toEqual(names);
        await expectFiles(locked, whole);
        expect(await siblings(locked)).toEqual([path.basename(locked)]);

        git(rulesRepo, 'worktree', 'remove', elsewhere);
        expect(await repair()).toBe('done');
        await expectFiles(locked, whole);
        expect(git(locked, 'branch', '--show-current')).toBe('plain/locked');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'finishes a run that stopped before the checkout was made, or while moving files back',
      async () => {
        const dir = await plainRoot('stopped', { 'mine.md': 'mine\n' });
        const leftover = beside(dir, 'root-repair');
        await rename(dir, leftover);
        await age(leftover);
        expect(await repair()).toBe('done');
        await expectFiles(dir, {
          'mine.md': 'mine\n',
          'repos/api/README.md': 'base\n',
        });
        expect(git(dir, 'branch', '--show-current')).toBe('plain/stopped');
        expect(await siblings(dir)).toEqual([path.basename(dir)]);

        await put(leftover, {
          'earlier.md': 'earlier\n',
          'repos/api/.git': 'gitdir: elsewhere\n',
          'repos/api/work.txt': 'work\n',
        });
        await age(leftover);
        await put(beside(dir, 'root-converting'), { 'later.md': 'later\n' });
        expect(await repair()).toBe('done');
        await expectFiles(dir, {
          'earlier.md': 'earlier\n',
          'later.md': 'later\n',
        });
        await expectFiles(beside(dir, 'root-kept'), {
          'repos/api/work.txt': 'work\n',
        });
        expect(
          git(path.join(dir, 'repos', 'api'), 'status', '--porcelain'),
        ).toBe('');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'leaves a leftover alone while the daemon may use it, then brings it back, never over newer files',
      async () => {
        const dir = await plainRoot('in-use', { 'journal.md': 'newer\n' });
        const leftover = beside(dir, 'root-repair');
        const old = { 'only.md': 'only copy\n', 'journal.md': 'older\n' };
        await put(leftover, old);
        expect(await repair()).toBe('refused');
        await expectFiles(leftover, old);
        await expectFiles(dir, { 'journal.md': 'newer\n' });
        expect(await readdir(dir)).not.toContain('.git');

        await age(leftover);
        expect(await repair()).toBe('done');
        await expectFiles(dir, {
          'only.md': 'only copy\n',
          'journal.md': 'newer\n',
        });
        await expectFiles(beside(dir, 'root-kept'), {
          'journal.md': 'older\n',
        });
      },
      TEST_TIMEOUT_MS,
    );
  });
});
