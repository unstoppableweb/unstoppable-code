import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
import { registerArchivedWorkEntriesDaemonSuite } from './archived-work-entries-daemon-suite';
import { registerArchiveWritesDaemonRouteSuite } from './archive-writes-daemon-route-suite';
import { registerWorkspaceCompositionRefusalDaemonSuite } from './workspace-composition-refusal-daemon-suite';
import { registerActivityOutputPollingIpcSuite } from './activity-output-polling-ipc-suite';
import { registerIpcReplyLimitSuite } from './ipc-reply-limit-suite';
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

jest.mock('../lib/window-send', () => ({
  __esModule: true,
  sendToWindow: (): number => 0,
  sendToAllWindows: (): void => undefined,
}));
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

describe('CAN-9912 archived-containers list, list-changes and read-change-diff route to core-daemon', () => {
  type IpcHandler = (event: unknown, request: unknown) => Promise<unknown>;
  const PROJECT = 'archived-route-project';
  const ARCHIVE_ID = 'archived-route-v2';

  let dataDir: string;
  let previousDataDir: string | undefined;
  let handlers: Map<string, IpcHandler>;
  let sent: Array<{ op: string; params: Record<string, unknown> }>;
  let advertisedOps: Set<string>;
  let latched: boolean;
  let localListChangesCalls: number;
  let localReadDiffCalls: number;

  const windowEvent = { sender: { id: 101 } };
  const bridgeEvent = { sender: { id: 202 } };

  beforeEach(async () => {
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'archived-route-')));
    previousDataDir = process.env['CANOPY_DATA_DIR'];
    process.env['CANOPY_DATA_DIR'] = dataDir;
    handlers = new Map();
    sent = [];
    advertisedOps = new Set([
      'core.archive.container.summaries.list',
      'core.archive.container.changes.list',
      'core.archive.container.changeDiff.read',
    ]);
    latched = false;
    localListChangesCalls = 0;
    localReadDiffCalls = 0;

    await jest.isolateModulesAsync(async () => {
      jest.doMock('../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: IpcHandler): void => {
          handlers.set(channel, handler);
        },
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: () => undefined;
          noteFallback: () => undefined;
        } => ({
          isLatched: (): boolean => latched,
          setConsumerEnabled: (): undefined => undefined,
          noteFallback: (): undefined => undefined,
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'desktop-auth' }),
        getElectronDaemonConnections: (): {
          get: () => Promise<{
            client: {
              signal: AbortSignal;
              manifest: { has: (_kind: string, op: string) => boolean };
              query: (
                op: string,
                params: Record<string, unknown>,
              ) => Promise<unknown>;
            };
          }>;
        } => ({
          get: (): Promise<{
            client: {
              signal: AbortSignal;
              manifest: { has: (_kind: string, op: string) => boolean };
              query: (
                op: string,
                params: Record<string, unknown>,
              ) => Promise<unknown>;
            };
          }> =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: {
                  has: (_kind: string, op: string): boolean =>
                    advertisedOps.has(op),
                },
                query: (
                  op: string,
                  params: Record<string, unknown>,
                ): Promise<unknown> => {
                  sent.push({ op, params });
                  if (op === 'core.archive.container.summaries.list') {
                    return Promise.resolve({
                      workspaceId: PROJECT,
                      containers: [
                        {
                          version: 1,
                          kind: 'work-entry',
                          id: ARCHIVE_ID,
                          projectId: PROJECT,
                          name: 'from-daemon',
                          createdAt: '2026-12-01T00:00:00.000Z',
                          archivedAt: '2026-12-01T00:00:00.000Z',
                          retentionDays: 30,
                          expiresAt: '2099-01-01T00:00:00.000Z',
                          chatCount: 0,
                          archivedChatCount: 0,
                          executionCount: 0,
                        },
                      ],
                      expiredIds: [],
                    });
                  }
                  if (op === 'core.archive.container.changes.list') {
                    return Promise.resolve({
                      workspaceId: PROJECT,
                      archiveId: ARCHIVE_ID,
                      files: [
                        {
                          path: 'src/app.ts',
                          status: 'modified',
                          insertions: 3,
                          deletions: 1,
                          repoId: '__single_repo__',
                          repoName: 'app',
                        },
                      ],
                      totalCount: 1,
                      nextCursor: null,
                      truncated: false,
                    });
                  }
                  if (op === 'core.archive.container.changeDiff.read') {
                    return Promise.resolve({
                      workspaceId: PROJECT,
                      archiveId: ARCHIVE_ID,
                      oldValue: 'old\n',
                      newValue: 'new\n',
                      filePath: 'src/app.ts',
                      source: 'combined',
                      truncated: false,
                      binary: false,
                    });
                  }
                  return Promise.reject(new Error(`Unexpected op ${op}`));
                },
              },
            }),
        }),
      }));
      jest.doMock('../cost-index/lifecycle', () => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../cost-index/lifecycle',
        ),
        readRetainedEntryCost: (): Promise<{ observedCostUsd: number }> =>
          Promise.resolve({ observedCostUsd: 1.25 }),
      }));
      jest.doMock('../lib/archived-container-git', () => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../lib/archived-container-git',
        ),
        getArchivedContainerChangesService: (): {
          listChanges: () => Promise<Record<string, unknown>>;
          readChangeDiff: () => Promise<Record<string, unknown>>;
        } => ({
          listChanges: (): Promise<Record<string, unknown>> => {
            localListChangesCalls += 1;
            return Promise.resolve({
              files: [],
              totalCount: 0,
              nextCursor: null,
              truncated: false,
            });
          },
          readChangeDiff: (): Promise<Record<string, unknown>> => {
            localReadDiffCalls += 1;
            return Promise.resolve({
              oldValue: 'local-old',
              newValue: 'local-new',
              filePath: 'src/app.ts',
              source: 'combined',
              truncated: false,
              binary: false,
            });
          },
        }),
      }));
      const { registerArchivedContainerHandlers } =
        await import('../ipc/archived-containers');
      const { LOCAL_DESKTOP_AUTHORITY_ID } =
        await import('../canopy-runtime/desktop-runtime-identity');
      registerArchivedContainerHandlers({
        dispatcher: {
          instruction: () => Promise.reject(new Error('unused')),
        },
        resolveCaller: (event) => {
          const senderId = (event as { sender?: { id?: number } }).sender?.id;
          return {
            principalId:
              senderId === 202 ? 'remote-device:ctrl-1' : 'local-desktop-user',
            clientInstanceId:
              senderId === 202
                ? 'remote-control-bridge:1'
                : 'electron-web-contents:101',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: [],
          };
        },
      });
    });
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env['CANOPY_DATA_DIR'];
    else process.env['CANOPY_DATA_DIR'] = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('routes local desktop windows for list, list-changes and read-change-diff to core-daemon and fails closed when latched', async () => {
    const listHandler = handlers.get('archived-containers:list');
    const changesHandler = handlers.get('archived-containers:list-changes');
    const diffHandler = handlers.get('archived-containers:read-change-diff');
    if (!listHandler || !changesHandler || !diffHandler) {
      throw new Error('Expected archived container IPC handlers to register');
    }

    const listed = await listHandler(windowEvent, { projectId: PROJECT });
    expect(listed).toEqual([
      expect.objectContaining({
        id: ARCHIVE_ID,
        name: 'from-daemon',
        observedCostUsd: 1.25,
      }),
    ]);

    const changes = await changesHandler(windowEvent, {
      projectId: PROJECT,
      containerId: ARCHIVE_ID,
    });
    expect(changes).toMatchObject({
      totalCount: 1,
      files: [expect.objectContaining({ path: 'src/app.ts' })],
    });

    const diff = await diffHandler(windowEvent, {
      projectId: PROJECT,
      containerId: ARCHIVE_ID,
      repoId: '__single_repo__',
      filePath: 'src/app.ts',
    });
    expect(diff).toMatchObject({
      oldValue: 'old\n',
      newValue: 'new\n',
      filePath: 'src/app.ts',
    });

    expect(sent.map((entry) => entry.op)).toEqual([
      'core.archive.container.summaries.list',
      'core.archive.container.changes.list',
      'core.archive.container.changeDiff.read',
    ]);
    expect(localListChangesCalls).toBe(0);
    expect(localReadDiffCalls).toBe(0);

    // Latched daemon fails closed with zero in-process fallback.
    latched = true;
    await expect(
      listHandler(windowEvent, { projectId: PROJECT }),
    ).rejects.toThrow(/background service is unavailable/i);
    await expect(
      changesHandler(windowEvent, {
        projectId: PROJECT,
        containerId: ARCHIVE_ID,
      }),
    ).rejects.toThrow(/background service is unavailable/i);
    await expect(
      diffHandler(windowEvent, {
        projectId: PROJECT,
        containerId: ARCHIVE_ID,
        repoId: '__single_repo__',
        filePath: 'src/app.ts',
      }),
    ).rejects.toThrow(/background service is unavailable/i);
    expect(localListChangesCalls).toBe(0);
    expect(localReadDiffCalls).toBe(0);

    // Remote Control bridge stays in-process even while daemon is latched.
    await expect(
      changesHandler(bridgeEvent, {
        projectId: PROJECT,
        containerId: ARCHIVE_ID,
      }),
    ).resolves.toMatchObject({ totalCount: 0 });
    expect(localListChangesCalls).toBe(1);
  });
});

// CAN-9912: work-entries:list-archived, main's and the daemon's overview.
registerArchivedWorkEntriesDaemonSuite();
// CAN-9912: daemon-archive-write-route client (update/restore, unwired until #14621).
registerArchiveWritesDaemonRouteSuite();
registerWorkspaceCompositionRefusalDaemonSuite();
// CAN-9912: activity:start-output-polling and activity:stop-output-polling on core-daemon.
registerActivityOutputPollingIpcSuite();
registerIpcReplyLimitSuite();
