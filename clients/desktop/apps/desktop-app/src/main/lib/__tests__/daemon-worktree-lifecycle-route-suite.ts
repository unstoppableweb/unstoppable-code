/**
 * CAN-9912 desktop daemon route golden suite for `core.worktree.create`
 * (`daemon-worktree-create-route.ts`, Path B flip, `win32: true`).
 *
 * Covers:
 * - Platform selection (`darwin`, `linux`, `win32`)
 * - Fail-closed unadvertised operation (no in-process creation or Git fallback)
 * - Keyed create / `receiptCaller`, absent caller, remote caller, and
 *   renderer-relay caller exclusion
 * - Deferred Git setup (`deferGitSetup: true`) excluded BEFORE daemon selection
 *   with failure and cancellation exercised through the registered route
 * - Populated workspace routing (`existingWorktreeIds` matching persisted rows)
 *   vs caller-only unpersisted name reservation fallback
 * - Real `CanopyClient` transport disconnect (`client.signal.aborted`),
 *   non-aborted transport rejection, result parse failure, and success-path
 *   `afterWrite` failure treated as uncertain outcome (`mayHaveCompleted`)
 *   carrying the exact transmitted idempotency key, plus `recoveryRequired`
 *   cache/list refresh
 * - Unresolved submission retention and same-key daemon replay after committed
 *   reply loss (asserting one worktree and one checkout), plus distinct stable
 *   IPC presentations for definite unavailable vs uncertain completion
 * - Desktop completion lifecycle (panel layout seeding, effective
 *   scripts/hooks, `beforeGitReady`, `onGitReady`, `publishWorktreeGitReady`,
 *   usage recording, `onGitSetupSettled`, `onGitFailed`, non-blocking detached
 *   post-create setup, and real membership delta)
 * - Authoritative committed row read (never fabricating `createdAt` or
 *   `displayName` on read failure or absence)
 * - Claimed UUID exclusion vs non-UUID name claim routing
 * - Per-request Git execution environment (`daemonGitRequestExecution`)
 * - Strict `CoreWorktreeCreateUnservedDetailsSchema` pre-effect refusal
 *   (`field-unserved: localSandbox` vs invented/incomplete details)
 * - End-to-end production registration (`registerDesktopDaemonWorktreeCreateRoute`)
 *   + `projectedWorkspaceLifecycleCommands.createWorktree` against a real
 *   framed `startCanopyDaemon` (Unix socket on POSIX, named pipe on `win32`
 *   with staged `pipeSecurityModule`, `windowsProcessPath`, and `ownedChildAddon`)
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  connectCanopyClient,
  type CanopyClientEndpoint,
} from '@canopy/core-client/node';
import { CanopyOperationError } from '@canopy/core-runtime';
import { WorktreeCreationRefusedError } from '@canopy/core-runtime/node/worktree/create-orchestration';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import {
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyHostExecution,
  type CoreWorktreeCreateParams,
  type CoreWorktreeCreateResult,
} from '@canopy/protocol/canopy-core';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import { DAEMON_W5_CONFINEMENT_ADDON_FILE } from '../../../../../core-daemon/src/w5-worker-file';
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
  DAEMON_WORKTREE_CREATE_PLATFORMS,
  registerDaemonWorktreeCreateRoute,
  runWithWorktreeCreateCaller,
  selectDaemonWorktreeCreate,
  WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
  WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
  type DaemonWorktreeCreateAfterWriteContext,
  type DaemonWorktreeCreateClient,
} from '../daemon-worktree-create-route';
import * as worktreeGit from '../git';
import {
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreesFilePath,
  getWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import { startW5TestCommitLogHost } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import { __setDesktopW5FileStoreForTests } from '../w5-commit-log-file-store';
import { readWorkspaceWorktrees } from '../workspace-persistence';
import { installW5StoreSide } from './fixtures/w5-store-sides';
import {
  createWorktreeFromSelection,
  type SingleRepoWorktreeCreationOutcome,
} from '../worktree-creation';
import {
  registerWorktreeGitReadyHook,
  type WorktreeGitReadyHookEvent,
} from '../worktree-git-ready-hooks';
import {
  subscribeWorktreeLifecycleChanges,
  type WorktreeLifecycleChange,
} from '../worktree-lifecycle-signals';
import * as worktreeService from '../worktree-service';

// A real win32 daemon loads the staged pipe module, process identity helper,
// and confinement addon before anything else (`pnpm run build:core-daemon`),
// matching `windows-files-route.test.ts` and `windows-phase4.test.ts`.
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
  readonly op: string;
  readonly params: CoreWorktreeCreateParams;
  readonly callOpts:
    | {
        readonly signal?: AbortSignal;
        readonly execution?: CanopyHostExecution;
      }
    | undefined;
}

function sentIdempotencyKey(
  sent: readonly SentInstruction[],
  index: number,
): string {
  const entry = sent[index];
  if (!entry) throw new Error(`Expected sent instruction at index ${index}`);
  return entry.params._meta.idempotencyKey;
}

function makeCreateClient(
  options: {
    readonly offered?: boolean;
    readonly controller?: AbortController;
    readonly reply?: (
      op: 'core.worktree.create',
      params: CoreWorktreeCreateParams,
      callOpts?: {
        readonly signal?: AbortSignal;
        readonly execution?: CanopyHostExecution;
      },
    ) => Promise<CoreWorktreeCreateResult>;
  } = {},
): {
  readonly client: DaemonWorktreeCreateClient;
  readonly controller: AbortController;
  readonly sent: SentInstruction[];
} {
  const sent: SentInstruction[] = [];
  const controller = options.controller ?? new AbortController();
  const client: DaemonWorktreeCreateClient = {
    signal: controller.signal,
    manifest: {
      has: (_kind, name) =>
        (options.offered ?? true) && name === 'core.worktree.create',
    },
    instruction: (op, params, callOpts) => {
      const recordedOpts = callOpts;
      sent.push({ op, params, callOpts: recordedOpts });
      if (options.reply) return options.reply(op, params, recordedOpts);
      return Promise.resolve({
        operationId: 'op-create-1',
        kind: 'core.worktree.create',
        status: 'completed',
        workspaceId: 'ws-1',
        worktreeId: 'wt-daemon-1',
        branchName: 'feat/daemon-branch',
        setupPhase: 'git-ready',
      });
    },
  };
  return { client, controller, sent };
}

function initGitRepo(repoPath: string): void {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Canopy Test',
    GIT_AUTHOR_EMAIL: 'test@canopy.local',
    GIT_COMMITTER_NAME: 'Canopy Test',
    GIT_COMMITTER_EMAIL: 'test@canopy.local',
  };
  execFileSync('git', ['init', '-b', 'main', repoPath], {
    stdio: 'ignore',
    env: gitEnv,
  });
  execFileSync(
    'git',
    ['-C', repoPath, 'commit', '--allow-empty', '-m', 'init'],
    {
      stdio: 'ignore',
      env: gitEnv,
    },
  );
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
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
  describe('core.worktree.create desktop daemon route (CAN-9912)', () => {
    it('selects darwin, linux, and win32 (win32: true)', () => {
      expect(DAEMON_WORKTREE_CREATE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonWorktreeCreate('darwin')).toBe(true);
      expect(selectDaemonWorktreeCreate('linux')).toBe(true);
      expect(selectDaemonWorktreeCreate('win32')).toBe(true);
      expect(selectDaemonWorktreeCreate(null)).toBe(false);
    });

    it('fails closed when selected daemon omits core.worktree.create without running local creation or Git', async () => {
      const { client: unadvertised, sent } = makeCreateClient({
        offered: false,
      });
      const localCreateSpy = jest.spyOn(
        worktreeService,
        'createSingleRepoWorktree',
      );
      const unregister = registerDaemonWorktreeCreateRoute(
        createDaemonWorktreeCreateRoute({
          platform: 'linux',
          reachable: () => true,
          session: () => Promise.resolve(unadvertised),
          unreachableReason: () => null,
          afterWrite: () => Promise.resolve(),
          readCreatedRow: () => Promise.resolve(undefined),
        }),
      );
      try {
        await expect(
          runWithWorktreeCreateCaller(WINDOW_CALLER, () =>
            createWorktreeFromSelection({
              workspaceId: 'ws-unadvertised',
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
            }),
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
            details: {
              reason: 'operation_unadvertised',
              effects: 'none',
            },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(sent).toHaveLength(0);
        expect(localCreateSpy).not.toHaveBeenCalled();
      } finally {
        unregister();
        localCreateSpy.mockRestore();
      }
    });

    it('fails closed on latched or unreachable daemon before send (no in-process fallback)', async () => {
      const route = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => false,
        session: () => Promise.reject(new Error('should not open session')),
        unreachableReason: () => 'host_unavailable',
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () => Promise.resolve(undefined),
      });

      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
          details: { reason: 'latched', effects: 'none' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
    });

    it('keeps keyed creates, receiptCaller wire calls, absent callers, remote callers, and renderer-relay callers on main boundary', async () => {
      const { client, sent } = makeCreateClient();
      const route = createDaemonWorktreeCreateRoute({
        platform: 'win32',
        reachable: () => true,
        session: () => Promise.resolve(client),
        unreachableReason: () => null,
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () => Promise.resolve(undefined),
      });

      // Keyed wire call with receiptCaller and absent window caller
      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            idempotencyKey: randomUUID(),
            receiptCaller: 'daemon-peer:principal-a:worktree-create',
          },
          { workspaceId: 'ws-1' },
          undefined,
        ),
      ).resolves.toBeUndefined();

      // Caller-keyed create even from a window caller stays on main's keyed boundary
      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            idempotencyKey: randomUUID(),
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        ),
      ).resolves.toBeUndefined();

      // Renderer-relay caller (rejected by lifecycle-commands.ts) does not route
      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          RELAY_CALLER,
        ),
      ).resolves.toBeUndefined();

      // Remote caller does not route
      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          REMOTE_CALLER,
        ),
      ).resolves.toBeUndefined();

      expect(sent).toHaveLength(0);
    });

    it('excludes claimed UUIDs to preserve desktop honor-when-clean semantics while routing non-UUID name claims', async () => {
      const { client, sent } = makeCreateClient();
      const route = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(client),
        unreachableReason: () => null,
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () =>
          Promise.resolve({
            id: 'wt-daemon-1',
            uuid: 'wt-daemon-1',
            displayName: 'dev-otter',
            branchName: 'feat/daemon-branch',
            createdAt: '2026-12-19T11:00:00.000Z',
            setupPhase: 'git-ready',
            trackedBaseBranch: 'main',
          }),
      });

      const claimedUuid = randomUUID();
      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            claimedWorktreeId: claimedUuid,
          },
          { workspaceId: 'ws-1', claimedWorktreeId: claimedUuid },
          WINDOW_CALLER,
        ),
      ).resolves.toBeUndefined();
      expect(sent).toHaveLength(0);

      const outcome = await route.createSingleRepo(
        {
          workspaceId: 'ws-1',
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          claimedWorktreeId: 'dev-otter',
        },
        { workspaceId: 'ws-1', claimedWorktreeId: 'dev-otter' },
        WINDOW_CALLER,
      );
      expect(outcome?.record.worktreeId).toBe('wt-daemon-1');
      expect(sent).toHaveLength(1);
      expect(sent[0]?.params).toMatchObject({ worktreeId: 'dev-otter' });
    });

    it('forwards per-request repository-write Git execution environment on POSIX and Windows', async () => {
      for (const targetPlatform of ['darwin', 'win32'] as const) {
        const { client, sent } = makeCreateClient();
        const route = createDaemonWorktreeCreateRoute({
          platform: targetPlatform,
          reachable: () => true,
          session: () => Promise.resolve(client),
          unreachableReason: () => null,
          afterWrite: () => Promise.resolve(),
          readCreatedRow: () =>
            Promise.resolve({
              id: 'wt-daemon-1',
              uuid: 'wt-daemon-1',
              displayName: 'Daemon WT',
              branchName: 'feat/daemon-branch',
              createdAt: '2026-12-19T11:00:00.000Z',
              setupPhase: 'git-ready',
              trackedBaseBranch: 'main',
            }),
        });

        await route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        );

        expect(sent).toHaveLength(1);
        const expectedEnv = daemonGitRequestExecution(
          'repository-write',
          targetPlatform,
        );
        expect(sent[0]?.callOpts?.execution).toEqual(expectedEnv);
        expect(
          sent[0]?.callOpts?.execution?.childEnvironment?.GIT_TERMINAL_PROMPT,
        ).toBe('0');
        expect(
          sent[0]?.callOpts?.execution?.childEnvironment?.GCM_INTERACTIVE,
        ).toBe(expectedEnv.childEnvironment?.GCM_INTERACTIVE);
      }
    });

    it('requires an authoritative row read and never fabricates createdAt or displayName', async () => {
      const gitReadySpy = jest.fn();
      const setupSpy = jest.fn(() => true);

      // Rejecting row read
      const { client: clientA } = makeCreateClient();
      const rejectingRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(clientA),
        unreachableReason: () => null,
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () => Promise.reject(new Error('disk read failure')),
        startPostCreateSetup: setupSpy,
      });
      await expect(
        rejectingRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            startPostCreateSetup: true,
            onGitReady: gitReadySpy,
          },
          {
            workspaceId: 'ws-1',
            startPostCreateSetup: true,
            onGitReady: gitReadySpy,
          },
          WINDOW_CALLER,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: { effects: 'unknown' },
          retry: { kind: 'same_idempotency_key' },
        },
      });

      // Missing row read
      const { client: clientB } = makeCreateClient();
      const missingRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(clientB),
        unreachableReason: () => null,
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () => Promise.resolve(undefined),
        startPostCreateSetup: setupSpy,
      });
      await expect(
        missingRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            startPostCreateSetup: true,
            onGitReady: gitReadySpy,
          },
          {
            workspaceId: 'ws-1',
            startPostCreateSetup: true,
            onGitReady: gitReadySpy,
          },
          WINDOW_CALLER,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: { effects: 'unknown' },
          retry: { kind: 'same_idempotency_key' },
        },
      });

      expect(gitReadySpy).not.toHaveBeenCalled();
      expect(setupSpy).not.toHaveBeenCalled();
    });

    it('runs desktop completion hooks without blocking on detached post-create setup and handles beforeGitReady failure', async () => {
      const events: string[] = [];
      let releaseGraphCount = 0;
      let endProjectionCount = 0;
      let finishSetup!: () => void;
      const setupScriptPromise = new Promise<void>((resolve) => {
        finishSetup = resolve;
      });

      const { client } = makeCreateClient();
      const afterWriteContexts: Array<
        DaemonWorktreeCreateAfterWriteContext | undefined
      > = [];
      const route = createDaemonWorktreeCreateRoute({
        platform: 'win32',
        reachable: () => true,
        session: () => Promise.resolve(client),
        unreachableReason: () => null,
        readMembership: () => Promise.resolve([{ id: 'wt-existing' }]),
        afterWrite: (_ws, ctx) => {
          afterWriteContexts.push(ctx);
          events.push('afterWrite');
          return Promise.resolve();
        },
        readCreatedRow: () =>
          Promise.resolve({
            id: 'wt-daemon-1',
            uuid: 'wt-daemon-1',
            displayName: 'Daemon WT',
            branchName: 'feat/daemon-branch',
            createdAt: '2026-12-19T11:00:00.000Z',
            setupPhase: 'git-ready',
            trackedBaseBranch: 'main',
          }),
        seedPanelLayoutMode: () => {
          events.push('seedPanelLayoutMode');
          return Promise.resolve();
        },
        resolveWorktreeEffective: () => {
          events.push('resolveWorktreeEffective');
          return Promise.resolve({
            effectiveScripts: { setup: 'pnpm install' },
            effectiveHooks: { preCommit: null },
          });
        },
        deferCodeGraphRefresh: () => {
          events.push('deferCodeGraphRefresh');
          return (): void => {
            releaseGraphCount += 1;
          };
        },
        beginReadyProjection: () => {
          events.push('beginReadyProjection');
          return (): void => {
            endProjectionCount += 1;
          };
        },
        publishGitReady: (ev) => {
          events.push(`publishGitReady:${ev.workspaceKind}:${ev.worktreeId}`);
        },
        recordCreatedUsage: (_ws, wt, createdAt) => {
          events.push(`recordUsage:${wt}:${createdAt}`);
          return Promise.resolve();
        },
        startPostCreateSetup: ({ onFailure, onSettled }) => {
          events.push('startPostCreateSetup');
          void setupScriptPromise.catch(onFailure).finally(onSettled);
          return true;
        },
      });

      const settled: Array<{
        projectId: string;
        worktreeId: string;
        outcome: string;
      }> = [];
      const outcome = await route.createSingleRepo(
        {
          workspaceId: 'ws-1',
          workspaceKind: 'single-repo',
          branch: { kind: 'new', branchName: 'feat/daemon-branch' },
          base: { kind: 'branch', baseBranch: 'main' },
          deferGitSetup: false,
          startPostCreateSetup: true,
          beforeGitReady: () => {
            events.push('beforeGitReady');
          },
          onGitReady: (ev) => {
            const setupScript =
              typeof ev.worktreeEffective?.effectiveScripts?.setup === 'string'
                ? ev.worktreeEffective.effectiveScripts.setup
                : 'none';
            events.push(`onGitReady:${ev.worktreeId}:${setupScript}`);
          },
          onGitSetupSettled: (ev) => {
            settled.push(ev);
            events.push(`settled:${ev.outcome}`);
          },
        },
        {
          workspaceId: 'ws-1',
          deferGitSetup: false,
          startPostCreateSetup: true,
          beforeGitReady: () => {
            events.push('beforeGitReady');
          },
          onGitReady: (ev) => {
            const setupScript =
              typeof ev.worktreeEffective?.effectiveScripts?.setup === 'string'
                ? ev.worktreeEffective.effectiveScripts.setup
                : 'none';
            events.push(`onGitReady:${ev.worktreeId}:${setupScript}`);
          },
          onGitSetupSettled: (ev) => {
            settled.push(ev);
            events.push(`settled:${ev.outcome}`);
          },
        },
        WINDOW_CALLER,
      );

      // Returned immediately while setupScriptPromise is still pending!
      expect(endProjectionCount).toBe(0);
      expect(releaseGraphCount).toBe(0);
      expect(outcome).toMatchObject({
        status: 'created',
        workspaceKind: 'single-repo',
        record: {
          worktreeId: 'wt-daemon-1',
          createdAt: '2026-12-19T11:00:00.000Z',
        },
        response: {
          id: 'wt-daemon-1',
          displayName: 'Daemon WT',
          effectiveScripts: { setup: 'pnpm install' },
          effectiveHooks: { preCommit: null },
        },
      });
      expect(afterWriteContexts).toEqual([
        {
          createdWorktreeId: 'wt-daemon-1',
          previousMembership: [{ id: 'wt-existing' }],
        },
      ]);
      expect(events).toEqual([
        'afterWrite',
        'seedPanelLayoutMode',
        'resolveWorktreeEffective',
        'deferCodeGraphRefresh',
        'beginReadyProjection',
        'beforeGitReady',
        'onGitReady:wt-daemon-1:pnpm install',
        'publishGitReady:single-repo:wt-daemon-1',
        'recordUsage:wt-daemon-1:2026-12-19T11:00:00.000Z',
        'startPostCreateSetup',
        'settled:ready',
      ]);
      expect(settled).toEqual([
        { projectId: 'ws-1', worktreeId: 'wt-daemon-1', outcome: 'ready' },
      ]);

      finishSetup();
      await setupScriptPromise;
      await Promise.resolve();
      expect(endProjectionCount).toBe(1);

      // beforeGitReady failure releases holds and fires onGitFailed + settled(failed)
      let failReleaseGraph = 0;
      let failEndProjection = 0;
      const failedEvents: Array<{ worktreeId: string; error: string }> = [];
      const failedSettled: string[] = [];
      const { client: failClient } = makeCreateClient();
      const failingHookRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(failClient),
        unreachableReason: () => null,
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () =>
          Promise.resolve({
            id: 'wt-daemon-1',
            uuid: 'wt-daemon-1',
            displayName: 'Daemon WT',
            branchName: 'feat/daemon-branch',
            createdAt: '2026-12-19T11:00:00.000Z',
            setupPhase: 'git-ready',
          }),
        deferCodeGraphRefresh: () => (): void => {
          failReleaseGraph += 1;
        },
        beginReadyProjection: () => (): void => {
          failEndProjection += 1;
        },
      });
      await expect(
        failingHookRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          {
            workspaceId: 'ws-1',
            startPostCreateSetup: true,
            beforeGitReady: () => Promise.reject(new Error('hook boom')),
            onGitFailed: (ev) =>
              failedEvents.push({ worktreeId: ev.worktreeId, error: ev.error }),
            onGitSetupSettled: (ev) => failedSettled.push(ev.outcome),
          },
          WINDOW_CALLER,
        ),
      ).rejects.toThrow('hook boom');
      expect(failReleaseGraph).toBe(1);
      expect(failEndProjection).toBe(1);
      expect(failedEvents).toEqual([
        { worktreeId: 'wt-daemon-1', error: 'hook boom' },
      ]);
      expect(failedSettled).toEqual(['failed']);
    });

    it('parses CoreWorktreeCreateUnservedDetailsSchema strictly (accepts field-unserved localSandbox, rejects invented/incomplete reasons)', async () => {
      // Canonical sandbox refusal -> falls back pre-effect (undefined)
      const { client: sandboxClient } = makeCreateClient({
        reply: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Local sandbox is unserved on daemon.',
              details: { reason: 'field-unserved', field: 'localSandbox' },
              retry: { kind: 'never' },
            }),
          ),
      });
      const sandboxRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(sandboxClient),
        unreachableReason: () => null,
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () => Promise.resolve(undefined),
      });
      await expect(
        sandboxRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        ),
      ).resolves.toBeUndefined();

      // Invented reason (`local-sandbox-unserved`) or incomplete `field-unserved` -> NOT treated as pre-effect fallback
      for (const badDetails of [
        { reason: 'local-sandbox-unserved' },
        { reason: 'field-unserved' },
      ]) {
        const { client: badClient } = makeCreateClient({
          reply: () =>
            Promise.reject(
              new CanopyClientError({
                kind: 'capability_unavailable',
                message: 'Unexpected unserved details.',
                details: badDetails,
                retry: { kind: 'never' },
              }),
            ),
        });
        const badRoute = createDaemonWorktreeCreateRoute({
          platform: 'darwin',
          reachable: () => true,
          session: () => Promise.resolve(badClient),
          unreachableReason: () => null,
          afterWrite: () => Promise.resolve(),
          readCreatedRow: () => Promise.resolve(undefined),
        });
        await expect(
          badRoute.createSingleRepo(
            {
              workspaceId: 'ws-1',
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
            },
            { workspaceId: 'ws-1' },
            WINDOW_CALLER,
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      }
    });

    it('maps definite daemon refusals, refreshes after recoveryRequired, and treats aborted client.signal as uncertain outcome', async () => {
      // Definite refusal -> WorktreeCreationRefusedError, no afterWrite
      const refusedAfterWrites: string[] = [];
      const { client: refusedClient } = makeCreateClient({
        reply: () =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'conflict',
              message: 'Branch name "taken" is already in use',
              details: { reason: 'branch-reserved' },
              retry: { kind: 'never' },
            }),
          ),
      });
      const refusedRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(refusedClient),
        unreachableReason: () => null,
        afterWrite: (ws) => {
          refusedAfterWrites.push(ws);
          return Promise.resolve();
        },
        readCreatedRow: () => Promise.resolve(undefined),
      });
      await expect(
        refusedRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'new', branchName: 'taken' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        ),
      ).rejects.toBeInstanceOf(WorktreeCreationRefusedError);
      expect(refusedAfterWrites).toEqual([]);

      // recoveryRequired -> refreshes via afterWrite BEFORE throwing W5CommitRefusedError('recovery-required')
      const recoveryAfterWrites: string[] = [];
      const { client: recoveryClient } = makeCreateClient({
        reply: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'failed_precondition',
              code: 'core.worktree.recoveryRequired',
              message: 'The operation failed.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const recoveryRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(recoveryClient),
        unreachableReason: () => null,
        afterWrite: (ws) => {
          recoveryAfterWrites.push(ws);
          return Promise.resolve();
        },
        readCreatedRow: () => Promise.resolve(undefined),
      });
      await expect(
        recoveryRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        ),
      ).rejects.toMatchObject({
        name: W5CommitRefusedError.name,
        reason: 'recovery-required',
      });
      expect(recoveryAfterWrites).toEqual(['ws-1']);

      // Transport disconnect that aborts client.signal and surfaces kind: 'cancelled' -> MUST be mayHaveCompleted + afterWrite
      const disconnectAfterWrites: string[] = [];
      const controller = new AbortController();
      const { client: cancelledOnAbortClient, sent: abortSent } =
        makeCreateClient({
          controller,
          reply: () => {
            controller.abort(new Error('transport closed'));
            return Promise.reject(
              new CanopyClientError({
                kind: 'cancelled',
                message: 'Request cancelled by transport shutdown.',
                retry: { kind: 'never' },
              }),
            );
          },
        });
      const disconnectRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(cancelledOnAbortClient),
        unreachableReason: () => 'connection_lost',
        afterWrite: (ws) => {
          disconnectAfterWrites.push(ws);
          return Promise.resolve();
        },
        readCreatedRow: () => Promise.resolve(undefined),
      });
      let abortError: unknown;
      try {
        await disconnectRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        );
      } catch (error) {
        abortError = error;
      }
      const abortTransmittedKey = sentIdempotencyKey(abortSent, 0);
      expect(abortError).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: {
            idempotencyKey: abortTransmittedKey,
            effects: 'unknown',
          },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(disconnectAfterWrites).toEqual(['ws-1']);

      // Non-aborted transport rejection -> MUST also answer mayHaveCompleted
      // with the exact transmitted key and retain it for same-key retry
      const transportAfterWrites: string[] = [];
      const { client: transportErrorClient, sent: transportSent } =
        makeCreateClient({
          reply: () => Promise.reject(new Error('ECONNRESET: socket hang up')),
        });
      const transportRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(transportErrorClient),
        unreachableReason: () => 'connection_lost',
        afterWrite: (ws) => {
          transportAfterWrites.push(ws);
          return Promise.resolve();
        },
        readCreatedRow: () => Promise.resolve(undefined),
      });
      const transportSubmission = randomUUID();
      let transportError: unknown;
      try {
        await transportRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            submissionId: transportSubmission,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        );
      } catch (error) {
        transportError = error;
      }
      const transmittedKey = sentIdempotencyKey(transportSent, 0);
      expect(transportErrorClient.signal.aborted).toBe(false);
      expect(transportError).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: {
            idempotencyKey: transmittedKey,
            effects: 'unknown',
          },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(transportAfterWrites).toEqual(['ws-1']);

      // Retrying the same submission reuses the exact transmitted key
      await expect(
        transportRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            submissionId: transportSubmission,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        ),
      ).rejects.toMatchObject({
        payload: {
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: { idempotencyKey: transmittedKey, effects: 'unknown' },
        },
      });
      expect(transportSent).toHaveLength(2);
      expect(sentIdempotencyKey(transportSent, 1)).toBe(transmittedKey);
    });

    describe('default worktree submissions', () => {
      beforeEach(() => {
        jest.useFakeTimers();
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      type SubmissionResult = Promise<
        SingleRepoWorktreeCreationOutcome | undefined
      >;

      function submissions(): {
        sent: SentInstruction[];
        create: (submissionId?: string) => SubmissionResult;
      } {
        let loseReply = true;
        const { client, sent } = makeCreateClient({
          reply: (_op, params) => {
            if (loseReply) {
              loseReply = false;
              return Promise.reject(new Error('lost reply'));
            }
            return Promise.resolve({
              operationId: 'op-create-1',
              kind: 'core.worktree.create',
              status: 'completed',
              workspaceId: 'ws-1',
              worktreeId: params._meta.idempotencyKey,
              branchName: 'feature',
              setupPhase: 'git-ready',
            });
          },
        });
        const route = createDaemonWorktreeCreateRoute({
          platform: 'linux',
          session: () => Promise.resolve(client),
          unreachableReason: () => null,
          afterWrite: () => Promise.resolve(),
          readCreatedRow: (_workspaceId, id) =>
            Promise.resolve({
              id,
              uuid: id,
              displayName: 'Worktree',
              branchName: 'feature',
              createdAt: '2026-12-19T11:00:00.000Z',
              setupPhase: 'git-ready',
            }),
        });
        return {
          sent,
          create: (submissionId?: string): SubmissionResult =>
            route.createSingleRepo(
              {
                workspaceId: 'ws-1',
                workspaceKind: 'single-repo',
                submissionId,
                branch: { kind: 'default' },
                base: { kind: 'repository-default' },
              },
              { workspaceId: 'ws-1' },
              WINDOW_CALLER,
            ),
        };
      }

      it('replays only the explicit retry, even after a second identical click', async () => {
        const { create, sent } = submissions();
        const original = randomUUID();
        await expect(create(original)).rejects.toMatchObject({
          payload: { code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE },
        });
        jest.advanceTimersByTime(3_599_999);
        const second = await create(randomUUID());
        const replay = await create(original);
        expect(sentIdempotencyKey(sent, 1)).not.toBe(
          sentIdempotencyKey(sent, 0),
        );
        expect(sentIdempotencyKey(sent, 2)).toBe(sentIdempotencyKey(sent, 0));
        expect(replay?.record.worktreeId).not.toBe(second?.record.worktreeId);
      });

      it('reports an expired retry without resending and lets fresh default clicks proceed', async () => {
        const { create, sent } = submissions();
        const original = randomUUID();
        await expect(create(original)).rejects.toMatchObject({
          payload: { code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE },
        });
        jest.advanceTimersByTime(3_600_000);
        await expect(create(original)).rejects.toMatchObject({
          payload: {
            code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
            details: { idempotencyKey: sentIdempotencyKey(sent, 0) },
          },
        });
        expect(sent).toHaveLength(1);
        await expect(create(randomUUID())).resolves.toMatchObject({
          status: 'created',
        });
        expect(sentIdempotencyKey(sent, 1)).not.toBe(
          sentIdempotencyKey(sent, 0),
        );
      });

      it('never infers retries for callers without a submission token', async () => {
        const { create, sent } = submissions();
        await expect(create()).rejects.toMatchObject({
          payload: { code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE },
        });
        await expect(create()).resolves.toMatchObject({ status: 'created' });
        expect(sentIdempotencyKey(sent, 1)).not.toBe(
          sentIdempotencyKey(sent, 0),
        );
      });
    });

    it('wraps result parse failure and success-path afterWrite failure in unknown-outcome handling while preserving the replay key', async () => {
      // 1. Malformed daemon reply (fails CoreWorktreeCreateResultSchema)
      let failMalformed = true;
      const malformedAfterWrites: string[] = [];
      const { client: malformedClient, sent: malformedSent } = makeCreateClient(
        {
          reply: () => {
            if (failMalformed) {
              return Promise.resolve({
                invalid: true,
              } as unknown as CoreWorktreeCreateResult);
            }
            return Promise.resolve({
              operationId: 'op-create-1',
              kind: 'core.worktree.create',
              status: 'completed',
              workspaceId: 'ws-1',
              worktreeId: 'wt-daemon-1',
              branchName: 'feat/daemon-branch',
              setupPhase: 'git-ready',
            });
          },
        },
      );
      const malformedRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(malformedClient),
        unreachableReason: () => null,
        afterWrite: (ws) => {
          malformedAfterWrites.push(ws);
          return Promise.resolve();
        },
        readCreatedRow: () =>
          Promise.resolve({
            id: 'wt-daemon-1',
            uuid: 'wt-daemon-1',
            displayName: 'Daemon WT',
            branchName: 'feat/daemon-branch',
            createdAt: '2026-12-19T11:00:00.000Z',
            setupPhase: 'git-ready',
          }),
      });
      const parseSubmission = randomUUID();
      let parseErr: unknown;
      try {
        await malformedRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            submissionId: parseSubmission,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        );
      } catch (error) {
        parseErr = error;
      }
      const parseKey = sentIdempotencyKey(malformedSent, 0);
      expect(parseErr).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: { idempotencyKey: parseKey, effects: 'unknown' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(malformedAfterWrites).toEqual(['ws-1']);

      // Retry replays exact same key and settles once valid
      failMalformed = false;
      const recoveredParse = await malformedRoute.createSingleRepo(
        {
          workspaceId: 'ws-1',
          submissionId: parseSubmission,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        },
        { workspaceId: 'ws-1' },
        WINDOW_CALLER,
      );
      expect(recoveredParse?.record.worktreeId).toBe('wt-daemon-1');
      expect(sentIdempotencyKey(malformedSent, 1)).toBe(parseKey);

      // 2. Throwing success-path afterWrite
      let failAfterWrite = true;
      const { client: afterWriteClient, sent: afterWriteSent } =
        makeCreateClient();
      const afterWriteRoute = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(afterWriteClient),
        unreachableReason: () => null,
        afterWrite: () =>
          failAfterWrite
            ? Promise.reject(new Error('cache invalidation boom'))
            : Promise.resolve(),
        readCreatedRow: () =>
          Promise.resolve({
            id: 'wt-daemon-1',
            uuid: 'wt-daemon-1',
            displayName: 'Daemon WT',
            branchName: 'feat/daemon-branch',
            createdAt: '2026-12-19T11:00:00.000Z',
            setupPhase: 'git-ready',
          }),
      });
      const afterWriteSubmission = randomUUID();
      let afterWriteErr: unknown;
      try {
        await afterWriteRoute.createSingleRepo(
          {
            workspaceId: 'ws-1',
            submissionId: afterWriteSubmission,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
          },
          { workspaceId: 'ws-1' },
          WINDOW_CALLER,
        );
      } catch (error) {
        afterWriteErr = error;
      }
      const afterWriteKey = sentIdempotencyKey(afterWriteSent, 0);
      expect(afterWriteErr).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          details: { idempotencyKey: afterWriteKey, effects: 'unknown' },
          retry: { kind: 'same_idempotency_key' },
        },
      });

      // Retry replays exact same key and succeeds once afterWrite stops throwing
      failAfterWrite = false;
      const recoveredAfterWrite = await afterWriteRoute.createSingleRepo(
        {
          workspaceId: 'ws-1',
          submissionId: afterWriteSubmission,
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
        },
        { workspaceId: 'ws-1' },
        WINDOW_CALLER,
      );
      expect(recoveredAfterWrite?.record.worktreeId).toBe('wt-daemon-1');
      expect(sentIdempotencyKey(afterWriteSent, 1)).toBe(afterWriteKey);
    });

    it('routes populated workspaces when existingWorktreeIds match persisted rows and keeps unpersisted caller reservations on main', async () => {
      const { client, sent } = makeCreateClient();
      const route = createDaemonWorktreeCreateRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () => Promise.resolve(client),
        unreachableReason: () => null,
        readExistingWorktreeNames: () =>
          Promise.resolve(new Set(['amber-otter', 'cedar-fox'])),
        afterWrite: () => Promise.resolve(),
        readCreatedRow: () =>
          Promise.resolve({
            id: 'wt-daemon-1',
            uuid: 'wt-daemon-1',
            displayName: 'maple-wren',
            branchName: 'feat/daemon-branch',
            createdAt: '2026-12-19T11:00:00.000Z',
            setupPhase: 'git-ready',
          }),
      });

      // Populated workspace (persisted names + UUID ignored as in reserveWorktreeCreation) -> routes
      const outcome = await route.createSingleRepo(
        {
          workspaceId: 'ws-1',
          workspaceKind: 'single-repo',
          branch: { kind: 'default' },
          base: { kind: 'repository-default' },
          existingWorktreeIds: ['amber-otter', randomUUID()],
        },
        {
          workspaceId: 'ws-1',
          existingWorktreeIds: ['amber-otter', randomUUID()],
        },
        WINDOW_CALLER,
      );
      expect(outcome?.record.worktreeId).toBe('wt-daemon-1');
      expect(sent).toHaveLength(1);

      // Extra caller-only name not in persisted worktrees.json -> stays on main pre-effect
      await expect(
        route.createSingleRepo(
          {
            workspaceId: 'ws-1',
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            existingWorktreeIds: ['amber-otter', 'unsaved-local-only'],
          },
          {
            workspaceId: 'ws-1',
            existingWorktreeIds: ['amber-otter', 'unsaved-local-only'],
          },
          WINDOW_CALLER,
        ),
      ).resolves.toBeUndefined();
      expect(sent).toHaveLength(1);
    });

    it('presents definite daemon unavailability and uncertain completion distinctly on stable IPC instead of app.unexpected', async () => {
      const rawSpy = jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      try {
        // 1. Definite unavailable (effects: 'none') -> external.background_service_unavailable
        const latchedRoute = createDaemonWorktreeCreateRoute({
          platform: 'darwin',
          reachable: () => false,
          session: () => Promise.reject(new Error('not called')),
          unreachableReason: () => 'host_unavailable',
          afterWrite: () => Promise.resolve(),
          readCreatedRow: () => Promise.resolve(undefined),
        });
        let unavailableThrown: unknown;
        try {
          await latchedRoute.createSingleRepo(
            {
              workspaceId: 'ws-1',
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
            },
            { workspaceId: 'ws-1' },
            WINDOW_CALLER,
          );
        } catch (error) {
          unavailableThrown = error;
        }
        const unavailableRejection = toIpcRejection(
          IPC_CHANNELS.worktreeCreate,
          unavailableThrown,
        );
        const decodedUnavailable = decodeIpcAppError(
          `Error invoking remote method '${IPC_CHANNELS.worktreeCreate}': ${unavailableRejection.name}: ${unavailableRejection.message}`,
        );
        expect(decodedUnavailable?.appError).toMatchObject({
          code: 'external.background_service_unavailable',
          kind: 'external',
          recovery: 'fix_first',
        });
        expect(decodedUnavailable?.operationFailure).toMatchObject({
          status: 'unavailable',
          code: WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
          retry: { kind: 'same_idempotency_key' },
          effects: 'none',
        });

        // 2. Uncertain completion (effects: 'unknown') -> external.project_change_maybe_saved with worktree copy
        const { client: failClient } = makeCreateClient({
          reply: () => Promise.reject(new Error('lost reply')),
        });
        const uncertainRoute = createDaemonWorktreeCreateRoute({
          platform: 'darwin',
          reachable: () => true,
          session: () => Promise.resolve(failClient),
          unreachableReason: () => 'connection_lost',
          afterWrite: () => Promise.resolve(),
          readCreatedRow: () => Promise.resolve(undefined),
        });
        let unknownThrown: unknown;
        try {
          await uncertainRoute.createSingleRepo(
            {
              workspaceId: 'ws-1',
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
            },
            { workspaceId: 'ws-1' },
            WINDOW_CALLER,
          );
        } catch (error) {
          unknownThrown = error;
        }
        const unknownRejection = toIpcRejection(
          IPC_CHANNELS.worktreeCreate,
          unknownThrown,
        );
        const decodedUnknown = decodeIpcAppError(
          `Error invoking remote method '${IPC_CHANNELS.worktreeCreate}': ${unknownRejection.name}: ${unknownRejection.message}`,
        );
        expect(decodedUnknown?.appError).toMatchObject({
          code: 'external.project_change_maybe_saved',
          kind: 'external',
          recovery: 'fix_first',
          copy: WORKTREE_CREATE_UNCERTAIN_WRITE.copy,
        });
        expect(decodedUnknown?.operationFailure).toMatchObject({
          status: 'unavailable',
          code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
          retry: { kind: 'same_idempotency_key' },
          effects: 'unknown',
        });
      } finally {
        rawSpy.mockRestore();
      }
    });

    it('keeps deferGitSetup requests on main before daemon selection and preserves pending failure and cancellation through the registered route', async () => {
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      const rootDir = realpathSync(
        await mkdtemp(path.join(tmpdir(), 'canopy-corewt-deferred-')),
      );
      const dataDir = path.join(rootDir, 'data');
      const repoPath = path.join(rootDir, 'repo');
      const workspaceId = 'ws-deferred-route';
      await mkdir(dataDir, { recursive: true });
      if (process.platform !== 'win32') {
        chmodSync(dataDir, 0o700);
      }
      initGitRepo(repoPath);

      process.env.CANOPY_DATA_DIR = dataDir;
      const w5Host = startW5TestCommitLogHost({
        root: path.dirname(getWorkspaceIndexFilePath()),
        logDirectory: path.join(dataDir, 'w5'),
      });
      const closeStoreSide = await installW5StoreSide('daemon', {
        host: w5Host,
        root: path.dirname(getWorkspaceIndexFilePath()),
        setDaemonOwned: () => undefined,
      });
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: workspaceId,
            name: 'Deferred Route',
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
        worktrees: [],
      });

      // CAN-6995: the compiled rows hand chats to core-daemon, so the
      // cancelling archive's chat queue half needs main's registry to name
      // this workspace's type, and its chat fence and wipe go to the daemon.
      // No daemon runs here, so the route names it and the stub daemon
      // answers, as worktree-creation.integration.test.ts's own suite does.
      const { registerWorkspaceTypes } = await import('../workspace-registry');
      const { createChatScopeDeletion, setChatScopeDeletionForTests } =
        await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
      const { createChatScopeRoute } =
        await import('../../canopy-runtime/daemon-chat-scope-route');
      const { stubDaemonChatScopeWrite } =
        await import('../../__tests__/helpers/chat-state-service-fixture');
      registerWorkspaceTypes(new Map([[workspaceId, 'single-repo']]));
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

      const uninstallRowSource = installDesktopWorktreeRowSource();
      const runtime = createDesktopRuntime();
      // Register a LATCHED route (reachable: () => false) to prove deferGitSetup
      // exits BEFORE daemon selection and never sends to or fails on the daemon.
      const sessionSpy = jest.fn(() =>
        Promise.reject(new Error('daemon session must not be opened')),
      );
      const unregister = registerDaemonWorktreeCreateRoute(
        createDaemonWorktreeCreateRoute({
          platform: process.platform === 'win32' ? 'win32' : 'darwin',
          reachable: () => false,
          session: sessionSpy,
          unreachableReason: () => 'host_unavailable',
          afterWrite: () => Promise.resolve(),
          readCreatedRow: () => Promise.resolve(undefined),
        }),
      );

      const spies: jest.SpyInstance[] = [];
      try {
        // 1. Failure through the registered route: returns git-pending immediately,
        // settles failed with healthIssue, starts no setup, keeps recovery row.
        const failedEvents: unknown[] = [];
        const failedSettled: string[] = [];
        const setupStarts: unknown[] = [];
        spies.push(
          jest
            .spyOn(worktreeGit, 'createWorktreeFromStartPoint')
            .mockRejectedValueOnce(new Error('fatal: simulated worktree add')),
          jest
            .spyOn(worktreeGit, 'createWorktree')
            .mockRejectedValueOnce(new Error('fatal: simulated worktree add')),
        );

        const failedOutcome = await projectedWorkspaceLifecycleCommands({
          dispatcher: runtime,
          caller: WINDOW_CALLER,
        }).createWorktree(
          {
            workspaceId,
            branchName: 'feat/deferred-fail',
          },
          () =>
            createWorktreeFromSelection({
              workspaceId,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName: 'feat/deferred-fail' },
              base: { kind: 'repository-default' },
              deferGitSetup: true,
              startPostCreateSetup: true,
              startProjectPostCreateSetup: (args) => {
                setupStarts.push(args);
                return Promise.resolve();
              },
              onGitFailed: (ev) => failedEvents.push(ev),
              onGitSetupSettled: (ev) => failedSettled.push(ev.outcome),
            }),
        );

        expect(failedOutcome.record.setupPhase).toBe('git-pending');
        await settleDetachedWork();
        expect(sessionSpy).not.toHaveBeenCalled();
        expect(failedSettled).toEqual(['failed']);
        expect(failedEvents).toEqual([
          expect.objectContaining({
            projectId: workspaceId,
            worktreeId: failedOutcome.record.worktreeId,
            error: 'fatal: simulated worktree add',
            healthIssue: expect.objectContaining({
              code: 'git-error',
              status: 'broken',
              gitError: 'fatal: simulated worktree add',
            }) as unknown,
          }),
        ]);
        expect(setupStarts).toEqual([]);
        const rowsAfterFailure = await readWorkspaceWorktrees(workspaceId);
        expect(
          rowsAfterFailure.find(
            (r) => r.uuid === failedOutcome.record.worktreeId,
          ),
        ).toMatchObject({
          uuid: failedOutcome.record.worktreeId,
          branchName: 'feat/deferred-fail',
          setupPhase: 'git-pending',
          creation: { state: 'recovery-required', phase: 'git-setup' },
        });

        // 2. Cancellation through the registered route: returns git-pending,
        // cancels while Git is in flight, cleans up row/checkout, settles cancelled.
        for (const spy of spies.splice(0)) spy.mockRestore();
        const realCreateWorktree = worktreeGit.createWorktree;
        let markHeld!: () => void;
        const holding = new Promise<void>((resolve) => {
          markHeld = resolve;
        });
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        spies.push(
          jest
            .spyOn(worktreeGit, 'createWorktree')
            .mockImplementation(async (...args) => {
              markHeld();
              await gate;
              return realCreateWorktree(...args);
            }),
        );

        const cancelledSettled: string[] = [];
        const cancelledReady: unknown[] = [];
        let cancelledDone!: () => void;
        const cancelledOnce = new Promise<void>((resolve) => {
          cancelledDone = resolve;
        });
        try {
          const cancelledOutcome = await projectedWorkspaceLifecycleCommands({
            dispatcher: runtime,
            caller: WINDOW_CALLER,
          }).createWorktree(
            {
              workspaceId,
              branchName: 'feat/deferred-cancel',
            },
            () =>
              createWorktreeFromSelection({
                workspaceId,
                workspaceKind: 'single-repo',
                branch: { kind: 'new', branchName: 'feat/deferred-cancel' },
                base: { kind: 'repository-default' },
                deferGitSetup: true,
                startPostCreateSetup: true,
                startProjectPostCreateSetup: (args) => {
                  setupStarts.push(args);
                  return Promise.resolve();
                },
                onGitReady: (ev) => cancelledReady.push(ev),
                onGitSetupSettled: (ev) => {
                  cancelledSettled.push(ev.outcome);
                  cancelledDone();
                },
              }),
          );

          expect(cancelledOutcome.record.setupPhase).toBe('git-pending');
          await holding;
          await worktreeService.archiveSingleRepoWorktree({
            workspaceId,
            worktreeId: cancelledOutcome.record.worktreeId,
            retainAsArchivedContainer: false,
          });
          releaseGate();
          await cancelledOnce;
          await settleDetachedWork();

          expect(sessionSpy).not.toHaveBeenCalled();
          expect(cancelledSettled).toEqual(['cancelled']);
          expect(cancelledReady).toEqual([]);
          expect(setupStarts).toEqual([]);
          expect(
            existsSync(
              getWorktreeDir(workspaceId, cancelledOutcome.record.worktreeId),
            ),
          ).toBe(false);
          const rowsAfterCancel = await readWorkspaceWorktrees(workspaceId);
          expect(
            rowsAfterCancel.find(
              (r) => r.uuid === cancelledOutcome.record.worktreeId,
            ),
          ).toBeUndefined();
        } finally {
          releaseGate();
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
        unregister();
        await runtime.shutdown().catch(() => undefined);
        uninstallRowSource();
        setChatScopeDeletionForTests();
        registerWorkspaceTypes(new Map());
        await closeStoreSide().catch(() => undefined);
        __setDesktopW5FileStoreForTests(undefined);
        await w5Host.shutdown().catch(() => undefined);
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(rootDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }, 30_000);

    it('routes end-to-end through production registration and projection against a real framed startCanopyDaemon (including disconnect)', async () => {
      const originalDataDir = process.env.CANOPY_DATA_DIR;
      const rootDir = realpathSync(
        await mkdtemp(path.join(tmpdir(), 'canopy-corewt-e2e-')),
      );
      const dataDir = path.join(rootDir, 'data');
      const repoPath = path.join(rootDir, 'repo');
      const workspaceId = 'ws-framed-e2e';
      await mkdir(dataDir, { recursive: true });
      if (process.platform !== 'win32') {
        chmodSync(dataDir, 0o700);
      }
      initGitRepo(repoPath);

      process.env.CANOPY_DATA_DIR = dataDir;
      // Canonical versioned W5 fixtures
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
      const existingWorktreeUuid = randomUUID();
      await writeJson(getWorkspaceWorktreesFilePath(workspaceId), {
        version: 2,
        worktrees: [
          {
            uuid: existingWorktreeUuid,
            displayName: 'amber-otter',
            branchName: 'existing/work',
            createdAt: '2026-12-19T10:00:00.000Z',
            setupPhase: 'git-ready',
          },
        ],
      });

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

      let ownerClient:
        | Awaited<ReturnType<typeof connectCanopyClient>>
        | undefined;
      let client: ElectronDaemonClient | undefined;
      const uninstallRowSource = installDesktopWorktreeRowSource();
      const runtime = createDesktopRuntime();
      const spies: jest.SpyInstance[] = [];
      let unregisterRoute: (() => void) | undefined;
      const lifecycleChanges: WorktreeLifecycleChange[] = [];
      const unsubscribeLifecycle = subscribeWorktreeLifecycleChanges((c) => {
        lifecycleChanges.push(c);
      });
      const gitReadyHooks: WorktreeGitReadyHookEvent[] = [];
      const unregisterGitReadyHook = registerWorktreeGitReadyHook((ev) => {
        gitReadyHooks.push(ev);
      });

      try {
        const endpoint = daemonEndpointFor(daemon, dataRootHash);
        // Publish an empty desktop owner mutation-fence snapshot so the real
        // daemon admits core.worktree.create on the proven peer connection.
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
        ownerClient = owner;
        await owner.instruction('core.client.lease.acquire', {
          clientInstanceId: 'electron-main:owner',
          interfaceKind: 'desktop',
          label: 'desktop',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 15_000,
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

        client = await connectCanopyClient({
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
        for (const operation of [
          'core.worktree.create',
          'core.worktree.recovery.list',
          'core.worktree.removalAdmission.check',
          'core.worktree.branchNaming.run',
          'core.worktree.repo.add',
        ] as const) {
          expect(client.manifest.has('operations', operation)).toBe(true);
        }
        await client.instruction('core.client.lease.acquire', {
          clientInstanceId: 'electron-main:worktree-create',
          interfaceKind: 'desktop',
          label: 'Worktree Create E2E',
          interactive: true,
          foreground: true,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });

        const liveClient = client;
        spies.push(
          jest
            .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
            .mockReturnValue({
              get: () => Promise.resolve({ client: liveClient }),
            } as unknown as ReturnType<
              typeof electronDaemonAccess.getElectronDaemonConnections
            >),
          jest
            .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
            .mockResolvedValue({
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            } as unknown as Awaited<
              ReturnType<
                typeof electronDaemonAccess.getElectronDaemonFilesContext
              >
            >),
          jest
            .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
            .mockReturnValue({
              isLatched: () => false,
              setConsumerEnabled: jest.fn(),
              noteFallback: jest.fn(),
            } as unknown as ReturnType<
              typeof electronDaemonHealth.getElectronDaemonHealth
            >),
        );

        const tracked: Promise<unknown>[] = [];
        unregisterRoute = registerDesktopDaemonWorktreeCreateRoute(
          (pending) => {
            tracked.push(pending);
          },
        );

        // Never-blocking deferred setup script
        let resolveSetup!: () => void;
        let setupFinished = false;
        const setupDeferred = new Promise<void>((resolve) => {
          resolveSetup = (): void => {
            setupFinished = true;
            resolve();
          };
        });
        let setupStartedCount = 0;
        const onGitReadyEvents: Array<{
          projectId: string;
          worktreeId: string;
          branchName: string;
        }> = [];
        const onGitSetupSettledEvents: string[] = [];

        // Populated workspace create using the real IPC request shape
        // (`existingWorktreeIds` carrying the existing worktree's display name)
        const outcome = await projectedWorkspaceLifecycleCommands({
          dispatcher: runtime,
          caller: WINDOW_CALLER,
        }).createWorktree(
          {
            workspaceId,
            branchName: 'feat/framed-e2e',
            baseBranch: 'main',
          },
          () =>
            createWorktreeFromSelection({
              workspaceId,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName: 'feat/framed-e2e' },
              base: { kind: 'branch', baseBranch: 'main' },
              existingWorktreeIds: ['amber-otter'],
              deferGitSetupOnMain: true,
              startPostCreateSetup: true,
              startProjectPostCreateSetup: () => {
                setupStartedCount += 1;
                return setupDeferred;
              },
              onGitReady: (ev) => {
                onGitReadyEvents.push({
                  projectId: ev.projectId,
                  worktreeId: ev.worktreeId,
                  branchName: ev.branchName,
                });
              },
              onGitSetupSettled: (ev) => {
                onGitSetupSettledEvents.push(ev.outcome);
              },
            }),
        );

        // Response resolved while setupDeferred is still pending
        expect(setupFinished).toBe(false);
        expect(outcome.status).toBe('created');
        expect(outcome.record.branchName).toBe('feat/framed-e2e');
        expect(outcome.record.setupPhase).toBe('git-ready');
        expect(tracked).toHaveLength(1);

        // Persisted W5 row and real Git checkout match committed identity,
        // preserving the existing worktree and avoiding its display name
        const rawList = JSON.parse(
          await readFile(getWorkspaceWorktreesFilePath(workspaceId), 'utf8'),
        ) as {
          version: number;
          worktrees: Array<{
            uuid: string;
            displayName: string;
            branchName: string;
            createdAt: string;
          }>;
        };
        expect(rawList.version).toBe(2);
        expect(rawList.worktrees).toHaveLength(2);
        const committedRow = rawList.worktrees.find(
          (row) => row.uuid === outcome.record.worktreeId,
        );
        expect(committedRow).toBeDefined();
        expect(committedRow?.uuid).not.toBe(existingWorktreeUuid);
        expect(committedRow?.displayName).not.toBe('amber-otter');
        expect(outcome.record.createdAt).toBe(committedRow?.createdAt);
        expect(outcome.response.displayName).toBe(committedRow?.displayName);
        expect(
          existsSync(getWorktreeDir(workspaceId, outcome.record.worktreeId)),
        ).toBe(true);

        // Release the deferred setup script so settleDetachedWork() drains
        // both detached setup and publishWorktreeGitReady.
        resolveSetup();
        await settleDetachedWork();
        expect(setupStartedCount).toBe(1);
        expect(lifecycleChanges).toContain('worktree-list-membership');
        expect(onGitReadyEvents).toEqual([
          {
            projectId: workspaceId,
            worktreeId: outcome.record.worktreeId,
            branchName: 'feat/framed-e2e',
          },
        ]);
        expect(gitReadyHooks).toContainEqual(
          expect.objectContaining({
            projectId: workspaceId,
            worktreeId: outcome.record.worktreeId,
            branchName: 'feat/framed-e2e',
            workspaceKind: 'single-repo',
          }),
        );
        expect(onGitSetupSettledEvents).toEqual(['ready']);

        // Committed reply loss followed by retry on a default-branch create:
        // attempt 1 commits on the real framed daemon and loses its reply;
        // attempt 2 replays the exact same idempotency key -> ONE worktree and ONE checkout.
        const realInstruction = liveClient.instruction.bind(liveClient);
        const replaySentKeys: string[] = [];
        let dropReplyOnce = true;
        const replyLossClient: DaemonWorktreeCreateClient = {
          signal: liveClient.signal,
          manifest: liveClient.manifest,
          instruction: async (op, params, callOpts) => {
            replaySentKeys.push(params._meta.idempotencyKey);
            const result = await realInstruction(op, params, callOpts);
            if (dropReplyOnce) {
              dropReplyOnce = false;
              throw new Error('simulated reply loss after daemon commit');
            }
            return result;
          },
        };
        const replayRoute = createDaemonWorktreeCreateRoute({
          platform: process.platform === 'win32' ? 'win32' : 'darwin',
          reachable: () => true,
          session: () => Promise.resolve(replyLossClient),
          unreachableReason: () => 'connection_lost',
          readExistingWorktreeNames: async (wsId) =>
            new Set(
              (
                await readWorkspaceWorktrees(wsId, {
                  persistRemovalCleanup: false,
                })
              ).map((r) => r.displayName),
            ),
          afterWrite: () => Promise.resolve(),
          readCreatedRow: async (wsId, wtId) =>
            (
              await readWorkspaceWorktrees(wsId, {
                persistRemovalCleanup: false,
              })
            ).find((r) => r.uuid === wtId),
        });
        const worktreesRoot = path.dirname(
          getWorktreeDir(workspaceId, outcome.record.worktreeId),
        );
        const checkoutsBeforeReplay = (await readdir(worktreesRoot)).length;
        const rowsBeforeReplay = (await readWorkspaceWorktrees(workspaceId))
          .length;

        const replaySubmission = randomUUID();
        let lostReplyError: unknown;
        try {
          await replayRoute.createSingleRepo(
            {
              workspaceId,
              submissionId: replaySubmission,
              workspaceKind: 'single-repo',
              branch: { kind: 'default' },
              base: { kind: 'repository-default' },
              existingWorktreeIds: [
                'amber-otter',
                outcome.response.displayName,
              ],
            },
            {
              workspaceId,
              existingWorktreeIds: [
                'amber-otter',
                outcome.response.displayName,
              ],
            },
            WINDOW_CALLER,
          );
        } catch (error) {
          lostReplyError = error;
        }
        expect(replaySentKeys).toHaveLength(1);
        expect(lostReplyError).toMatchObject({
          payload: {
            kind: 'unavailable',
            code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
            details: {
              idempotencyKey: replaySentKeys[0],
              effects: 'unknown',
            },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        // Attempt 1 committed on the daemon before reply loss
        const rowsAfterLoss = await readWorkspaceWorktrees(workspaceId);
        expect(rowsAfterLoss).toHaveLength(rowsBeforeReplay + 1);
        expect((await readdir(worktreesRoot)).length).toBe(
          checkoutsBeforeReplay + 1,
        );

        // Retry the exact same default-branch submission: replays the held key
        // and returns the single committed worktree with no second checkout.
        const replayedOutcome = await replayRoute.createSingleRepo(
          {
            workspaceId,
            submissionId: replaySubmission,
            workspaceKind: 'single-repo',
            branch: { kind: 'default' },
            base: { kind: 'repository-default' },
            existingWorktreeIds: ['amber-otter', outcome.response.displayName],
          },
          {
            workspaceId,
            existingWorktreeIds: ['amber-otter', outcome.response.displayName],
          },
          WINDOW_CALLER,
        );
        expect(replaySentKeys).toHaveLength(2);
        expect(replaySentKeys[1]).toBe(replaySentKeys[0]);
        expect(replayedOutcome?.status).toBe('created');
        const rowsAfterRetry = await readWorkspaceWorktrees(workspaceId);
        expect(rowsAfterRetry).toHaveLength(rowsBeforeReplay + 1);
        expect((await readdir(worktreesRoot)).length).toBe(
          checkoutsBeforeReplay + 1,
        );
        expect(
          rowsAfterRetry.find(
            (r) => r.uuid === replayedOutcome?.record.worktreeId,
          ),
        ).toBeDefined();

        // Exercise actual CanopyClient transport disconnect while an instruction
        // is genuinely pending (client.close() runs CanopyClient.shutdown(),
        // aborting client.signal before failing pending calls).
        const disconnectAfterWrites: string[] = [];
        const disconnectingClient: DaemonWorktreeCreateClient = {
          signal: liveClient.signal,
          manifest: liveClient.manifest,
          instruction: (op, params, callOpts) => {
            const pending = realInstruction(op, params, callOpts);
            void liveClient.close();
            return pending;
          },
        };
        const disconnectRoute = createDaemonWorktreeCreateRoute({
          platform: process.platform === 'win32' ? 'win32' : 'darwin',
          reachable: () => true,
          session: () => Promise.resolve(disconnectingClient),
          unreachableReason: () => 'connection_lost',
          afterWrite: (ws) => {
            disconnectAfterWrites.push(ws);
            return Promise.resolve();
          },
          readCreatedRow: () => Promise.resolve(undefined),
        });
        await expect(
          disconnectRoute.createSingleRepo(
            {
              workspaceId,
              workspaceKind: 'single-repo',
              branch: { kind: 'new', branchName: 'feat/disconnected-call' },
              base: { kind: 'repository-default' },
            },
            { workspaceId },
            WINDOW_CALLER,
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
            details: { effects: 'unknown' },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(liveClient.signal.aborted).toBe(true);
        expect(disconnectAfterWrites).toEqual([workspaceId]);
      } finally {
        unregisterRoute?.();
        unsubscribeLifecycle();
        unregisterGitReadyHook();
        for (const spy of spies) spy.mockRestore();
        await client?.close().catch(() => undefined);
        await ownerClient?.close().catch(() => undefined);
        await daemon.stop('test').catch(() => undefined);
        await runtime.shutdown().catch(() => undefined);
        uninstallRowSource();
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(rootDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }, 30_000);
  });
}
