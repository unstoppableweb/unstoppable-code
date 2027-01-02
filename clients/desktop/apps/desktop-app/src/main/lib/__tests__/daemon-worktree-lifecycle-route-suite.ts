import { standIn } from '@canopy/core-runtime/platform/testing';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  connectCanopyClient,
  type CanopyClientEndpoint,
} from '@canopy/core-client/node';
import { operationLedgerPath } from '@canopy/core-runtime/node/operations/ledger-path';
import { WorktreeCreationRefusedError } from '@canopy/core-runtime/node/worktree/create-orchestration';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyHostExecution,
  type CoreWorktreeCreateParams,
  type CoreWorktreeCreateResult,
} from '@canopy/protocol/canopy-core';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import { DAEMON_W5_CONFINEMENT_ADDON_FILE } from '../../../../../core-daemon/src/w5-worker-file';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import { daemonGitRequestExecution } from '../../canopy-runtime/daemon-git-environment';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as electronDaemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as electronDaemonHealth from '../../canopy-runtime/electron-daemon-health';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../../canopy-runtime/electron-daemon-host';
import { registerDesktopDaemonWorktreeCreateRoute } from '../../canopy-runtime/electron-daemon-worktree-create-access';
import { projectedWorkspaceLifecycleCommands } from '../../canopy-runtime/workspace-lifecycle-dispatch';
import * as appErrorPolicy from '../../ipc/app-error-policy';
import {
  toIpcRejection,
  WORKTREE_CREATE_UNCERTAIN_WRITE,
} from '../../ipc/app-error-rejection';
import {
  createDaemonWorktreeCreateRoute,
  DESKTOP_WORKTREE_CREATE_CLIENT_ID,
  registerDaemonWorktreeCreateRoute,
  runWithWorktreeCreateCaller,
  WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
  WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
  type DaemonWorktreeCreateClient,
  type DaemonWorktreeCreateRoute,
  type DaemonWorktreeCreateRouteOptions,
} from '../daemon-worktree-create-route';
import {
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreesFilePath,
  getWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import * as worktreeGit from '../git';
import { readWorkspaceWorktrees } from '../workspace-persistence';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import { createWorktreeFromSelection } from '../worktree-creation';
import { registerWorktreeGitReadyHook } from '../worktree-git-ready-hooks';
import { subscribeWorktreeLifecycleChanges } from '../worktree-lifecycle-signals';
import { isWorktreeGitSetupPending } from '../worktree-git-setup';
import * as worktreeService from '../worktree-service';
import { registerWorktreeSetupScriptClaims } from '../worktree-setup-script-claim';
import { registerDeferredWorktreeSetupRouteSuite } from './deferred-worktree-setup-route-suite';

const STAGED_DAEMON_DIR = path.join(
  __dirname,
  '../../../../../../dist/core-daemon',
);
const WINDOWS_PROCESS_HELPER = path.join(
  STAGED_DAEMON_DIR,
  'canopy-process-identity.exe',
);
const WINDOWS_DAEMON_START =
  process.platform === 'win32'
    ? {
        pipeSecurityModule: path.join(
          STAGED_DAEMON_DIR,
          'windows-pipe-security.node',
        ),
        windowsProcessPath: WINDOWS_PROCESS_HELPER,
        ownedChildAddon: path.join(
          STAGED_DAEMON_DIR,
          DAEMON_W5_CONFINEMENT_ADDON_FILE,
        ),
      }
    : {};

const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:42',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.worktree.write'],
};

const RELAY_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:main:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.worktree.write'],
};

const REMOTE_CALLER: CanopyCallerDescriptor = {
  principalId: 'remote-user',
  clientInstanceId: 'remote-bridge:1',
  authorityId: 'cloud-authority',
  interfaceKind: 'http',
  grants: ['core.worktree.write'],
};

interface SentInstruction {
  readonly params: CoreWorktreeCreateParams;
  readonly execution: CanopyHostExecution | undefined;
}
type RouteArguments = Parameters<DaemonWorktreeCreateRoute['createSingleRepo']>;
type Created = ReturnType<DaemonWorktreeCreateRoute['createSingleRepo']>;

const ROW = {
  uuid: 'wt-daemon-1',
  displayName: 'Daemon WT',
  branchName: 'feat/daemon-branch',
  createdAt: '2026-12-19T11:00:00.000Z',
  setupPhase: 'git-ready',
  trackedBaseBranch: 'main',
} as const;
const RESULT: CoreWorktreeCreateResult = {
  operationId: 'op-create-1',
  kind: 'core.worktree.create',
  status: 'completed',
  workspaceId: 'ws-1',
  worktreeId: ROW.uuid,
  branchName: ROW.branchName,
  setupPhase: 'git-ready',
};
const DEFAULT_CREATE = {
  workspaceId: 'ws-1',
  workspaceKind: 'single-repo',
  branch: { kind: 'default' },
  base: { kind: 'repository-default' },
} as const;

function fakeDaemon({
  offered = true,
  reply = (): Promise<CoreWorktreeCreateResult> => Promise.resolve(RESULT),
  controller = new AbortController(),
  ...options
}: Partial<DaemonWorktreeCreateRouteOptions> & {
  offered?: boolean;
  reply?: () => Promise<CoreWorktreeCreateResult>;
  controller?: AbortController;
} = {}): {
  route: DaemonWorktreeCreateRoute;
  sent: SentInstruction[];
  key: (index: number) => string | undefined;
  refreshed: string[];
  create: (
    request?: Partial<RouteArguments[0]>,
    service?: Partial<RouteArguments[1]>,
    caller?: CanopyCallerDescriptor | null,
  ) => Created;
} {
  const sent: SentInstruction[] = [];
  const refreshed: string[] = [];
  const client: DaemonWorktreeCreateClient = {
    signal: controller.signal,
    manifest: {
      has: (_kind, name) => offered && name === 'core.worktree.create',
    },
    instruction: (_op, params, call) => {
      sent.push({ params, execution: call?.execution });
      return reply();
    },
  };
  const route = createDaemonWorktreeCreateRoute({
    platform: 'linux',
    session: () => Promise.resolve(client),
    unreachableReason: () => null,
    afterWrite: (workspaceId) => {
      refreshed.push(workspaceId);
      return Promise.resolve();
    },
    readCreatedRow: () => Promise.resolve(ROW),
    ...options,
  });
  return {
    route,
    sent,
    refreshed,
    key: (index) => sent[index]?.params._meta.idempotencyKey,
    create: (request, service, caller = WINDOW_CALLER) =>
      route.createSingleRepo(
        { ...DEFAULT_CREATE, ...request },
        { workspaceId: 'ws-1', ...service },
        caller ?? undefined,
      ),
  };
}

const daemonError = (
  payload: Partial<CanopyErrorPayload> & Pick<CanopyErrorPayload, 'kind'>,
): CanopyClientError =>
  new CanopyClientError({
    message: 'The daemon refused.',
    retry: { kind: 'never' },
    ...payload,
  });
const thrownBy = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => 'nothing',
    (error: unknown) => error,
  );
function shownError(error: unknown): ReturnType<typeof decodeIpcAppError> {
  const raw = jest
    .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
    .mockReturnValue(false);
  try {
    const { name, message } = toIpcRejection(
      IPC_CHANNELS.worktreeCreate,
      error,
    );
    return decodeIpcAppError(
      `Error invoking remote method '${IPC_CHANNELS.worktreeCreate}': ${name}: ${message}`,
    );
  } finally {
    raw.mockRestore();
  }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value));
}

function daemonEndpointFor(
  daemon: Awaited<ReturnType<typeof startCanopyDaemon>>,
  dataRootHash: string,
): CanopyClientEndpoint {
  const secret = readFileSync(daemon.descriptor.tokenRef, 'utf8');
  return daemon.descriptor.endpoint.kind === 'pipe'
    ? {
        kind: 'pipe',
        path: daemon.descriptor.endpoint.path,
        auth: { secret, dataRootHash },
      }
    : {
        kind: 'socket',
        path: daemon.descriptor.endpoint.path,
        auth: { secret, dataRootHash },
      };
}

export function registerDaemonWorktreeLifecycleRouteSuite(): void {
  registerDeferredWorktreeSetupRouteSuite();
  describe('creating a worktree through the background service', () => {
    it.each<[string, Parameters<typeof fakeDaemon>[0]]>([
      ['is too old to create worktrees', { offered: false }],
      ['is latched as down', { reachable: (): false => false }],
      [
        'cannot be reached',
        {
          session: (): Promise<DaemonWorktreeCreateClient> =>
            Promise.reject(new Error('no socket')),
          unreachableReason: (): 'host_unavailable' => 'host_unavailable',
        },
      ],
    ])(
      'says the service is unavailable and creates nothing in the app when it %s',
      async (_case, options) => {
        const { route, sent } = fakeDaemon(options);
        const local = jest.spyOn(worktreeService, 'createSingleRepoWorktree');
        const unregister = registerDaemonWorktreeCreateRoute(route);
        try {
          const error = await thrownBy(
            runWithWorktreeCreateCaller(WINDOW_CALLER, () =>
              createWorktreeFromSelection(DEFAULT_CREATE),
            ),
          );
          expect(shownError(error)).toMatchObject({
            appError: {
              code: 'external.background_service_unavailable',
              kind: 'external',
              recovery: 'fix_first',
            },
            operationFailure: {
              status: 'unavailable',
              code: WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
              retry: { kind: 'same_idempotency_key' },
              effects: 'none',
            },
          });
          expect(sent).toEqual([]);
          expect(local).not.toHaveBeenCalled();
        } finally {
          unregister();
          local.mockRestore();
        }
      },
    );

    it('leaves to the app what the service may not or cannot create', async () => {
      const { create, sent } = fakeDaemon({
        readExistingWorktreeNames: () => Promise.resolve(new Set(['saved'])),
      });
      const uuid = randomUUID();
      const keyed = { idempotencyKey: randomUUID() };
      const calls: [string, ...Parameters<typeof create>][] = [
        ['a peer', { ...keyed, receiptCaller: 'daemon-peer:a' }, {}, null],
        ['a keyed create', keyed],
        ['the renderer relay', {}, {}, RELAY_CALLER],
        ['a remote caller', {}, {}, REMOTE_CALLER],
        ['deferred setup', {}, { deferGitSetup: true }],
        ['a claimed UUID', {}, { claimedWorktreeId: uuid }],
        ['an unsaved name', {}, { existingWorktreeIds: ['saved', 'unsaved'] }],
      ];
      for (const [label, ...call] of calls)
        expect([label, await create(...call)]).toEqual([label, undefined]);
      expect(sent).toEqual([]);

      const unserved = (details: Record<string, string>): Created =>
        fakeDaemon({
          reply: () =>
            Promise.reject(
              daemonError({ kind: 'capability_unavailable', details }),
            ),
        }).create();
      expect(
        await unserved({ reason: 'field-unserved', field: 'localSandbox' }),
      ).toBeUndefined();
      for (const reason of ['local-sandbox-unserved', 'field-unserved'])
        await expect(unserved({ reason })).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
    });

    it.each(['darwin', 'win32'] as const)(
      'sends the claimed name and a Git environment that never prompts on %s',
      async (platform) => {
        const { create, sent } = fakeDaemon({
          platform,
          readExistingWorktreeNames: () => Promise.resolve(new Set(['saved'])),
        });
        const outcome = await create(
          {},
          {
            claimedWorktreeId: 'dev-otter',
            existingWorktreeIds: ['saved', randomUUID()],
          },
        );
        expect(outcome?.record.worktreeId).toBe(ROW.uuid);
        expect(sent).toMatchObject([
          {
            params: { worktreeId: 'dev-otter' },
            execution: { childEnvironment: { GIT_TERMINAL_PROMPT: '0' } },
          },
        ]);
        const execution = daemonGitRequestExecution(
          'repository-write',
          platform,
        );
        expect(sent[0]?.execution).toEqual(execution);
        expect(sent[0]?.execution?.childEnvironment?.GCM_INTERACTIVE).toBe(
          execution.childEnvironment?.GCM_INTERACTIVE,
        );
      },
    );

    it('passes on why the service refused, and shows a create that needs recovery', async () => {
      const refusal = (
        payload: Parameters<typeof daemonError>[0],
      ): ReturnType<typeof fakeDaemon> =>
        fakeDaemon({ reply: () => Promise.reject(daemonError(payload)) });
      const taken = refusal({
        kind: 'conflict',
        details: { reason: 'branch-reserved' },
      });
      const refused = await thrownBy(taken.create());
      expect(refused).toBeInstanceOf(WorktreeCreationRefusedError);
      expect(refused).toMatchObject({ reason: 'branch-reserved' });
      expect(taken.refreshed).toEqual([]);
      const stuck = refusal({
        kind: 'failed_precondition',
        code: 'core.worktree.recoveryRequired',
      });
      const recovery = await thrownBy(stuck.create());
      expect(recovery).toBeInstanceOf(W5CommitRefusedError);
      expect(recovery).toMatchObject({ reason: 'recovery-required' });
      expect(stuck.refreshed).toEqual(['ws-1']);
    });

    const failOnce = <T>(
      value: T,
      fail: () => Promise<T>,
    ): (() => Promise<T>) => {
      let failed = false;
      return () => {
        if (failed) return Promise.resolve(value);
        failed = true;
        return fail();
      };
    };
    const lost = (): Promise<never> => Promise.reject(new Error('ECONNRESET'));
    const aborting = new AbortController();
    it.each<[string, Parameters<typeof fakeDaemon>[0], string[]]>([
      ['the reply is lost', { reply: failOnce(RESULT, lost) }, ['ws-1']],
      [
        'the connection closes',
        {
          controller: aborting,
          reply: (): Promise<CoreWorktreeCreateResult> => {
            aborting.abort();
            return Promise.reject(daemonError({ kind: 'cancelled' }));
          },
        },
        ['ws-1'],
      ],
      [
        'the reply is malformed',
        {
          reply: failOnce(RESULT, () =>
            Promise.resolve(standIn({ invalid: true })),
          ),
        },
        ['ws-1'],
      ],
      [
        'the list cannot be refreshed',
        { afterWrite: failOnce(undefined, lost) },
        [],
      ],
      [
        'the new row cannot be read',
        { readCreatedRow: failOnce(ROW, lost) },
        ['ws-1'],
      ],
      [
        'the new row is missing',
        {
          readCreatedRow: failOnce<typeof ROW | undefined>(ROW, () =>
            Promise.resolve(undefined),
          ),
        },
        ['ws-1'],
      ],
    ])(
      'says the worktree may have been created when %s, and a retry never creates a second one',
      async (_case, options, refreshed) => {
        const startPostCreateSetup = jest.fn(() => true);
        const daemon = fakeDaemon({ ...options, startPostCreateSetup });
        const onGitReady = jest.fn();
        const submissionId = randomUUID();
        const create = (): Created =>
          daemon.create(
            { submissionId },
            { startPostCreateSetup: true, onGitReady },
          );
        const error = await thrownBy(create());
        expect(error).toMatchObject({
          payload: {
            code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
            details: { idempotencyKey: daemon.key(0), effects: 'unknown' },
          },
        });
        expect(shownError(error)).toMatchObject({
          appError: {
            code: 'external.project_change_maybe_saved',
            kind: 'external',
            recovery: 'fix_first',
            copy: WORKTREE_CREATE_UNCERTAIN_WRITE.copy,
          },
          operationFailure: {
            status: 'unavailable',
            code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
            retry: { kind: 'same_idempotency_key' },
            effects: 'unknown',
          },
        });
        expect(daemon.refreshed).toEqual(refreshed);
        expect(onGitReady).not.toHaveBeenCalled();
        expect(startPostCreateSetup).not.toHaveBeenCalled();

        if (options?.controller)
          await expect(create()).rejects.toMatchObject({
            payload: {
              code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
              details: { idempotencyKey: daemon.key(0), effects: 'unknown' },
            },
          });
        else expect((await create())?.record.worktreeId).toBe(ROW.uuid);
        expect(daemon.key(1)).toBe(daemon.key(0));
      },
    );

    it('replays only an explicit retry, for an hour; every other click is a new worktree', async () => {
      jest.useFakeTimers();
      try {
        const { create, key, sent } = fakeDaemon({ reply: lost });
        const original = randomUUID();
        const unknown = {
          payload: { code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE },
        };
        const click = (submissionId?: string): Promise<void> =>
          expect(create({ submissionId })).rejects.toMatchObject(unknown);
        await click(original);
        jest.advanceTimersByTime(3_599_999);
        await click(randomUUID());
        await click();
        await click();
        await click(original);
        expect(key(4)).toBe(key(0));
        expect(new Set([0, 1, 2, 3].map(key)).size).toBe(4);
        jest.advanceTimersByTime(1);
        await expect(create({ submissionId: original })).rejects.toMatchObject({
          payload: { ...unknown.payload, details: { idempotencyKey: key(0) } },
        });
        expect(sent).toHaveLength(5);
      } finally {
        jest.useRealTimers();
      }
    });

    it('opens the new worktree without waiting for its setup script, and reports a failed hook', async () => {
      const events: string[] = [];
      const setup = Promise.withResolvers<void>();
      const note = (event: string) => (): void => {
        events.push(event);
      };
      const holds = {
        beginReadyProjection: (): (() => void) => note('projection ended'),
      };
      const afterWrite = jest.fn((): Promise<void> => Promise.resolve());
      const { create } = fakeDaemon({
        ...holds,
        readMembership: (): Promise<{ id: string }[]> =>
          Promise.resolve([{ id: 'wt-existing' }]),
        afterWrite,
        recordCreatedUsage: (_workspaceId, id, createdAt): Promise<void> => {
          events.push(`usage ${id} ${createdAt}`);
          return Promise.resolve();
        },
        resolveWorktreeEffective: () =>
          Promise.resolve({
            effectiveScripts: { setup: 'pnpm install' },
            effectiveHooks: { preCommit: null },
          }),
        publishGitReady: ({ workspaceKind }) =>
          events.push(`published ${workspaceKind}`),
        startPostCreateSetup: ({ onSettled }) => {
          events.push('setup started');
          void setup.promise.finally(onSettled);
          return true;
        },
      });
      const outcome = await create(
        {
          branch: { kind: 'new', branchName: ROW.branchName },
          base: { kind: 'branch', baseBranch: 'main' },
        },
        {
          startPostCreateSetup: true,
          beforeGitReady: note('before ready'),
          onGitReady: ({ worktreeEffective }) =>
            events.push(
              `ready ${JSON.stringify(worktreeEffective?.effectiveScripts)}`,
            ),
          onGitSetupSettled: (event) => events.push(event.outcome),
        },
      );
      expect(outcome).toMatchObject({
        record: { worktreeId: ROW.uuid, createdAt: ROW.createdAt },
        response: {
          displayName: ROW.displayName,
          effectiveScripts: { setup: 'pnpm install' },
          effectiveHooks: { preCommit: null },
        },
      });
      expect(afterWrite.mock.calls).toEqual([
        [
          'ws-1',
          {
            createdWorktreeId: ROW.uuid,
            previousMembership: [{ id: 'wt-existing' }],
          },
        ],
      ]);
      expect(events.splice(0)).toEqual([
        'before ready',
        'ready {"setup":"pnpm install"}',
        'published single-repo',
        `usage ${ROW.uuid} ${ROW.createdAt}`,
        'setup started',
        'ready',
      ]);
      setup.resolve();
      await setup.promise;
      await Promise.resolve();
      expect(events.splice(0)).toEqual(['projection ended']);

      await fakeDaemon({ ...holds, startPostCreateSetup: () => false }).create(
        {},
        { startPostCreateSetup: true },
      );
      expect(events.splice(0)).toEqual(['projection ended']);

      await expect(
        fakeDaemon(holds).create(
          {},
          {
            startPostCreateSetup: true,
            beforeGitReady: () => Promise.reject(new Error('hook boom')),
            onGitFailed: ({ error }) => events.push(error),
            onGitSetupSettled: (event) => events.push(event.outcome),
          },
        ),
      ).rejects.toThrow('hook boom');
      expect(events).toEqual(['projection ended', 'hook boom', 'failed']);
    });

    async function workspace(
      workspaceId: string,
      worktrees: object[],
    ): Promise<{
      rootDir: string;
      dataDir: string;
      restore: () => Promise<void>;
    }> {
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      const rootDir = realpathSync(
        await mkdtemp(path.join(tmpdir(), 'canopy-corewt-e2e-')),
      );
      const dataDir = path.join(rootDir, 'data');
      const repoPath = path.join(rootDir, 'repo');
      await mkdir(dataDir, { recursive: true });
      if (process.platform !== 'win32') chmodSync(dataDir, 0o700);
      execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
      execFileSync('git', [
        ...['-C', repoPath, '-c', 'user.name=Test'],
        ...['-c', 'user.email=test@canopy.local', '-c', 'commit.gpgsign=false'],
        ...['commit', '-q', '--allow-empty', '-m', 'init'],
      ]);
      process.env.CANOPY_DATA_DIR = dataDir;
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: workspaceId,
            name: 'Framed E2E',
            type: 'single-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      });
      await writeJson(getWorkspaceConfigPath(workspaceId), {
        version: 1,
        type: 'single-repo',
        repoPath,
      });
      await writeJson(getWorkspaceWorktreesFilePath(workspaceId), {
        version: 2,
        worktrees,
      });
      return {
        rootDir,
        dataDir,
        restore: async (): Promise<void> => {
          if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
          else process.env.CANOPY_DATA_DIR = originalDataDir;
          await rm(rootDir, { recursive: true, force: true });
        },
      };
    }

    async function finish(cleanups: (() => unknown)[]): Promise<void> {
      const errors: unknown[] = [];
      for (const cleanup of cleanups) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'Worktree cleanup failed');
    }

    it.each(['failed', 'cancelled'] as const)(
      'keeps deferred Git setup in the app and runs no setup script when %s',
      async (outcome): Promise<void> => {
        const { registerWorkspaceTypes } =
          await import('../workspace-registry');
        const { createChatScopeDeletion, setChatScopeDeletionForTests } =
          await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
        const { createChatScopeRoute } =
          await import('../../canopy-runtime/daemon-chat-scope-route');
        const { stubDaemonChatScopeWrite } =
          await import('../../__tests__/helpers/chat-state-service-fixture');
        const workspaceId = 'ws-deferred-route';
        const { restore } = await workspace(workspaceId, []);
        const cleanups: (() => unknown)[] = [restore];
        const gate = Promise.withResolvers<void>();
        try {
          cleanups.push(await installRoutedW5GoldenStore());
          registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
          cleanups.push(() => registerWorkspaceTypes(new Map()));
          setChatScopeDeletionForTests(
            createChatScopeDeletion({
              route: () =>
                createChatScopeRoute({
                  route: () => 'daemon',
                  workspaceType: (id) =>
                    id === workspaceId ? 'single-repo' : null,
                  registryComplete: () => true,
                  hasCodeReviewRow: () => false,
                  daemon: stubDaemonChatScopeWrite,
                }),
              revokeScopeSecrets: () => Promise.resolve(),
            }),
          );
          cleanups.push(
            () => setChatScopeDeletionForTests(),
            installDesktopWorktreeRowSource(),
          );
          const runtime = createDesktopRuntime();
          cleanups.push(() => runtime.shutdown());
          const session = jest.fn((): Promise<never> =>
            Promise.reject(new Error('Unexpected daemon create')),
          );
          const { route } = fakeDaemon({ session });
          cleanups.push(registerDaemonWorktreeCreateRoute(route));

          const held = Promise.withResolvers<void>();
          const gitError = 'fatal: simulated worktree add';
          const add = worktreeGit.createWorktree;
          const checkout = jest.spyOn(worktreeGit, 'createWorktree');
          cleanups.push(() => checkout.mockRestore());
          if (outcome === 'failed') {
            checkout.mockRejectedValueOnce(new Error(gitError));
            const fromBase = jest
              .spyOn(worktreeGit, 'createWorktreeFromStartPoint')
              .mockRejectedValueOnce(new Error(gitError));
            cleanups.push(() => fromBase.mockRestore());
          } else {
            checkout.mockImplementationOnce(
              async (...args): Promise<string> => {
                held.resolve();
                await gate.promise;
                return add(...args);
              },
            );
          }
          const branchName = `feat/deferred-${outcome}`;
          const settled: string[] = [];
          const done = Promise.withResolvers<void>();
          const failures: unknown[] = [];
          const onGitReady = jest.fn();
          const startProjectPostCreateSetup = jest.fn((): Promise<void> =>
            Promise.resolve(),
          );
          const { record } = await projectedWorkspaceLifecycleCommands({
            dispatcher: runtime,
            caller: WINDOW_CALLER,
          }).createWorktree({ workspaceId, branchName }, () =>
            createWorktreeFromSelection({
              workspaceId,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName },
              base: { kind: 'repository-default' },
              deferGitSetup: true,
              startPostCreateSetup: true,
              startProjectPostCreateSetup,
              onGitReady,
              onGitFailed: (event): void => {
                failures.push(event);
              },
              onGitSetupSettled: (event): void => {
                settled.push(event.outcome);
                done.resolve();
              },
            }),
          );
          expect(record.setupPhase).toBe('git-pending');
          const { worktreeId } = record;
          if (outcome === 'cancelled') {
            await Promise.race([held.promise, done.promise]);
            expect(settled).toEqual([]);
            await worktreeService.archiveSingleRepoWorktree({
              workspaceId,
              worktreeId,
              retainAsArchivedContainer: false,
            });
            gate.resolve();
          }
          await settleDetachedWork();
          expect(session).not.toHaveBeenCalled();
          expect(settled).toEqual([outcome]);
          expect(onGitReady).not.toHaveBeenCalled();
          expect(startProjectPostCreateSetup).not.toHaveBeenCalled();
          const rows = await readWorkspaceWorktrees(workspaceId);
          if (outcome === 'failed') {
            expect(failures).toMatchObject([
              {
                projectId: workspaceId,
                worktreeId,
                error: gitError,
                healthIssue: { code: 'git-error', status: 'broken', gitError },
              },
            ]);
            expect(rows).toMatchObject([
              {
                uuid: worktreeId,
                branchName,
                setupPhase: 'git-pending',
                creation: { state: 'recovery-required', phase: 'git-setup' },
              },
            ]);
          } else {
            expect(failures).toEqual([]);
            expect(existsSync(getWorktreeDir(workspaceId, worktreeId))).toBe(
              false,
            );
            expect(rows).toEqual([]);
          }
        } finally {
          gate.resolve();
          await finish([settleDetachedWork, ...cleanups.reverse()]);
        }
      },
      30_000,
    );

    it('creates in a real daemon from the window, and once when the reply is lost', async () => {
      const workspaceId = 'ws-framed-e2e';
      const existing = {
        uuid: randomUUID(),
        displayName: 'amber-otter',
        branchName: 'existing/work',
        createdAt: '2026-12-19T10:00:00.000Z',
        setupPhase: 'git-ready',
      };
      const { rootDir, dataDir, restore } = await workspace(workspaceId, [
        existing,
      ]);
      const ownerSecret = randomBytes(32);
      const dataRootHash = createHash('sha256').update(dataDir).digest('hex');
      const daemon = await startCanopyDaemon({
        ownerSecret,
        dataRoot: dataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: path.join(rootDir, 'secure'),
        coworkManagedDirName: '.canopy',
        ...WINDOWS_DAEMON_START,
        environment:
          process.platform === 'win32'
            ? {
                ...process.env,
                HOME: rootDir,
                USERPROFILE: rootDir,
                TEMP: tmpdir(),
                TMP: tmpdir(),
              }
            : {
                HOME: rootDir,
                TMPDIR: tmpdir(),
                PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
              },
      });

      const uninstallRowSource = installDesktopWorktreeRowSource();
      const runtime = createDesktopRuntime();
      const claims = createCoreOperationAdapter({
        ledgerPath: () =>
          operationLedgerPath(path.join(rootDir, 'desktop-claims')),
      });
      const cleanups: (() => unknown)[] = [
        () => claims.close(),
        registerWorktreeSetupScriptClaims(claims.service),
      ];
      const lifecycleChanges: string[] = [];
      cleanups.push(
        subscribeWorktreeLifecycleChanges((c) => lifecycleChanges.push(c)),
      );
      const readyHooks: unknown[] = [];
      cleanups.push(
        registerWorktreeGitReadyHook((event) => {
          readyHooks.push(event);
        }),
      );
      try {
        const endpoint = daemonEndpointFor(daemon, dataRootHash);
        const lease = {
          interfaceKind: 'desktop',
          label: 'desktop',
          renewalIntervalMs: 15_000,
        } as const;
        const owner = await connectCanopyClient({
          endpoint,
          clientName: 'corewt-e2e-owner',
          clientVersion: '1.0.0',
          definitions: {
            queries: {},
            instructions: {
              ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
              ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
            },
            streams: CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
          },
          ownerProof: (connectionId) =>
            createCanopyOwnerProof(ownerSecret, connectionId, dataRootHash),
        });
        cleanups.push(() => owner.close());
        await owner.instruction('core.client.lease.acquire', {
          ...lease,
          clientInstanceId: 'electron-main:owner',
          interactive: false,
          foreground: false,
          _meta: { idempotencyKey: randomUUID() },
        });
        await owner.openStream(
          'core.mutationFence.activity',
          {},
          { onFrame: () => undefined },
        );
        await owner.instruction('core.mutationFence.publish', {
          kind: 'snapshot',
          epoch: 1,
          fenced: [],
          revision: 2,
        });
        const client: ElectronDaemonClient = await connectCanopyClient({
          endpoint,
          clientName: 'corewt-e2e-proven-peer',
          clientVersion: '1.0.0',
          definitions: ELECTRON_DAEMON_DEFINITIONS,
          desktopPeerProof: (connectionId) =>
            createCanopyDesktopPeerProof(
              ownerSecret,
              connectionId,
              dataRootHash,
            ),
        });
        cleanups.push(() => client.close());
        await client.instruction('core.client.lease.acquire', {
          ...lease,
          clientInstanceId: 'electron-main:worktree-create',
          interactive: true,
          foreground: true,
          _meta: { idempotencyKey: randomUUID() },
        });
        for (const spy of [
          jest
            .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
            .mockReturnValue(
              standIn({
                get: () => Promise.resolve({ client }),
              }),
            ),
          jest
            .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
            .mockResolvedValue(
              standIn({
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              }),
            ),
          jest
            .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
            .mockReturnValue(
              standIn({
                isLatched: () => false,
                setConsumerEnabled: jest.fn(),
                noteFallback: jest.fn(),
              }),
            ),
        ])
          cleanups.push(() => spy.mockRestore());
        cleanups.push(
          registerDesktopDaemonWorktreeCreateRoute(() => undefined),
        );

        const setup = Promise.withResolvers<void>();
        const startProjectPostCreateSetup = jest.fn(() => setup.promise);
        const onGitReady = jest.fn();
        const settled: string[] = [];
        const outcome = await projectedWorkspaceLifecycleCommands({
          dispatcher: runtime,
          caller: WINDOW_CALLER,
        }).createWorktree(
          { workspaceId, branchName: 'feat/framed-e2e', baseBranch: 'main' },
          () =>
            createWorktreeFromSelection({
              workspaceId,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName: 'feat/framed-e2e' },
              base: { kind: 'branch', baseBranch: 'main' },
              existingWorktreeIds: [existing.displayName],
              deferGitSetupOnMain: true,
              startPostCreateSetup: true,
              startProjectPostCreateSetup,
              onGitReady,
              onGitSetupSettled: (event) => settled.push(event.outcome),
            }),
        );
        const { worktreeId } = outcome.record;
        expect(isWorktreeGitSetupPending(workspaceId, worktreeId)).toBe(true);
        expect(startProjectPostCreateSetup).not.toHaveBeenCalled();
        expect(settled).toEqual([]);
        setup.resolve();
        await settleDetachedWork();
        expect(isWorktreeGitSetupPending(workspaceId, worktreeId)).toBe(false);
        const rows = await readWorkspaceWorktrees(workspaceId);
        const row = rows.find(({ uuid }) => uuid === worktreeId);
        expect(rows).toHaveLength(2);
        expect(outcome).toMatchObject({
          status: 'created',
          record: {
            branchName: 'feat/framed-e2e',
            setupPhase: 'git-pending',
            trackedBaseBranch: 'main',
            createdAt: row?.createdAt,
          },
          response: { displayName: row?.displayName },
        });
        expect(row).toMatchObject({
          setupPhase: 'git-ready',
          creation: { state: 'complete' },
        });
        const setups = await client.query('core.operation.list', {
          kinds: ['core.worktree.create.setup'],
        });
        expect(setups.items.map(({ origin }) => origin.context)).toEqual([
          {
            worktreeCreatedAt: row?.createdAt,
            clientInstanceId: DESKTOP_WORKTREE_CREATE_CLIENT_ID,
          },
        ]);
        expect(row?.displayName).not.toBe(existing.displayName);
        const checkout = getWorktreeDir(workspaceId, worktreeId);
        expect(existsSync(checkout)).toBe(true);
        expect(startProjectPostCreateSetup).toHaveBeenCalledTimes(1);
        expect(settled).toEqual(['ready']);
        expect(lifecycleChanges).toContain('worktree-list-membership');
        const ready = {
          projectId: workspaceId,
          worktreeId,
          branchName: 'feat/framed-e2e',
        };
        expect(onGitReady.mock.calls).toMatchObject([[ready]]);
        expect(readyHooks).toMatchObject([
          { ...ready, workspaceKind: 'single-repo' },
        ]);

        const keys: string[] = [];
        let dropReply = true;
        const retrying = createDaemonWorktreeCreateRoute({
          session: () =>
            Promise.resolve({
              signal: client.signal,
              manifest: client.manifest,
              instruction: async (op, params, call) => {
                keys.push(params._meta.idempotencyKey);
                const result = await client.instruction(op, params, call);
                if (!dropReply) return result;
                dropReply = false;
                throw new Error('reply lost after the daemon saved');
              },
            }),
          unreachableReason: () => 'connection_lost',
          afterWrite: () => Promise.resolve(),
          readCreatedRow: async (id, created) =>
            (await readWorkspaceWorktrees(id)).find(
              ({ uuid }) => uuid === created,
            ),
        });
        const submissionId = randomUUID();
        const create = (): Created =>
          retrying.createSingleRepo(
            { ...DEFAULT_CREATE, workspaceId, submissionId },
            { workspaceId },
            WINDOW_CALLER,
          );
        const lostReply = await thrownBy(create());
        expect(keys).toHaveLength(1);
        expect(lostReply).toMatchObject({
          payload: {
            kind: 'unavailable',
            code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
            details: { idempotencyKey: keys[0], effects: 'unknown' },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(await readWorkspaceWorktrees(workspaceId)).toHaveLength(3);
        expect(await readdir(path.dirname(checkout))).toHaveLength(2);
        const replayed = await create();
        expect(keys).toEqual([keys[0], keys[0]]);
        expect(replayed?.status).toBe('created');
        const after = await readWorkspaceWorktrees(workspaceId);
        expect(after).toHaveLength(3);
        expect(after.map(({ uuid }) => uuid)).toContain(
          replayed?.record.worktreeId,
        );
        expect(await readdir(path.dirname(checkout))).toHaveLength(2);
      } finally {
        await finish([
          ...cleanups.reverse(),
          (): unknown => daemon.stop('test'),
          (): unknown => runtime.shutdown(),
          uninstallRowSource,
          restore,
        ]);
      }
    }, 30_000);
  });
}
