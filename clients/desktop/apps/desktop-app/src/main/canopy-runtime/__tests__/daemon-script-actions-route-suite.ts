import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CORE_SCRIPT_ACTIONS_GRANTS,
  CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
  type CoreScriptActionsEventsItem,
} from '@canopy/protocol/canopy-core';
import {
  SCRIPT_ACTIONS_CHANNELS,
  type ScriptAction,
  type ScriptActionsAddReceipt,
  type ScriptActionsSnapshot,
} from '@canopy/protocol/script-actions';
import type * as CoreClient from '@canopy/core-client';
import type * as CoreClientOutcome from '@canopy/core-client/outcome';
import type * as ScriptActionsLifecycle from '@canopy/core-runtime/node/workspace/script-actions-lifecycle';
import type * as ScriptActionsIpc from '../../ipc/script-actions';
import type * as RelayDefinitionsModule from '../renderer-relay/definitions';

type Operation = 'list' | 'review' | 'repositoryAdded' | 'receipt';
type Frame =
  | { kind: 'item'; item: CoreScriptActionsEventsItem }
  | { kind: 'end' };

const CONTEXT = { projectId: 'project', worktreeId: 'worktree' };
const action = (
  id: string,
  kind: ScriptAction['kind'],
  source: ScriptAction['source'],
): ScriptAction => ({
  id,
  kind,
  name: 'deploy',
  command: 'deploy --token=SECRET',
  multiline: false,
  repoId: null,
  repoName: null,
  packagePath: null,
  target: { kind: 'selected-repository' },
  source,
  revision: 'revision',
  status: 'pending',
  shortcut: null,
  pinned: false,
});
const ALIAS = JSON.stringify(['alias', '.bashrc', 'deploy']);
const SCRIPT = JSON.stringify(['detected', '', 'package.json', 'deploy']);
const SNAPSHOT: ScriptActionsSnapshot = {
  actions: [
    action(ALIAS, 'alias', {
      kind: 'shell-alias',
      file: '~/.bashrc',
      entry: 'deploy',
      line: 1,
    }),
    action(SCRIPT, 'detected', {
      kind: 'package-json',
      file: 'package.json',
      entry: 'deploy',
      line: 4,
    }),
  ],
  pendingCount: 2,
  shellAliasScanEnabled: true,
  scanStatus: 'complete',
  scannedAt: '2026-12-18T16:00:00.000Z',
  diagnostics: ['~/.bashrc', 'package.json'].map((source) => ({
    source,
    code: 'truncated',
    message: 'Too many entries.',
  })),
};
const REQUESTS = {
  list: { ...CONTEXT, includeDismissed: true },
  rescan: CONTEXT,
  review: {
    ...CONTEXT,
    entries: [{ id: SCRIPT, revision: 'revision' }],
    decision: 'approve',
  },
  setShortcut: { ...CONTEXT, id: SCRIPT, accelerator: 'Alt+D' },
  setPinned: { ...CONTEXT, id: SCRIPT, pinned: true },
  enableShellAliasScan: CONTEXT,
  receipt: { ...CONTEXT, operationId: 'add' },
};
const receipt = (
  fields: Partial<ScriptActionsAddReceipt> = {},
): { receipt: ScriptActionsAddReceipt } => ({
  receipt: {
    projectId: 'project',
    worktreeId: null,
    operationId: 'add',
    repoIds: ['repo'],
    status: 'complete',
    pendingCount: 2,
    completedAt: '2026-12-18T16:00:01.000Z',
    ...fields,
  },
});
const CODES = {
  invalid_payload: 'core.scriptActions.invalidPayload',
  invalid_target: 'core.scriptActions.invalidTarget',
  not_found: 'core.scriptActions.notFound',
  stale_revision: 'core.scriptActions.staleRevision',
  approval_required: 'core.scriptActions.approvalRequired',
  shortcut_conflict: 'core.scriptActions.shortcutConflict',
  storage_error: 'core.scriptActions.storageError',
  mixed_stores: 'core.scriptActions.mixedStores',
  unsupported: 'core.scriptActions.unsupported',
} as const;

export interface FakeDaemonHost {
  latched: boolean;
  connect: jest.Mock<
    Promise<unknown>,
    [caller: object, signal: AbortSignal, options?: { replacing: object[] }]
  >;
  adoptOwner: jest.Mock<Promise<void>, []>;
  leaseListeners: Set<() => void>;
}
export const daemonHost = (session: () => object): FakeDaemonHost => ({
  latched: false,
  connect: jest.fn<
    ReturnType<FakeDaemonHost['connect']>,
    Parameters<FakeDaemonHost['connect']>
  >(() => Promise.resolve(session())),
  adoptOwner: jest.fn(() => Promise.resolve()),
  leaseListeners: new Set(),
});
export function daemonSession(
  client: object,
  offers = (): boolean => true,
): { signal: AbortSignal; close: jest.Mock } {
  const { signal } = new AbortController();
  const close = jest.fn(() => Promise.resolve());
  return Object.assign(
    { signal, close },
    { client: { ...client, signal, manifest: { has: offers } } },
  );
}
export function mockDaemonModules(
  host: () => FakeDaemonHost,
  others: Record<string, () => object>,
): () => void {
  const mocks: Record<string, () => object> = {
    '../electron-daemon-access': () => ({
      getElectronDaemonFilesContext: () =>
        Promise.resolve({ authorityId: 'desktop', canonicalDataRoot: 'root' }),
      getElectronDaemonConnections: () => ({
        get: (...args: Parameters<FakeDaemonHost['connect']>) =>
          host().connect(...args),
      }),
      isAdmittedAnotherBuildDaemon: () => false,
      onElectronDaemonLeaseActive: (listener: () => void) => {
        const { leaseListeners } = host();
        leaseListeners.add(listener);
        return (): boolean => leaseListeners.delete(listener);
      },
    }),
    '../electron-daemon-health': () => ({
      getElectronDaemonHealth: () => ({
        isLatched: () => host().latched,
        setConsumerEnabled: () => undefined,
        noteFallback: () => undefined,
      }),
    }),
    '../electron-daemon-owner': () => ({
      getDaemonOwnerSession: () => host().adoptOwner(),
    }),
    '../../lib/paths': () => ({
      ...jest.requireActual<object>('../../lib/paths'),
      getDataDir: () => 'root',
      isSameDataRoot: () => Promise.resolve(true),
    }),
    ...others,
  };
  jest.resetModules();
  for (const [path, factory] of Object.entries(mocks))
    jest.doMock(path, factory);
  return () => {
    for (const path of Object.keys(mocks)) jest.dontMock(path);
    jest.resetModules();
  };
}

export function registerDaemonScriptActionsRouteGolden(): void {
  describe('project scripts', () => {
    const daemon = jest.fn<
      Promise<unknown>,
      [method: string, params: Record<string, unknown>]
    >();
    let queued: Partial<Record<Operation, unknown[]>>;
    let service: FakeDaemonHost;
    let shell: { name: string; ready: Promise<void> };
    let frames: ((frame: Frame) => void)[];
    let pushed: unknown[][];
    let handlers: Map<string, (event: object, input: unknown) => unknown>;
    let readWorkspace: jest.Mock<Promise<unknown>, [method: string]>;
    let stop: unknown;

    const mocks: Record<string, () => object> = {
      '../../lib/window-send': () => ({
        sendToAllWindows: (...args: unknown[]) => pushed.push(args),
      }),
      '../../ipc/register': () => ({
        registerIpcHandler: (channel: string, handler: () => unknown) =>
          handlers.set(channel, handler),
      }),
      '../../terminal/worker-terminal': () => ({
        workerTerminal: {
          prewarmShell: () => shell.ready,
          defaultShellBasename: () => shell.name,
        },
      }),
    };
    let restore: () => void;
    let app: typeof CoreClient &
      typeof CoreClientOutcome &
      typeof ScriptActionsLifecycle &
      typeof ScriptActionsIpc;

    beforeAll(async () => {
      restore = mockDaemonModules(() => service, mocks);
      app = {
        ...(await import('@canopy/core-client')),
        ...(await import('@canopy/core-client/outcome')),
        ...(await import('@canopy/core-runtime/node/workspace/script-actions-lifecycle')),
        ...(await import('../../ipc/script-actions')),
      };
    });
    afterAll(() => restore());

    const session = (offers?: () => boolean): object =>
      daemonSession(
        {
          query: daemon,
          instruction: daemon,
          openStream: () =>
            Promise.resolve({
              onFrame: (listener: (frame: Frame) => void) => {
                frames.push(listener);
                return (): void => undefined;
              },
              close: () => undefined,
            }),
        },
        offers,
      );
    const settle = (ms = 0): Promise<void> => jest.advanceTimersByTimeAsync(ms);
    const renewLease = (): void =>
      service.leaseListeners.forEach((renew) => renew());

    beforeEach(async () => {
      jest.useFakeTimers();
      queued = {};
      service = daemonHost(() => session());
      shell = { name: 'fish', ready: Promise.resolve() };
      frames = [];
      pushed = [];
      handlers = new Map();
      readWorkspace = jest.fn((method: string) =>
        Promise.resolve(
          method === 'core.workspace.get'
            ? { kind: 'git' }
            : { workspaceId: 'project' },
        ),
      );
      daemon.mockReset().mockImplementation((method) => {
        const name = method.replace('core.scriptActions.', '');
        const next = Object.entries(queued)
          .find(([operation]) => operation === name)?.[1]
          .shift();
        if (next !== undefined)
          return next instanceof Error
            ? Promise.reject(next)
            : Promise.resolve(next);
        if (name === 'receipt')
          return Promise.resolve(receipt({ status: 'scanning' }));
        return Promise.resolve(
          name === 'repositoryAdded' || name === 'targetClosed' ? {} : SNAPSHOT,
        );
      });
      stop = Reflect.apply(app.registerScriptActionsHandlers, undefined, [
        { query: readWorkspace },
        (event: {
          paired: boolean;
        }): { principalId: string; clientInstanceId: string } => ({
          principalId: event.paired ? 'remote-device:laptop' : 'local',
          clientInstanceId: 'window',
        }),
      ]);
      await settle();
    });
    afterEach(async () => {
      if (typeof stop !== 'function') throw new Error('Not registered.');
      await Reflect.apply(stop, undefined, []);
      jest.useRealTimers();
    });

    const call = (
      name: keyof typeof REQUESTS,
      input: object = REQUESTS[name],
      paired = false,
    ): Promise<unknown> =>
      Promise.resolve(
        handlers.get(SCRIPT_ACTIONS_CHANNELS[name])?.({ paired }, input),
      );
    const failed = (code: string): object => ({ ok: false, error: { code } });
    const sent = (name: string): Record<string, unknown>[] =>
      daemon.mock.calls
        .filter(([method]) => method === `core.scriptActions.${name}`)
        .map(([, params]) => params);
    const refusal = (
      code: (typeof CODES)[keyof typeof CODES] | undefined,
      fields: Partial<
        ConstructorParameters<typeof app.CanopyClientError>[0]
      > = {},
    ): Error =>
      app.markCanopyAnswer(
        new app.CanopyClientError({
          kind: 'conflict',
          code,
          message: 'refused',
          retry: { kind: 'never' },
          ...fields,
        }),
      );

    it('are read and changed through the background service, for the shell the terminal uses', async () => {
      queued.receipt = [receipt()];
      for (const [name, request] of Object.entries(REQUESTS)) {
        const isReceipt = name === 'receipt';
        const handler = handlers.get(
          Object.entries(SCRIPT_ACTIONS_CHANNELS).find(
            ([key]) => key === name,
          )?.[1] ?? '',
        );
        expect(
          await handler?.({ paired: false }, { ...request, shell: 'cmd' }),
        ).toEqual({
          ok: true,
          value: isReceipt ? receipt().receipt : SNAPSHOT,
        });
        expect(sent(name)).toEqual([
          { ...request, ...(!isReceipt && { shell: 'fish' }) },
        ]);
      }
      app.notifyScriptActionsTargetClosed(CONTEXT);
      await settle();
      expect(sent('targetClosed')).toEqual([CONTEXT]);
      for (const [name, expected] of [
        ['pwsh.exe', 'powershell'],
        ['CMD.EXE', 'cmd'],
      ] as const) {
        shell.name = name;
        await call('rescan');
        expect(sent('rescan').at(-1)).toMatchObject({ shell: expected });
      }
      daemon.mockClear();
      shell.name = 'nu';
      expect(await call('list')).toMatchObject(failed('unsupported'));
      expect(daemon).not.toHaveBeenCalled();
    });

    it('say why the background service refused', async () => {
      const retry = { kind: 'same_request' } as const;
      const kind = 'capability_unavailable';
      const cases: [string, unknown][] = [
        ...Object.entries(CODES).map(([code, wire]): [string, unknown] => [
          code,
          refusal(wire),
        ]),
        ['unsupported', refusal(undefined, { kind })],
        ['storage_error', refusal(undefined, { kind, retry })],
      ];
      for (const [code, error] of cases) {
        queued.review = [error];
        expect(await call('review')).toEqual({
          ok: false,
          error: { code, message: 'refused' },
        });
      }
      queued.review = [{ actions: 'nonsense' }];
      expect(await call('review')).toMatchObject(failed('invalid_payload'));
      queued.review = [new Error('The connection was lost.')];
      expect(await call('review')).toMatchObject(failed('storage_error'));
    });

    it('are not read here instead while the background service is unavailable', async () => {
      service.latched = true;
      expect(await call('list')).toMatchObject(failed('storage_error'));
      service.latched = false;
      service.connect.mockResolvedValue(session(() => false));
      expect(await call('list')).toMatchObject(failed('storage_error'));
      expect(daemon).not.toHaveBeenCalled();
    });

    it('are only for a code project the window can open', async () => {
      const refuse = async (
        expected: string,
        input?: object,
      ): Promise<void> => {
        expect(await call('review', input)).toMatchObject(failed(expected));
      };
      await refuse('invalid_payload', {
        ...REQUESTS.review,
        projectId: '../x',
      });
      readWorkspace.mockRejectedValueOnce(new Error('Not a member.'));
      await refuse('invalid_target');
      readWorkspace.mockResolvedValueOnce({ kind: 'cowork' });
      await refuse('invalid_target');
      readWorkspace
        .mockResolvedValueOnce({ kind: 'git' })
        .mockResolvedValueOnce({ workspaceId: 'another-project' });
      await refuse('invalid_target');
      expect(daemon).not.toHaveBeenCalled();
    });

    it('never show or change personal shell aliases from a paired computer', async () => {
      for (const name of [
        'list',
        'rescan',
        'review',
        'setShortcut',
        'setPinned',
      ] as const)
        expect(await call(name, REQUESTS[name], true)).toEqual({
          ok: true,
          value: {
            ...SNAPSHOT,
            actions: SNAPSHOT.actions.slice(1),
            diagnostics: SNAPSHOT.diagnostics.slice(1),
            pendingCount: 1,
            shellAliasScanEnabled: false,
          },
        });
      daemon.mockClear();
      const entries = [
        ...REQUESTS.review.entries,
        { id: ALIAS, revision: 'revision' },
      ];
      const changes = [
        ['enableShellAliasScan', CONTEXT],
        ['review', { ...REQUESTS.review, entries }],
        ['setShortcut', { ...REQUESTS.setShortcut, id: ALIAS }],
        ['setPinned', { ...REQUESTS.setPinned, id: ALIAS }],
      ] as const;
      for (const [name, input] of changes)
        expect(await call(name, input, true)).toMatchObject(
          failed('unsupported'),
        );
      expect(daemon).not.toHaveBeenCalled();
      for (const [name, input] of changes)
        expect(await call(name, input)).toMatchObject({ ok: true });
    });

    it('stay up to date in every window, also after the background service was replaced', async () => {
      await call('list');
      frames[0]?.({ kind: 'item', item: { kind: 'changed', ...CONTEXT } });
      const found = receipt().receipt;
      for (let seen = 0; seen < 2; seen += 1)
        frames[0]?.({ kind: 'item', item: { kind: 'found', receipt: found } });
      expect(pushed).toEqual([
        [SCRIPT_ACTIONS_CHANNELS.changed, CONTEXT],
        [SCRIPT_ACTIONS_CHANNELS.found, found],
      ]);

      pushed = [];
      const old = session((): boolean => false);
      service.connect.mockResolvedValueOnce(old);
      frames[0]?.({ kind: 'end' });
      await settle(1_500);
      expect(service.adoptOwner).toHaveBeenCalledTimes(1);
      expect(service.connect.mock.calls.at(-1)?.[2]).toEqual({
        replacing: [old],
      });
      expect(old).toHaveProperty('close.mock.calls.length', 1);
      expect(frames).toHaveLength(2);
      expect(pushed).toEqual([[SCRIPT_ACTIONS_CHANNELS.changed, CONTEXT]]);
    });

    describe('in a repository that was just added', () => {
      const add = async (): Promise<void> => {
        app.notifyScriptActionsRepositoryAdd('project', ['repo'], 'add');
        await settle();
      };
      const announced = [[SCRIPT_ACTIONS_CHANNELS.found, receipt().receipt]];
      const scanning = receipt({ status: 'scanning' });

      it('are announced once, however the background service is interrupted', async () => {
        const refused = refusal(CODES.storage_error);
        queued.repositoryAdded = [refused, refused];
        queued.receipt = [{ receipt: null }, { receipt: null }];
        await add();
        expect(sent('repositoryAdded')).toHaveLength(1);
        await settle(1_000);
        const request = {
          projectId: 'project',
          repoIds: ['repo'],
          operationId: 'add',
          shell: 'fish',
        };
        expect(sent('repositoryAdded')).toEqual([request, request]);
        renewLease();
        await settle();
        expect(sent('repositoryAdded')).toHaveLength(3);

        queued.receipt = [{ receipt: null }, scanning, refused, receipt()];
        renewLease();
        await settle();
        expect(sent('repositoryAdded')).toHaveLength(4);
        expect(pushed).toEqual([]);
        await settle(2_000);
        expect(pushed).toEqual(announced);
        const { length } = daemon.mock.calls;
        await add();
        await settle(60_000);
        expect(daemon.mock.calls).toHaveLength(length);
        expect(pushed).toEqual(announced);
      });
    });

    it('keeps a scan receipt while the project is unreadable and refuses it once the project is gone', async () => {
      jest.useRealTimers();
      const actions = await import('@canopy/core-runtime/node/script-actions');
      const dataRoot = await mkdtemp(join(tmpdir(), 'script-actions-'));
      const repoPath = join(dataRoot, 'repo');
      const file = join(dataRoot, 'workspaces/project/workspace.json');
      const project = {
        version: 1,
        id: 'project',
        type: 'single-repo',
        name: 'Project',
        repos: [],
        repoPath,
      };
      const save = (): Promise<void> =>
        writeFile(file, JSON.stringify(project));
      const missing = (): Promise<{ kind: 'missing' }> =>
        Promise.resolve({ kind: 'missing' });
      const { service: scripts } = actions.createDaemonScriptActionsHost({
        dataRoot,
        os: 'linux',
        watch: false,
        canopyJson: {
          candidates: () => [],
          read: missing,
          readCandidate: missing,
          repoEntry: () => undefined,
        },
        shells: {
          prewarm: () => Promise.resolve(),
          defaultShellBasename: () => 'bash',
        },
        readFocusShortcut: () =>
          Promise.resolve({ enabled: false, accelerator: '' }),
        detectRepository: actions.detectRepositoryScripts,
        detectAliases: actions.detectShellAliases,
      });
      const found = (): Promise<ScriptActionsAddReceipt | null> =>
        scripts.receipt({ projectId: project.id, operationId: 'add' });
      try {
        await mkdir(join(file, '..'), { recursive: true });
        await mkdir(repoPath);
        const manifest = '{"name":"app","scripts":{"dev":"vite"}}';
        await writeFile(join(repoPath, 'package.json'), manifest);
        await save();
        const repos = ['__single_repo__'];
        await scripts.scanWorkspaceAfterAdd(project.id, repos, 'add');
        await rm(file);
        await mkdir(file);
        await expect(found()).rejects.toMatchObject({ code: 'storage_error' });
        await rm(file, { recursive: true });
        await save();
        await expect(found()).resolves.toMatchObject({
          status: 'complete',
          pendingCount: 1,
        });
        await rm(file);
        await expect(found()).rejects.toMatchObject({ code: 'invalid_target' });
      } finally {
        await scripts.dispose();
        await rm(dataRoot, { recursive: true, force: true });
      }
    });

    it('cannot be reached by a page around the app', async () => {
      const { isAdminMethod, relayAllows } =
        await import('../renderer-relay/surface-allowlist');
      for (const [kind, definitions] of [
        ['query', CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS],
        ['instruction', CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS],
        ['stream', CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS],
      ] as const)
        for (const method of Object.keys(definitions)) {
          expect(isAdminMethod(method)).toBe(true);
          expect(relayAllows('main', kind, method)).toBe(false);
        }
      const grants = Object.values(CORE_SCRIPT_ACTIONS_GRANTS);
      const definitions = '../renderer-relay/definitions';
      try {
        jest.doMock(definitions, () => {
          const actual =
            jest.requireActual<typeof RelayDefinitionsModule>(definitions);
          return {
            ...actual,
            RELAY_DEFINITIONS: {
              ...actual.RELAY_DEFINITIONS,
              queries: { list: { requiredGrants: grants } },
            },
          };
        });
        const { RENDERER_RELAY_GRANTS } =
          await import('../../ipc/canopy-core-relay');
        expect(RENDERER_RELAY_GRANTS.length).toBeGreaterThan(0);
        for (const grant of grants)
          expect(RENDERER_RELAY_GRANTS).not.toContain(grant);
        await Promise.all([
          import('../electron-daemon-access'),
          import('../electron-daemon-health'),
        ]);
      } finally {
        jest.dontMock(definitions);
      }
    }, 60_000);
  });
}
