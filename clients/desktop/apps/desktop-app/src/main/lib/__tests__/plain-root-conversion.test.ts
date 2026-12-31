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
jest.mock('../code-graph-eager-seed', () => ({
  eagerSeedNewWorktreeCodeGraph: jest.fn(() => Promise.resolve()),
}));

interface MockSetupStart {
  worktreeId: string;
  settle: (failure?: Error) => void;
}
const mockSetupStarts: MockSetupStart[] = [];
const mockSetupWaiters: Array<() => void> = [];
let mockHoldSetup = false;
function mockStartSetup(params: { worktreeId: string }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    mockSetupStarts.push({
      worktreeId: params.worktreeId,
      settle: (failure) => (failure ? reject(failure) : resolve()),
    });
    if (!mockHoldSetup) resolve();
    for (const wake of mockSetupWaiters.splice(0)) wake();
  });
}
jest.mock('../project-worktree-runtime', () => ({
  ...jest.requireActual<object>('../project-worktree-runtime'),
  startProjectWorktreePostCreateSetup: (params: {
    worktreeId: string;
  }): Promise<void> => mockStartSetup(params),
}));
jest.mock('../workspace-worktree-runtime', () => ({
  ...jest.requireActual<object>('../workspace-worktree-runtime'),
  startWorkspaceWorktreePostCreateSetup: (params: {
    worktreeId: string;
  }): Promise<void> => mockStartSetup(params),
}));

import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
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
import { repairExistingWorkspaceRootWorktrees } from '../workspace-source-control';
import * as mainProcessLogging from '../main-process-logging';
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
const SOURCED = 'sourced';
const SHARED = 'shared';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createRepository(root: string, name: string): string {
  const origin = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  git(origin, ['config', 'core.hooksPath', os.devNull]);
  execFileSync('git', ['clone', '-q', '-o', 'origin', origin, work]);
  git(work, ['config', 'core.hooksPath', os.devNull]);
  git(work, ['config', 'user.name', 'Canopy Test']);
  git(work, ['config', 'user.email', 'test@canopy.example']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  git(work, ['config', 'branch.autoSetupMerge', 'true']);
  execFileSync('git', ['checkout', '-q', '-b', 'main'], { cwd: work });
  execFileSync('sh', ['-c', 'echo base > README.md'], { cwd: work });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'base']);
  git(work, ['push', '-q', '-u', 'origin', 'main']);
  git(work, ['checkout', '-q', '-b', 'develop']);
  execFileSync('sh', ['-c', 'echo develop > DEVELOP.md'], { cwd: work });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'develop']);
  git(work, ['push', '-q', '-u', 'origin', 'develop']);
  git(work, ['checkout', '-q', 'main']);
  return work;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

describe('plain project folders (CAN-9913, real git and fs)', () => {
  let root: string;
  let originalDataDir: string | undefined;
  let singleRepo: string;
  let apiRepo: string;
  let webRepo: string;
  let sourceRepo: string;
  let uninstallRowSource: () => void;
  let closeW5Store: (() => Promise<void>) | undefined;
  let gitRuntime: DesktopCanopyDispatcher;

  beforeAll(async () => {
    uninstallRowSource = installDesktopWorktreeRowSource();
    root = await mkdtemp(path.join(os.tmpdir(), 'canopy-create-capture-'));
    const repos = path.join(root, 'repos');
    await mkdir(repos, { recursive: true });
    singleRepo = createRepository(repos, 'app');
    apiRepo = createRepository(repos, 'api');
    webRepo = createRepository(repos, 'web');
    sourceRepo = createRepository(repos, 'stack');
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    uninstallRowSource();
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    mockSetupStarts.splice(0);
    mockHoldSetup = false;
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = await mkdtemp(path.join(root, 'data-'));
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        {
          id: SINGLE,
          name: 'App',
          type: 'single-repo',
          color: 'blue',
          collapsed: false,
          order: 0,
        },
        {
          id: MULTI,
          name: 'Stack',
          type: 'multi-repo',
          color: 'green',
          collapsed: false,
          order: 1,
        },
        {
          id: SOURCED,
          name: 'Sourced',
          type: 'multi-repo',
          color: 'red',
          collapsed: false,
          order: 2,
        },
        {
          id: SHARED,
          name: 'Shared',
          type: 'multi-repo',
          color: 'blue',
          collapsed: false,
          order: 3,
        },
      ],
    });
    await writeJson(getWorkspaceConfigPath(SINGLE), {
      version: 1,
      type: 'single-repo',
      repoPath: singleRepo,
    });
    await writeJson(getWorkspaceConfigPath(MULTI), {
      version: 1,
      type: 'multi-repo',
      repos: [
        { id: 'api', name: 'api', repoPath: apiRepo },
        { id: 'web', name: 'web', repoPath: webRepo },
      ],
    });
    await writeJson(getWorkspaceConfigPath(SOURCED), {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: sourceRepo,
      repos: [{ id: 'api', name: 'api', repoPath: apiRepo }],
    });
    await writeJson(getWorkspaceConfigPath(SHARED), {
      version: 1,
      type: 'multi-repo',
      repos: [
        { id: 'api', name: 'api', repoPath: apiRepo },
        { id: 'api-alias', name: 'api alias', repoPath: `${apiRepo}/` },
        { id: 'web', name: 'web', repoPath: webRepo },
      ],
    });
    const { createChatScopeDeletion, setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    const { createChatScopeRoute } =
      await import('../../canopy-runtime/daemon-chat-scope-route');
    const { stubDaemonChatScopeWrite } =
      await import('../../__tests__/helpers/chat-state-service-fixture');
    setChatScopeDeletionForTests(
      createChatScopeDeletion({
        route: () =>
          createChatScopeRoute({
            route: () => 'daemon',
            workspaceType: (id) =>
              id === SINGLE
                ? 'single-repo'
                : id === MULTI
                  ? 'multi-repo'
                  : null,
            registryComplete: () => true,
            hasCodeReviewRow: () => false,
            daemon: stubDaemonChatScopeWrite,
          }),
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
    const { refreshWorkspaceRegistries } = await import('../sidebar-items');
    await refreshWorkspaceRegistries();
    closeW5Store = await installRoutedW5GoldenStore({
      onStore: () => undefined,
    });
    gitRuntime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  }, TEST_TIMEOUT_MS);

  afterEach(async () => {
    mockHoldSetup = false;
    for (const start of mockSetupStarts) start.settle();
    await settleDetachedWork();
    await gitRuntime.shutdown();
    await closeW5Store?.();
    const { setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    setChatScopeDeletionForTests();
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
  }, TEST_TIMEOUT_MS);

  describe("a hook start with Full Access and the repository's canopy.json (CAN-9907)", () => {
    const RESTRICTION = '{"version":1,"approvals":{"defaultMode":"ask"}}\n';
    let file: string;

    beforeEach(() => {
      file = path.join(singleRepo, 'canopy.json');
    });

    afterEach(async () => {
      stopWorkspaceApprovalsManifestWatchers();
      await chmod(singleRepo, 0o755);
      await rm(file, { recursive: true, force: true });
    });

    async function hookStart(
      projectId = SINGLE,
    ): Promise<{ status: string; mode: string }> {
      const manifest = await readWorkspaceApprovalsManifest(projectId);
      return {
        status: manifest.status,
        mode: resolveApprovalMode({
          hookMode: 'full-access',
          canopyJsonDefault: manifest.defaultMode,
          surface: 'worktree',
          defaults: {
            worktree: 'full-access',
            cowork: 'full-access',
            appAdvisor: 'full-access',
          },
        }),
      };
    }

    const held = { status: 'unreadable', mode: 'ask' };

    it('holds Ask when the file is a link loop', async () => {
      await symlink('canopy.json', file);
      expect(await hookStart()).toEqual(held);
    });

    it('holds Ask when the file is a link to a missing file', async () => {
      await symlink('moved-canopy.json', file);
      expect(await hookStart()).toEqual(held);
    });

    it('holds Ask when the folder does not allow the lookup', async () => {
      await writeFile(file, RESTRICTION);
      await chmod(singleRepo, 0o600);
      expect(await hookStart()).toEqual(held);
    });

    it('holds Ask when the file does not allow reading', async () => {
      await writeFile(file, RESTRICTION);
      await chmod(file, 0);
      expect(await hookStart()).toEqual(held);
    });

    it('holds Ask when the file is damaged', async () => {
      await writeFile(file, RESTRICTION.slice(0, -4));
      expect(await hookStart()).toEqual(held);
    });

    it('holds Ask when the project configuration is damaged', async () => {
      const config = getWorkspaceConfigPath('damaged');
      await mkdir(path.dirname(config), { recursive: true });
      await writeFile(config, '{');
      expect(await hookStart('damaged')).toEqual(held);
    });

    it('keeps the mode of a file that can be read', async () => {
      await writeFile(file, RESTRICTION);
      expect(await hookStart()).toEqual({ status: 'ok', mode: 'ask' });
      await writeFile(file, '{"version":1}\n');
      expect(await hookStart()).toEqual({ status: 'ok', mode: 'full-access' });
    });

    it('adds no restriction when the file or the project configuration is absent', async () => {
      const free = { status: 'missing', mode: 'full-access' };
      expect(await hookStart()).toEqual(free);
      expect(await hookStart('never-saved')).toEqual(free);
    });
  });

  describe("a saved allow rule and the deny rules of the repository's canopy.json (CAN-9907)", () => {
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
    const denying = JSON.stringify({
      version: 1,
      approvals: { rules: [rule('deny', 'canopy-json')] },
    });
    let file: string;

    beforeEach(() => {
      file = path.join(singleRepo, 'canopy.json');
      jest
        .spyOn(preferencesStore, 'readPreferencesFileDetailed')
        .mockResolvedValue({
          authority: 'ok',
          preferences: {
            ...preferencesStore.DEFAULT_PREFERENCES,
            globalApprovalRules: [rule('allow', 'settings')],
          },
        });
    });

    afterEach(async () => {
      stopWorkspaceApprovalsManifestWatchers();
      await rm(file, { recursive: true, force: true });
    });

    async function decision(
      mode: ApprovalMode,
      projectId = SINGLE,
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

    it('asks when the file is damaged', async () => {
      await writeFile(file, denying.slice(0, -2));
      expect(await decision('ask')).toBe('prompt');
      expect(await decision('full-access')).toBe('prompt');
    });

    it('asks when the file does not allow reading', async () => {
      await writeFile(file, denying);
      await chmod(file, 0);
      expect(await decision('ask')).toBe('prompt');
      expect(await decision('full-access')).toBe('prompt');
    });

    it('denies when the file can be read', async () => {
      await writeFile(file, denying);
      expect(await decision('ask')).toBe('deny');
      expect(await decision('full-access')).toBe('deny');
    });

    it('allows when the file or the project configuration is absent', async () => {
      expect(await decision('ask')).toBe('allow');
      expect(await decision('ask', 'never-saved')).toBe('allow');
      expect(await decision('ask', 'pipeline')).toBe('allow');
    });
  });

  describe('a plain root that becomes a checkout keeps the files in it (CAN-9913)', () => {
    const COMMITTED = {
      '.gitignore': 'repos/\n',
      'canopy.json': '{"version":1,"repos":[]}\n',
      'CLAUDE.md': '# Committed rules\n',
      'notes.md': 'committed notes\n',
      'docs/guide.md': 'committed guide\n',
      'docs/same.md': 'same\n',
      'docs/unreadable.md': 'unreadable\n',
    };
    let rulesRepo: string;

    beforeAll(async () => {
      rulesRepo = createRepository(path.join(root, 'repos'), 'rules');
      await put(rulesRepo, COMMITTED);
      await symlink('CLAUDE.md', path.join(rulesRepo, 'AGENTS.md'));
      git(rulesRepo, ['add', '-A']);
      git(rulesRepo, ['commit', '-q', '-m', 'root files']);
      git(rulesRepo, ['push', '-q', 'origin', 'main']);
    }, TEST_TIMEOUT_MS);

    async function put(
      dir: string,
      files: Readonly<Record<string, string>>,
    ): Promise<void> {
      for (const [name, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
        await writeFile(path.join(dir, name), content);
      }
    }

    const text = (...parts: string[]): Promise<string | null> =>
      readFile(path.join(...parts), 'utf8').catch(() => null);
    const exists = (...parts: string[]): Promise<boolean> =>
      lstat(path.join(...parts)).then(
        () => true,
        () => false,
      );
    const beside = (dir: string, name: string): string =>
      path.join(path.dirname(dir), `.${path.basename(dir)}-${name}`);
    const siblings = async (dir: string): Promise<string[]> =>
      (await readdir(path.dirname(dir)))
        .filter((name) => name.includes(path.basename(dir)))
        .sort();

    async function plainRoot(
      slug: string,
      files: Readonly<Record<string, string>>,
      sourceRepoPath = rulesRepo,
    ): Promise<string> {
      const created = await createWorktreeFromSelection({
        workspaceId: MULTI,
        workspaceKind: 'multi-repo',
        branch: { kind: 'new', branchName: `plain/${slug}` },
        base: {
          kind: 'per-repository',
          baseBranches: { api: 'main', web: 'main' },
        },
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
      if (await exists(dir, '.git'))
        throw new Error('Setup: expected a plain root');
      await put(dir, files);
      return dir;
    }

    const repair = (): Promise<'done' | 'refused'> =>
      repairExistingWorkspaceRootWorktrees(MULTI).then(
        () => 'done',
        () => 'refused',
      );

    async function age(dir: string): Promise<void> {
      const anHourAgo = new Date(Date.now() - 60 * 60_000);
      await utimes(dir, anHourAgo, anHourAgo);
    }

    it.each([
      ['.gitignore', 'mine.log\n'],
      ['canopy.json', '{"version":1,"scripts":{"mine":"true"}}\n'],
      ['CLAUDE.md', '# My rules\n'],
      ['AGENTS.md', '# My agents\n'],
    ])(
      'an edited %s is kept beside the root, and the committed one is in it',
      async (name, edited) => {
        const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
        const dir = await plainRoot(`edited-${name.replace(/\W/g, '')}`, {
          [name]: edited,
        });
        const outcome = await repair();
        const kept = beside(dir, 'root-kept');
        expect({ outcome, kept: await text(kept, name) }).toEqual({
          outcome: 'done',
          kept: edited,
        });
        expect(await text(dir, name)).toBe(await text(rulesRepo, name));
        expect(git(dir, ['status', '--porcelain'])).toBe('');
        expect(await readdir(kept)).toEqual([name]);
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ kept, entries: [name] }),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "a repair that writes .gitignore and canopy.json can't change the user's own",
      async () => {
        const mine = {
          '.gitignore': 'mine.log\n',
          'canopy.json': '{"version":1,"scripts":{"mine":"true"}}\n',
          'CLAUDE.md': '# My rules\n',
        };
        const dir = await plainRoot('repair-writes', mine, sourceRepo);
        const outcome = await repair();
        const kept = beside(dir, 'root-kept');
        expect({
          outcome,
          ignore: await text(kept, '.gitignore'),
          config: await text(kept, 'canopy.json'),
          rules: await text(dir, 'CLAUDE.md'),
        }).toEqual({
          outcome: 'done',
          ignore: mine['.gitignore'],
          config: mine['canopy.json'],
          rules: mine['CLAUDE.md'],
        });
        expect(await text(dir, '.gitignore')).toBe('repos/\n');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a file and a folder the checkout has too: what differs is kept beside the root, the rest is in it',
      async () => {
        const dir = await plainRoot('clash', {
          'notes.md': 'my notes\n',
          'docs/guide.md': 'my guide\n',
          'docs/same.md': 'same\n',
          'docs/mine.md': 'mine\n',
          'docs/unreadable.md': 'unreadable\n',
        });
        await symlink('mine.md', path.join(dir, 'docs', 'link'));
        await chmod(path.join(dir, 'docs', 'unreadable.md'), 0);
        const outcome = await repair();
        const kept = beside(dir, 'root-kept');
        expect({
          outcome,
          notes: await text(kept, 'notes.md'),
          guide: await text(kept, 'docs/guide.md'),
          unreadable: await exists(kept, 'docs/unreadable.md'),
          mine: await text(dir, 'docs/mine.md'),
          link: await readlink(path.join(dir, 'docs', 'link')).catch(
            () => null,
          ),
        }).toEqual({
          outcome: 'done',
          notes: 'my notes\n',
          guide: 'my guide\n',
          unreadable: true,
          mine: 'mine\n',
          link: 'mine.md',
        });
        expect(await exists(kept, 'docs/same.md')).toBe(false);
        const status = '?? docs/link\n?? docs/mine.md';
        expect(git(dir, ['status', '--porcelain'])).toBe(status);
        const names = await siblings(dir);
        expect(await repair()).toBe('done');
        expect(await siblings(dir)).toEqual(names);
        expect(git(dir, ['status', '--porcelain'])).toBe(status);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a failure after the files were moved back leaves them in the root',
      async () => {
        git(rulesRepo, ['checkout', '-q', '-b', 'plain/broken-config']);
        await rm(path.join(rulesRepo, 'canopy.json'));
        await put(rulesRepo, { 'canopy.json/keep': '' });
        git(rulesRepo, ['add', '-A']);
        git(rulesRepo, ['commit', '-q', '-m', 'a folder']);
        git(rulesRepo, ['checkout', '-q', 'main']);
        const dir = await plainRoot('broken-config', {
          'mine.md': 'mine\n',
          'repos/api/work.txt': 'work\n',
        });
        for (const run of ['first', 'second'])
          expect({
            run,
            outcome: await repair(),
            mine: await text(dir, 'mine.md'),
            work: await text(dir, 'repos/api/work.txt'),
          }).toEqual({
            run,
            outcome: 'refused',
            mine: 'mine\n',
            work: 'work\n',
          });
        expect(await siblings(dir)).toEqual([path.basename(dir)]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "a folder that can't be moved stops the conversion before any file moves",
      async () => {
        const dir = await plainRoot('locked-folder', { 'mine.md': 'mine\n' });
        const locked = path.join(dir, 'zz-locked');
        await mkdir(locked);
        await chmod(locked, 0o555);
        expect({
          outcome: await repair(),
          mine: await text(dir, 'mine.md'),
          member: await text(dir, 'repos/api/README.md'),
        }).toEqual({ outcome: 'refused', mine: 'mine\n', member: 'base\n' });
        expect(await siblings(dir)).toEqual([path.basename(dir)]);
        await chmod(locked, 0o755);
        expect(await repair()).toBe('done');
        expect(await text(dir, 'mine.md')).toBe('mine\n');
        expect(git(dir, ['branch', '--show-current'])).toBe(
          'plain/locked-folder',
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a run stopped before the checkout was made: the next one brings the whole root back',
      async () => {
        const dir = await plainRoot('stopped-early', { 'mine.md': 'mine\n' });
        const leftover = beside(dir, 'root-repair');
        await rename(dir, leftover);
        await age(leftover);
        expect({
          outcome: await repair(),
          mine: await text(dir, 'mine.md'),
          member: await text(dir, 'repos/api/README.md'),
        }).toEqual({ outcome: 'done', mine: 'mine\n', member: 'base\n' });
        expect(git(dir, ['branch', '--show-current'])).toBe(
          'plain/stopped-early',
        );
        expect(await siblings(dir)).toEqual([path.basename(dir)]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a run stopped while moving files back: the next one moves the rest, and keeps a repository made since apart',
      async () => {
        const dir = await plainRoot('stopped-late', {});
        expect(await repair()).toBe('done');
        const leftover = beside(dir, 'root-repair');
        await put(leftover, {
          'earlier.md': 'earlier\n',
          'repos/api/.git': 'gitdir: elsewhere\n',
          'repos/api/work.txt': 'work\n',
        });
        await age(leftover);
        await put(beside(dir, 'root-converting'), { 'later.md': 'later\n' });
        expect({
          outcome: await repair(),
          earlier: await text(dir, 'earlier.md'),
          later: await text(dir, 'later.md'),
          work: await text(beside(dir, 'root-kept'), 'repos/api/work.txt'),
        }).toEqual({
          outcome: 'done',
          earlier: 'earlier\n',
          later: 'later\n',
          work: 'work\n',
        });
        expect(
          git(path.join(dir, 'repos', 'api'), ['status', '--porcelain']),
        ).toBe('');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a leftover beside a plain root in use again: its files come back, and never over newer ones',
      async () => {
        const dir = await plainRoot('stopped-then-used', {
          'journal.md': 'newer\n',
        });
        const leftover = beside(dir, 'root-repair');
        await put(leftover, {
          'only.md': 'only copy\n',
          'journal.md': 'older\n',
        });
        await age(leftover);
        expect({
          outcome: await repair(),
          only: await text(dir, 'only.md'),
          newer: await text(dir, 'journal.md'),
          older: await text(beside(dir, 'root-kept'), 'journal.md'),
        }).toEqual({
          outcome: 'done',
          only: 'only copy\n',
          newer: 'newer\n',
          older: 'older\n',
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a leftover changed minutes ago may be in use by the daemon, so nothing is touched',
      async () => {
        const dir = await plainRoot('in-use', { 'mine.md': 'mine\n' });
        const leftover = beside(dir, 'root-repair');
        await put(leftover, { 'only.md': 'only copy\n' });
        expect({
          outcome: await repair(),
          only: await text(leftover, 'only.md'),
          mine: await text(dir, 'mine.md'),
          checkout: await exists(dir, '.git'),
        }).toEqual({
          outcome: 'refused',
          only: 'only copy\n',
          mine: 'mine\n',
          checkout: false,
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an unedited plain root converts, leaves nothing behind, and a second run changes nothing',
      async () => {
        const dir = await plainRoot('unedited', {
          ...COMMITTED,
          'repos/api/work.txt': 'work\n',
        });
        await symlink('CLAUDE.md', path.join(dir, 'AGENTS.md'));
        for (const run of ['first', 'second']) {
          expect({ run, outcome: await repair() }).toEqual({
            run,
            outcome: 'done',
          });
          expect(await siblings(dir)).toEqual([path.basename(dir)]);
          expect(git(dir, ['branch', '--show-current'])).toBe('plain/unedited');
          expect(git(dir, ['status', '--porcelain'])).toBe('');
          expect(
            git(path.join(dir, 'repos', 'api'), ['status', '--porcelain']),
          ).toBe('?? work.txt');
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "Canopy's own default instructions in a plain root give way to the project's",
      async () => {
        const dir = await plainRoot('default-text', {
          'CLAUDE.md': getDefaultWorkspaceClaudeMd('Stack'),
        });
        await symlink('CLAUDE.md', path.join(dir, 'AGENTS.md'));
        expect(await repair()).toBe('done');
        expect(await siblings(dir)).toEqual([path.basename(dir)]);
        expect(await text(dir, 'AGENTS.md')).toBe(COMMITTED['CLAUDE.md']);
        expect(git(dir, ['status', '--porcelain'])).toBe('');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "a checkout that can't be made leaves the plain root as it was",
      async () => {
        git(rulesRepo, [
          'worktree',
          'add',
          '-q',
          '-b',
          'plain/taken',
          path.join(root, 'taken'),
        ]);
        const dir = await plainRoot('taken', { 'mine.md': 'mine\n' });
        const names = (await readdir(dir)).sort();
        expect(await repair()).toBe('refused');
        expect((await readdir(dir)).sort()).toEqual(names);
        expect(await text(dir, 'mine.md')).toBe('mine\n');
        expect(await siblings(dir)).toEqual([path.basename(dir)]);
      },
      TEST_TIMEOUT_MS,
    );
  });
});
