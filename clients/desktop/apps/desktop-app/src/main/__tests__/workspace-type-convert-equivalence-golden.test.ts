import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// CAN-9912: the conversion to single-repo has two deciders. Electron main
// converts in process when the daemon is not selected, for keyed dispatcher
// calls and on every fallback before the send; the daemon's W5 host converts
// the local window's own conversion. Both must write the same manifest, and
// the daemon's decision must not land over a worktree another process
// records while it decides.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5CommitLogHost } from '@canopy/core-runtime/node/w5/commit-log-host';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { applyW5SingleRepoConversion } from '@canopy/core-runtime/node/w5/workspace-metadata/manifest-edit';
import {
  createW5HostedTypeConvertModule,
  DAEMON_TYPE_CONVERT_PEER_GRANT,
} from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert-module';
import { startW5TestCommitLogHost } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';

jest.mock('../lib/window-send', () => ({ sendToWindow: (): number => 0 }));
// CAN-9912: the reference repository owner is the daemon's; main's client
// sends nothing here.
jest.mock('../lib/workspace-reference-repo', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../lib/workspace-reference-repo',
  ),
  requestRefresh: jest.fn(),
  startReferenceRepoStatusEvents: jest.fn(),
}));
jest.mock('../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.setTimeout(30_000);

import { convertWorkspaceType } from '../lib/workspace-type-conversion';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../lib/workspace-registry';

let root: string;

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
}
function json(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}
/** The manifest as written: JSON drops keys whose value is `undefined`. */
function asWritten(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}
/** A source repository whose `canopy.json` lists one repository. */
function sourceRepository(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  git(path, ['init', '-qb', 'main']);
  git(path, ['config', 'user.name', 'Golden']);
  git(path, ['config', 'user.email', 'golden@example.com']);
  json(join(path, 'canopy.json'), {
    version: 1,
    repos: [{ id: 'api', name: 'API', url: 'https://example.com/api.git' }],
  });
  git(path, ['add', '.']);
  git(path, ['commit', '-qm', 'initial']);
  return path;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'type-convert-golden-')));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Electron main's and the daemon's conversion to single-repo write the same manifest (CAN-9912)", () => {
  let data: string;
  let saved: NodeJS.ProcessEnv;
  let closeW5Store: (() => Promise<void>) | undefined;

  // Each fixture is a stored multi-repo manifest; `sourceRepoPath` is added.
  const FIXTURES: Record<string, Record<string, unknown>> = {
    minimal: {
      version: 1,
      type: 'multi-repo',
      repos: [{ id: 'api', name: 'API', repoPath: '/repos/api' }],
    },
    // Every field the conversion keeps, rewrites or clears.
    configured: {
      version: 1,
      type: 'multi-repo',
      repos: [
        { id: 'api', name: 'API', repoPath: '/repos/api' },
        { id: 'web', name: 'Web', repoPath: '/repos/web' },
      ],
      itemSortMode: 'last-updated',
      // Stored as every plugin-defaults save writes it. A stored shape the
      // save would not write (missing `pluginRefs`/`skillRefs`) is rewritten
      // normalized by main's conversion and kept as stored by the daemon's:
      // equal once read, but not the same bytes (a tracked follow-up).
      defaultPluginSelections: {
        collectionIds: ['pack'],
        pluginRefs: [],
        skillRefs: [],
      },
      disabledGlobalPluginSelections: { collectionIds: ['global'] },
      scripts: { setup: 'make setup', launch: 'make run' },
      hooks: { worktree_created: [{ type: 'chat', prompt: 'p' }] },
      suppressedRepoIds: ['web'],
      alwaysShow: true,
      archiveRetentionDays: 7,
      autoArchiveDays: 3,
      autoArchiveDeleteBranch: true,
      startPage: { kind: 'url', url: 'https://example.com' },
      privateMemory: true,
    },
    // Legacy script fields and a sort mode the converted project drops.
    legacy: {
      version: 1,
      type: 'multi-repo',
      repos: [{ id: 'api', name: 'API', repoPath: '/repos/api' }],
      itemSortMode: 'manual',
      setupScript: 'make setup',
      teardownScript: 'make clean',
    },
  };
  const ids = Object.keys(FIXTURES);
  const sources = new Map<string, string>();

  function registerIndex(): void {
    json(join(data, 'workspaces/index.json'), {
      version: 1,
      workspaces: ids.map((id, order) => ({
        id,
        name: id,
        type: 'multi-repo',
        color: '#000',
        collapsed: false,
        order,
      })),
    });
    resetWorkspaceRegistry();
    registerWorkspaceTypes(
      new Map(ids.map((id) => [id, 'multi-repo' as const])),
    );
  }

  beforeAll(async () => {
    data = join(root, 'data');
    saved = { ...process.env };
    process.env.CANOPY_DATA_DIR = data;
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_DIR;
    delete process.env.GIT_INDEX_FILE;
    for (const id of ids) {
      const source = sourceRepository(`${id}-source`);
      sources.set(id, source);
      json(join(data, 'workspaces', id, 'workspace.json'), {
        ...FIXTURES[id],
        sourceRepoPath: source,
      });
      json(join(data, 'workspaces', id, 'worktrees.json'), {
        version: 2,
        worktrees: [],
      });
    }
    registerIndex();
    closeW5Store = await installRoutedW5GoldenStore();
  });
  afterAll(async () => {
    await closeW5Store?.();
    await settleDetachedWork();
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it.each(ids)(
    'the %s project converts to the manifest the daemon would write',
    async (id) => {
      const manifestPath = join(data, 'workspaces', id, 'workspace.json');
      const stored = readJson(manifestPath);
      const source = sources.get(id) as string;

      await convertWorkspaceType({
        workspaceId: id,
        targetType: 'single-repo',
        source: 'workspace_settings',
      });

      const main = readJson(manifestPath);
      expect(main).toMatchObject({ type: 'single-repo', repoPath: source });
      // The daemon resolves the same main checkout as its reference path.
      expect(asWritten(applyW5SingleRepoConversion(stored, source))).toEqual(
        main,
      );
    },
  );
});

describe("the daemon's conversion to single-repo is refused when a worktree lands during its decision (CAN-9912)", () => {
  const TYPE_CONVERT = 'core.workspace.type.convert';
  const CREATED_AT = '2026-12-01T00:00:00.000Z';
  let records: string;
  let host: W5CommitLogHost;
  /** Runs once, just before the next decision reaches the commit worker. */
  let beforeNextCommit: (() => void) | undefined;
  let convert: (workspaceId: string) => Promise<unknown>;

  const at = (...parts: string[]): string => join(records, ...parts);
  const indexType = (workspaceId: string): unknown =>
    (
      readJson(at('index.json')) as {
        workspaces: { id: string; type: string }[];
      }
    ).workspaces.find(({ id }) => id === workspaceId)?.type;

  beforeAll(() => {
    records = join(root, 'daemon', 'workspaces');
    const ids = ['plain', 'raced'];
    json(at('index.json'), {
      version: 1,
      workspaces: ids.map((id, order) => ({
        id,
        name: id,
        type: 'multi-repo',
        color: '#000',
        collapsed: false,
        order,
      })),
    });
    for (const id of ids) {
      json(at(id, 'workspace.json'), {
        version: 1,
        type: 'multi-repo',
        sourceRepoPath: join(root, `${id}-daemon-source`),
        repos: [{ id: 'api', name: 'API', repoPath: '/repos/api' }],
      });
      json(at(id, 'worktrees.json'), { version: 2, worktrees: [] });
    }
    host = startW5TestCommitLogHost({
      root: records,
      logDirectory: join(root, 'daemon', 'w5'),
    });
    // The daemon's own host, with a hook just before each final decision.
    const port = new Proxy(host, {
      get(target, property): unknown {
        if (property === 'commit')
          return (request: Parameters<W5CommitLogHost['commit']>[0]) => {
            const before = beforeNextCommit;
            beforeNextCommit = undefined;
            before?.();
            return target.commit(request);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as W5CommitLogHostPort;
    const canopyJson = new Map<string, Record<string, unknown>>();
    const module = createW5HostedTypeConvertModule({
      host: port,
      pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
      typeConversion: {
        resolveReferenceRepoPath: (sourceRepoPath) =>
          Promise.resolve(sourceRepoPath),
        canopyJson: {
          read: (repoPath) =>
            Promise.resolve(
              canopyJson.get(repoPath) ?? { version: 1, repos: [] },
            ),
          write: (repoPath, file) => {
            canopyJson.set(repoPath, file);
            return Promise.resolve();
          },
        },
      },
    });
    const handler = module.handlers.instructions[TYPE_CONVERT];
    if (!handler) throw new Error('The conversion is not served');
    let key = 0;
    convert = (workspaceId): Promise<unknown> => {
      key += 1;
      return Promise.resolve(
        handler(
          {
            workspaceId,
            targetKind: 'single_repo',
            _meta: { idempotencyKey: `golden-${key}` },
          },
          {
            caller: {
              principalId: 'local-user',
              clientInstanceId: 'electron-main:workspace-type-convert',
              authorityId: 'golden-authority',
              interfaceKind: 'desktop',
              grants: ['core.workspace.write', DAEMON_TYPE_CONVERT_PEER_GRANT],
            },
            metadata: { idempotencyKey: `golden-${key}` },
            signal: new AbortController().signal,
          } as never,
        ),
      );
    };
  });
  afterAll(async () => {
    await host?.shutdown();
  });

  it('converts a project with no worktrees', async () => {
    await expect(convert('plain')).resolves.toMatchObject({
      workspaceId: 'plain',
    });
    expect(indexType('plain')).toBe('single-repo');
    expect(readJson(at('plain', 'workspace.json')).type).toBe('single-repo');
  });

  it("refuses the decision when another process records a worktree after the daemon's last check", async () => {
    const listPath = at('raced', 'worktrees.json');
    const row = {
      uuid: deriveWorktreeUuid('raced', 'task', CREATED_AT),
      displayName: 'task',
      branchName: 'task',
      createdAt: CREATED_AT,
    };
    // As Electron main's creation does, under its own list lock only: after
    // the daemon re-read the list inside its commit, before the decision.
    beforeNextCommit = (): void =>
      writeFileSync(listPath, JSON.stringify({ version: 2, worktrees: [row] }));

    await expect(convert('raced')).rejects.toThrow();

    expect(beforeNextCommit).toBeUndefined();
    expect(indexType('raced')).toBe('multi-repo');
    expect(readJson(at('raced', 'workspace.json')).type).toBe('multi-repo');
    expect(readJson(listPath)).toEqual({ version: 2, worktrees: [row] });
  });
});
