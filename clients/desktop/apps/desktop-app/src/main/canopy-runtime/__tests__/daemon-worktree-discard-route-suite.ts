/**
 * CAN-9912 L6: desktop daemon route & cross-implementation golden suite for
 * `workspace:delete-discard-describe` (Path B wired),
 * `worktree:discard-describe` (wired), and
 * `worktree:discard` (wired).
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { connectCanopyClient } from '@canopy/core-client/node';
import { CANOPY_RUNTIME_QUERY_DEFINITIONS } from '@canopy/core-runtime';
import { w5IndexImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  discardWorktreeInCore,
  type W5DiscardPorts,
} from '@canopy/core-runtime/node/w5/worktree-removal';
import type { W5WorktreeRemovalHostTypes } from '@canopy/core-runtime/node/w5/worktree-removal-host-port';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type ProjectDeletionDiscardDescription,
  type WorktreeDiscardDescription,
  type WorktreeDiscardResult,
} from '@canopy/desktop-shared/types';
import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_DISCARD_GRANTS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_DISCARD_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import {
  DAEMON_WORKTREE_DISCARD_CLIENT_ID,
  DAEMON_WORKTREE_DISCARD_PLATFORMS,
  describeProjectDeletionDiscardThroughDaemon,
  describeWorktreeDiscardThroughDaemon,
  discardWorktreeThroughDaemon,
  deleteWorkspaceThroughDaemon,
} from '../../lib/daemon-worktree-discard-route';
import * as daemonAccess from '../electron-daemon-access';
import * as daemonHealth from '../electron-daemon-health';
import * as splitLockService from '../../services/split-lock-service';
import { registerWorktreeDiscardHandlers } from '../../ipc/worktree-discard';
import { READ_ONLY_SCOPE_ERROR } from '../../lib/read-only-scope';
import {
  finish as finishElectronDiscard,
  inspectWorktreeDiscard as inspectElectronWorktreeDiscard,
} from '../../lib/worktree-discard';
import type { DesktopCanopyDispatcher } from '../desktop-runtime';

const execFileAsync = promisify(execFile);

const DAEMON_DEFINITIONS = {
  queries: {
    ...CANOPY_RUNTIME_QUERY_DEFINITIONS,
  },
  instructions: {
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKTREE_DISCARD_INSTRUCTION_DEFINITIONS,
    'core.workspace.delete':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.delete'],
  },
  streams: {},
};

const SAMPLE_DISCARD_DESCRIPTION: WorktreeDiscardDescription = {
  version: 1,
  workspaceId: 'ws-route-1',
  worktreeId: '11111111-1111-4111-8111-111111111111',
  createdAt: '2026-12-19T10:00:00.000Z',
  status: 'discardable',
  causes: ['source-gone'],
  sources: [
    {
      repoId: '__single_repo__',
      path: '/tmp/missing-repo',
      state: 'gone-absent',
    },
  ],
  targets: [
    {
      kind: 'live-checkout',
      path: '/tmp/ws/worktrees/feat-1',
      identity: '1:2:3',
      identityVerified: false,
      reason: 'source-gone',
    },
  ],
  alsoDeleted: ['chats', 'plans', 'attachments', 'cost-history'],
  preserved: ['source-working-files', 'branches'],
  mayRemain: [{ kind: 'git-registration', repoId: '__single_repo__' }],
  confirmation: 'a'.repeat(64),
};

const SAMPLE_PROJECT_DELETION_DESCRIPTION: ProjectDeletionDiscardDescription = {
  version: 1,
  workspaceId: 'ws-route-1',
  status: 'discardable',
  items: [
    {
      worktreeName: 'feat/1',
      description: SAMPLE_DISCARD_DESCRIPTION,
    },
  ],
};

const SAMPLE_DISCARD_RESULT: WorktreeDiscardResult = {
  status: 'discarded',
  removed: ['live-checkout'],
  gitCleanup: [{ repoId: '__single_repo__', status: 'skipped' }],
  warnings: [],
};

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  });
  return stdout.trim();
}

async function createSeededRepo(root: string, name: string): Promise<string> {
  const repoPath = path.join(root, name);
  await mkdir(repoPath, { recursive: true });
  await git(repoPath, ['init', '-b', 'main']);
  await git(repoPath, ['config', 'user.name', 'Canopy Test']);
  await git(repoPath, ['config', 'user.email', 'test@canopy.example']);
  await git(repoPath, ['config', 'commit.gpgsign', 'false']);
  await writeFile(path.join(repoPath, 'README.md'), 'hello\n', 'utf8');
  await git(repoPath, ['add', 'README.md']);
  await git(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

interface CrossImplHostTypes extends W5WorktreeRemovalHostTypes {
  readonly discardPlan: NonNullable<
    Awaited<ReturnType<typeof inspectElectronWorktreeDiscard>>['plan']
  >;
  readonly retainedArchive: NonNullable<
    Awaited<ReturnType<typeof inspectElectronWorktreeDiscard>>['retained']
  >;
  readonly attention: null;
  readonly turnDiffRepo: string;
  readonly finalizeContext: null;
}

/**
 * Runs the real `discardWorktreeInCore` binding + envelope flow backed by
 * Electron main's real `inspectWorktreeDiscard`, returning whether
 * `discardWorktreeInCore` accepted the daemon confirmation (vs refusing as
 * `changed`).
 */
async function submitConfirmationToElectronExecutor(request: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly confirmation: string;
}): Promise<{
  readonly result: WorktreeDiscardResult;
  readonly bindingAccepted: boolean;
}> {
  let bindingAccepted = false;
  const ports: W5DiscardPorts<CrossImplHostTypes, Record<string, never>> = {
    host: {
      captureAttention: () => Promise.resolve(null),
      resolveAttention: () => Promise.resolve(undefined),
      async inspectDiscard({ workspaceId, worktreeId }, opts) {
        const inspection = await inspectElectronWorktreeDiscard(
          workspaceId,
          worktreeId,
          opts.retainedArchives === true ? { retainedArchives: true } : {},
        );
        const { plan } = inspection;
        return {
          description: inspection.description,
          ...(plan
            ? {
                plan: {
                  view: {
                    createdAt: plan.createdAt,
                    hasRow: plan.row !== null,
                    capturedKeys: {
                      storageKey: plan.captured.storageKey,
                      checkoutName: plan.captured.checkoutName,
                    },
                    containerId: plan.containerId,
                    targets: plan.targets.map((target) => target.kind),
                    sources: plan.sources.map(({ repoId, state }) => ({
                      repoId,
                      state,
                    })),
                    ...(plan.supersede ? { supersede: plan.supersede } : {}),
                    ...(plan.resume ? { resume: plan.resume } : {}),
                  },
                  ref: plan,
                },
              }
            : {}),
          ...(inspection.retained ? { retained: inspection.retained } : {}),
        };
      },
      checkDiscardAdmission: () => null,
      refusedDescription: (description, reason, retry) => {
        const { confirmation: _ignored, ...rest } = description;
        void _ignored;
        return finishElectronDiscard({
          ...rest,
          status: 'refused',
          refusal: { reason, ...(retry ? { retry } : {}) },
        }).description;
      },
      verifyQuarantineSnapshots: () => Promise.resolve('mismatch'),
      discardOwnedPaths: () => [],
      readRowCreatedAt: () => Promise.resolve(null),
      removeDiscardTarget: () => Promise.resolve(undefined),
      cleanUpDiscardGitMetadata: () => Promise.resolve([]),
      describeGitCleanup: () => ({ warning: null, status: 'skipped' }),
      retainedManifestExists: () => Promise.resolve(false),
      withWorkspaceArchiveLock: (_workspaceId, work) => work(),
      withContainerOperationLock: (_target, work) => work(),
      discardRetainedArchive: () =>
        Promise.resolve({
          removed: [],
          gitCleanup: [],
          warnings: [],
        }),
      notifyRetainedArchiveDeleted: () => undefined,
      retryTemporaryWorkspaceDeletion: () => Promise.resolve(null),
      setPhase: () => undefined,
      markSetupCancellation: () => undefined,
      failRemoval: (_target, _createdAt, error): never => {
        throw error;
      },
      withCapturedKeys: (_plan, work) => work(),
      withRemovalVerification: (_target, work) => work(),
      cleanupPipelines: () =>
        Promise.resolve({ warnings: [], failedRelocationIds: [] }),
      turnDiffRepos: () => [],
      cleanupTurnDiffRefs: () => Promise.resolve(undefined),
      discardFinalizeContext: () => null,
    },
    runner: {
      runDiscard: (_input, body) => {
        bindingAccepted = true;
        return body({
          step: (_phase, work) => work(),
          canonicalRemoval: (_phase, work) => work(),
          cleanup: (_phase, work) => work(),
          resumable: (_phase, work) => work(),
          stepFreeChildren: (work) => work(),
          markCleanupRequired: () => undefined,
          operationId: () => 'op-test',
          acknowledgeCaptureRefusal: () => undefined,
        });
      },
    },
    journal: {
      retireSuperseded: () => Promise.resolve(undefined),
    },
    live: {
      holdFences: (work) => work(),
      fenceWorktree: () => Promise.resolve(undefined),
      releaseWorktreeFence: () => Promise.resolve(undefined),
      commitWorktreeFence: () => Promise.resolve(undefined),
      drainWorktree: (_target, opts) => {
        opts?.onSessionsDestroyed?.();
        return Promise.resolve(undefined);
      },
      purgeObservability: () => Promise.resolve(undefined),
    },
    envelope: {
      host: {
        withFailureTelemetry: (_target, _opts, work) => work(),
        withWorktreeListStorageAdmission: (work) => work(),
        withRemovalPending: (_target, work) => work(),
        withWriterTracking: (_target, work) => work(),
        withDiagnosticScope: (work) => work(),
        withScopeDeletion: (_target, work) => work(),
        withQueueDeletion: (_target, work) =>
          work({
            markSessionsDestroyed: () => undefined,
            commit: () => undefined,
          }),
        withBrowserRetirementPrepared: (_target, _defer, work) =>
          work(() => Promise.resolve(undefined)),
        withArchiveDrain: (_target, work) => work(),
      },
      options: {},
    },
    finalize: {
      host: {
        setPhase: () => undefined,
        countArchivedExecutions: () => Promise.resolve(0),
        assertSourceGeneration: () => Promise.resolve(undefined),
        commitManifest: () => Promise.resolve(undefined),
        notifyArchived: () => undefined,
        commitBrowserRetirement: () => Promise.resolve([]),
        cleanupPersistedData: () => Promise.resolve([]),
        cleanupCompatibilitySymlinks: () => Promise.resolve([]),
        publishArchivedContainer: () => Promise.resolve([]),
        refuseUnlessListAuthoritative: () => Promise.resolve(undefined),
        withCommitScope: (_ctx, work) => work(),
        consumeSetupCancellation: () => undefined,
        endSetups: () => undefined,
        notifyRemovalCommitted: () => undefined,
        retireDeferredBrowserProfile: () =>
          Promise.resolve({
            warnings: [],
            cleanupRequired: false,
          }),
        retryTemporaryWorkspaceDeletion: () => Promise.resolve(null),
        warningRequiresCleanup: () => false,
      },
      decisions: {
        applyReservedWorktreeRemoval: () => Promise.resolve(false),
        applyArchivedWorktreeRowRemoval: () => Promise.resolve(false),
        applyArchiveCleanupTombstone: () => Promise.resolve(undefined),
      },
      completeGitCapture: () => Promise.resolve(undefined),
    },
  };

  const result = await discardWorktreeInCore(ports, request);
  return { result, bindingAccepted };
}

export function registerWorktreeDiscardRouteSuite(): void {
  describe('daemon worktree discard route (CAN-9912 L6)', () => {
    const spies: jest.SpyInstance[] = [];
    const cleanupDirs: string[] = [];
    const daemons: RunningCanopyDaemon[] = [];

    afterEach(async () => {
      while (spies.length > 0) spies.pop()?.mockRestore();
      while (daemons.length > 0) {
        await daemons.pop()?.stop('test');
      }
      while (cleanupDirs.length > 0) {
        const dir = cleanupDirs.pop();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    });

    it('enables macOS, Linux, and Windows (win32: true)', () => {
      expect(DAEMON_WORKTREE_DISCARD_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes describeProjectDeletionDiscard, describeWorktreeDiscard, and discardWorktree to core-daemon with proven peer grants', async () => {
      const steps = [
        { kind: 'opened', sessionId: randomUUID() },
        { kind: 'discard' },
        { kind: 'done' },
      ];
      const instruction = jest.fn((method: string) => {
        if (method === 'core.workspace.removal.hostStep')
          return Promise.resolve(steps.shift());
        if (method === 'core.workspace.delete.discard.describe') {
          return Promise.resolve(SAMPLE_PROJECT_DELETION_DESCRIPTION);
        }
        if (method === 'core.worktree.discard.describe') {
          return Promise.resolve(SAMPLE_DISCARD_DESCRIPTION);
        }
        if (method === 'core.worktree.discard') {
          return Promise.resolve(SAMPLE_DISCARD_RESULT);
        }
        return Promise.reject(new Error(`Unexpected method ${method}`));
      });
      const getConnection = jest.fn(() =>
        Promise.resolve({
          client: { instruction },
        }),
      );
      spies.push(
        jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
        } as unknown as ReturnType<
          typeof daemonHealth.getElectronDaemonHealth
        >),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: 'auth-test',
          } as Awaited<
            ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
          >),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: getConnection,
          } as unknown as ReturnType<
            typeof daemonAccess.getElectronDaemonConnections
          >),
      );

      const wsResult = await describeProjectDeletionDiscardThroughDaemon(
        'ws-route-1',
        { retainedArchives: true },
      );
      expect(wsResult).toEqual(SAMPLE_PROJECT_DELETION_DESCRIPTION);
      expect(getConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({
          clientInstanceId: DAEMON_WORKTREE_DISCARD_CLIENT_ID,
          grants: [CORE_WORKTREE_DISCARD_GRANTS.describe],
        }),
        expect.any(Object),
      );
      expect(instruction).toHaveBeenLastCalledWith(
        'core.workspace.delete.discard.describe',
        { workspaceId: 'ws-route-1', retainedArchives: true },
        expect.any(Object),
      );

      const wtDesc = await describeWorktreeDiscardThroughDaemon(
        'ws-route-1',
        '11111111-1111-4111-8111-111111111111',
        { retainedArchives: true },
      );
      expect(wtDesc).toEqual(SAMPLE_DISCARD_DESCRIPTION);
      expect(instruction).toHaveBeenLastCalledWith(
        'core.worktree.discard.describe',
        {
          workspaceId: 'ws-route-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          retainedArchives: true,
        },
        expect.any(Object),
      );

      const execute = jest.fn(() => Promise.resolve(SAMPLE_DISCARD_RESULT));
      const discardResult = await discardWorktreeThroughDaemon(
        {
          workspaceId: 'ws-route-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          confirmation: 'a'.repeat(64),
        },
        execute,
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(discardResult).toEqual(SAMPLE_DISCARD_RESULT);
      expect(getConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({
          clientInstanceId: DAEMON_WORKTREE_DISCARD_CLIENT_ID,
          grants: [CORE_WORKTREE_DISCARD_GRANTS.execute],
        }),
        expect.any(Object),
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.worktree.discard',
        {
          workspaceId: 'ws-route-1',
          worktreeId: '11111111-1111-4111-8111-111111111111',
          confirmation: 'a'.repeat(64),
        },
        expect.any(Object),
      );
    });

    it('fails closed when daemon health is latched (no in-process fallback)', async () => {
      spies.push(
        jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => true,
        } as unknown as ReturnType<
          typeof daemonHealth.getElectronDaemonHealth
        >),
      );

      await expect(
        describeProjectDeletionDiscardThroughDaemon('ws-route-1'),
      ).rejects.toThrow(/background service is unavailable/i);
      await expect(
        describeWorktreeDiscardThroughDaemon(
          'ws-route-1',
          '11111111-1111-4111-8111-111111111111',
        ),
      ).rejects.toThrow(/background service is unavailable/i);
      await expect(
        discardWorktreeThroughDaemon(
          {
            workspaceId: 'ws-route-1',
            worktreeId: '11111111-1111-4111-8111-111111111111',
            confirmation: 'a'.repeat(64),
          },
          jest.fn(),
        ),
      ).rejects.toThrow(/background service is unavailable/i);
    });

    it('returns refused without calling daemon when main holds a deletion lease', async () => {
      const getConnections = jest.spyOn(
        daemonAccess,
        'getElectronDaemonConnections',
      );
      spies.push(
        getConnections,
        jest
          .spyOn(splitLockService, 'acquireWorkspaceDeletionLease')
          .mockImplementation(() => {
            throw new Error('Workspace deletion lease already held');
          }),
      );

      const refused =
        await describeProjectDeletionDiscardThroughDaemon('ws-route-1');
      expect(refused).toEqual({
        version: 1,
        workspaceId: 'ws-route-1',
        status: 'refused',
        items: [],
      });
      expect(getConnections).not.toHaveBeenCalled();
    });

    it('exercises an indexed project with a missing source through the real IPC -> core-daemon socket path and verifies cross-implementation confirmation parity for single- and multi-repo fixtures', async () => {
      const root = await realpath(
        await mkdtemp(path.join(tmpdir(), 'canopy-discard-crossimpl-')),
      );
      cleanupDirs.push(root);
      const dataRoot = path.join(root, 'data');
      await mkdir(dataRoot, { recursive: true, mode: 0o700 });

      const prevDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = dataRoot;

      const singleWsId = `ws-xsingle-${randomUUID().slice(0, 8)}`;
      const singleWtId = '77777777-7777-4777-8777-777777777771';
      const multiWsId = `ws-xmulti-${randomUUID().slice(0, 8)}`;
      const multiWtId = '77777777-7777-4777-8777-777777777772';
      const multiEmptyWtId = '77777777-7777-4777-8777-777777777773';
      const createdAt = '2026-12-19T14:00:00.000Z';

      const singleRepo = await createSeededRepo(root, 'single-src');
      const multiRootRepo = await createSeededRepo(root, 'multi-root');
      const multiRepoA = await createSeededRepo(root, 'multi-a');
      const multiRepoB = await createSeededRepo(root, 'multi-b');

      // Write canopy.json overlay in multiRootRepo.
      await writeFile(
        path.join(multiRootRepo, 'canopy.json'),
        JSON.stringify(
          {
            version: 1,
            repos: [
              {
                id: 'repo-b',
                name: 'Repo B',
                url: 'https://example.invalid/b.git',
              },
              {
                id: 'repo-a',
                name: 'Repo A',
                url: 'https://example.invalid/a.git',
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      // Seed single-repo workspace.
      const singleWsDir = path.join(dataRoot, 'workspaces', singleWsId);
      const singleCheckout = path.join(singleWsDir, 'worktrees', 'feat-single');
      await mkdir(path.join(singleWsDir, 'worktrees'), { recursive: true });
      await git(singleRepo, [
        'worktree',
        'add',
        '-b',
        'feat/single',
        singleCheckout,
      ]);
      await writeFile(
        path.join(singleWsDir, 'workspace.json'),
        JSON.stringify(
          { version: 1, type: 'single-repo', repoPath: singleRepo },
          null,
          2,
        ),
        'utf8',
      );
      await writeFile(
        path.join(singleWsDir, 'worktrees.json'),
        JSON.stringify(
          {
            version: 2,
            worktrees: [
              {
                uuid: singleWtId,
                displayName: 'feat-single',
                storageKey: singleWtId,
                branchName: 'feat/single',
                createdAt,
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      // Seed multi-repo workspace (with repos, sourceRepoPath, overlay, and
      // an explicit empty includedRepoIds: [] worktree).
      const multiWsDir = path.join(dataRoot, 'workspaces', multiWsId);
      await mkdir(
        path.join(multiWsDir, 'worktrees', 'feat-multi', 'repos', 'repo-a'),
        { recursive: true },
      );
      await mkdir(path.join(multiWsDir, 'worktrees', 'feat-empty'), {
        recursive: true,
      });
      await writeFile(
        path.join(multiWsDir, 'workspace.json'),
        JSON.stringify(
          {
            version: 1,
            type: 'multi-repo',
            sourceRepoPath: multiRootRepo,
            repos: [
              { id: 'repo-a', name: 'Repo A', repoPath: multiRepoA },
              { id: 'repo-b', name: 'Repo B', repoPath: multiRepoB },
            ],
            suppressedRepoIds: ['repo-b'],
          },
          null,
          2,
        ),
        'utf8',
      );
      await writeFile(
        path.join(multiWsDir, 'worktrees.json'),
        JSON.stringify(
          {
            version: 2,
            worktrees: [
              {
                uuid: multiWtId,
                displayName: 'feat-multi',
                storageKey: multiWtId,
                branchName: 'feat/multi',
                createdAt,
              },
              {
                uuid: multiEmptyWtId,
                displayName: 'feat-empty',
                storageKey: multiEmptyWtId,
                branchName: 'feat/empty',
                createdAt,
                includedRepoIds: [],
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      // Seed canonical W5 workspace index at `<data>/workspaces/index.json`.
      await writeFile(
        w5IndexImagePath(path.join(dataRoot, 'workspaces')),
        JSON.stringify(
          {
            version: 1,
            workspaces: [
              {
                id: singleWsId,
                name: 'Single Project',
                type: 'single-repo',
                color: '#000000',
                collapsed: false,
                order: 0,
              },
              {
                id: multiWsId,
                name: 'Multi Project',
                type: 'multi-repo',
                color: '#111111',
                collapsed: false,
                order: 1,
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      // Delete single-repo source and multi-repo member repo-a.
      await rm(singleRepo, { recursive: true, force: true });
      await rm(multiRepoA, { recursive: true, force: true });

      const ownerSecret = randomBytes(32);
      const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
      const daemon: RunningCanopyDaemon = await startCanopyDaemon({
        dataRoot,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: path.join(dataRoot, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: {
          HOME: root,
          TMPDIR: tmpdir(),
          PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
        },
        idleGraceMs: 30_000,
        ownerSecret,
      });
      daemons.push(daemon);
      const secret = await readFile(daemon.descriptor.tokenRef, 'utf8');
      const client = await connectCanopyClient({
        endpoint: {
          kind: daemon.descriptor.endpoint.kind,
          path: daemon.descriptor.endpoint.path,
          auth: { secret, dataRootHash },
        },
        clientName: 'desktop-crossimpl',
        clientVersion: '0',
        definitions: DAEMON_DEFINITIONS,
        desktopPeerProof: (connectionId: string): string =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
      });

      let singleDaemonDesc: WorktreeDiscardDescription;
      let multiDaemonDesc: WorktreeDiscardDescription;
      let daemonEmptyDesc: WorktreeDiscardDescription;
      try {
        await client.instruction('core.client.lease.acquire', {
          clientInstanceId: DAEMON_WORKTREE_DISCARD_CLIENT_ID,
          interfaceKind: 'desktop',
          label: 'CAN-9912 cross-impl test',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });

        // Wire IPC handler to the real daemon socket client.
        const handlers = new Map<
          string,
          (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
        >();
        spies.push(
          jest
            .spyOn(ipcMain, 'handle')
            .mockImplementation((channel, handler) => {
              handlers.set(
                channel,
                handler as (
                  event: IpcMainInvokeEvent,
                  ...args: unknown[]
                ) => unknown,
              );
            }),
          jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
            isLatched: () => false,
          } as unknown as ReturnType<
            typeof daemonHealth.getElectronDaemonHealth
          >),
          jest
            .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
            .mockResolvedValue({
              authorityId: 'auth-real-daemon',
            } as Awaited<
              ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
            >),
          jest
            .spyOn(daemonAccess, 'getElectronDaemonConnections')
            .mockReturnValue({
              get: jest.fn(() => Promise.resolve({ client })),
            } as unknown as ReturnType<
              typeof daemonAccess.getElectronDaemonConnections
            >),
        );

        registerWorktreeDiscardHandlers({
          dispatcher: {} as DesktopCanopyDispatcher,
          resolveCaller: () => ({
            principalId: 'local-desktop-user',
            clientInstanceId: 'renderer',
            authorityId: 'auth-real-daemon',
            interfaceKind: 'desktop',
            grants: [],
          }),
        });

        const ipcHandler = handlers.get(
          IPC_CHANNELS.workspaceDeleteDiscardDescribe,
        );
        expect(ipcHandler).toBeDefined();

        // Shared-container viewer scope is refused before touching the daemon.
        await expect(
          Promise.resolve().then(() =>
            ipcHandler?.({} as IpcMainInvokeEvent, {
              workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            }),
          ),
        ).rejects.toThrow(READ_ONLY_SCOPE_ERROR);

        // 1. Real IPC -> real core-daemon for indexed single-repo project with missing source.
        const ipcSingleResult = (await ipcHandler?.({} as IpcMainInvokeEvent, {
          workspaceId: singleWsId,
        })) as ProjectDeletionDiscardDescription;
        expect(ipcSingleResult.status).toBe('discardable');
        expect(ipcSingleResult.items).toHaveLength(1);
        const firstSingleItem = ipcSingleResult.items[0];
        if (!firstSingleItem) throw new Error('Expected single-repo item');
        singleDaemonDesc = firstSingleItem.description;
        expect(singleDaemonDesc.sources[0]?.repoId).toBe('__single_repo__');

        const describe = handlers.get(IPC_CHANNELS.worktreeDiscardDescribe);
        if (!describe)
          throw new Error('Missing worktree discard description handler');
        const target = { projectId: singleWsId, worktreeId: singleWtId };
        const event = {} as IpcMainInvokeEvent;
        expect(await describe(event, target)).toEqual(singleDaemonDesc);
        expect(
          await describe(event, {
            ...target,
            recovery: {
              intent: 'archive',
              expectedCreatedAt: createdAt,
              operationId: randomUUID(),
            },
          }),
        ).toMatchObject({
          status: 'refused',
          refusal: { reason: 'evidence-mismatch' },
          recovery: { actions: { discard: { eligible: false } } },
        });
        expect(
          await describe(event, {
            ...target,
            recovery: { intent: 'delete', expectedCreatedAt: null },
          }),
        ).toMatchObject({
          status: 'discardable',
          confirmation: singleDaemonDesc.confirmation,
          recovery: { actions: { discard: { eligible: false } } },
        });
        const discard = handlers.get(IPC_CHANNELS.worktreeDiscard);
        if (!discard) throw new Error('Missing discard handler');
        expect(
          await discard(event, { ...target, confirmation: 'stale' }),
        ).toMatchObject({
          status: 'refused',
          reason: 'changed',
          description: singleDaemonDesc,
        });
        const effect = jest.fn(() => Promise.resolve(SAMPLE_DISCARD_RESULT));
        expect(
          await discardWorktreeThroughDaemon(
            {
              workspaceId: singleWsId,
              worktreeId: singleWtId,
              confirmation: singleDaemonDesc.confirmation,
            },
            effect,
          ),
        ).toEqual(SAMPLE_DISCARD_RESULT);
        expect(effect).toHaveBeenCalledTimes(1);

        const order: string[] = [];
        const deletion = {
          workspaceId: singleWsId,
          expectedRevision: 7,
          idempotencyKey: randomUUID(),
        };
        const refusal = new Error('Git cleanup pending');
        const effects = {
          fence: (): Promise<void> => {
            order.push('fence');
            return Promise.resolve();
          },
          archive: jest.fn((): Promise<void> => {
            order.push('archive');
            return Promise.resolve();
          }),
          remove: (): Promise<string> => {
            order.push('remove');
            return Promise.resolve('removed');
          },
        };
        const facts = {
          projectKind: 'single-repo',
          userDeletion: true,
        } as const;
        effects.archive.mockRejectedValueOnce(refusal);
        await expect(
          deleteWorkspaceThroughDaemon(deletion, facts, effects),
        ).rejects.toBe(refusal);
        expect(order).toEqual(['fence']);
        order.length = 0;
        await expect(
          deleteWorkspaceThroughDaemon(deletion, facts, effects),
        ).resolves.toBe('removed');
        expect(order).toEqual(['fence', 'archive', 'remove']);
        order.length = 0;
        await deleteWorkspaceThroughDaemon(
          { workspaceId: singleWsId },
          { ...facts, userDeletion: false },
          effects,
        );
        expect(order).toEqual(['fence', 'remove']);
        // 2. Real IPC -> real core-daemon for indexed multi-repo project with
        // overlay, __workspace_root__, missing member repo-a, and empty includedRepoIds.
        const ipcMultiResult = (await ipcHandler?.({} as IpcMainInvokeEvent, {
          workspaceId: multiWsId,
        })) as ProjectDeletionDiscardDescription;
        expect(ipcMultiResult.status).toBe('discardable');
        expect(ipcMultiResult.items).toHaveLength(1);
        const firstMultiItem = ipcMultiResult.items[0];
        if (!firstMultiItem) throw new Error('Expected multi-repo item');
        multiDaemonDesc = firstMultiItem.description;
        expect(multiDaemonDesc.worktreeId).toBe(multiWtId);
        expect(multiDaemonDesc.sources.map((s) => s.repoId)).toEqual([
          '__workspace_root__',
          'repo-a',
        ]);

        expect(
          await describe(event, {
            projectId: multiWsId,
            worktreeId: multiWtId,
          }),
        ).toEqual(multiDaemonDesc);
        // 3. Explicit empty includedRepoIds: [] via daemon describe.
        daemonEmptyDesc = await describeWorktreeDiscardThroughDaemon(
          multiWsId,
          multiEmptyWtId,
        );
        expect(daemonEmptyDesc.status).toBe('refused');
        expect(daemonEmptyDesc.refusal?.reason).toBe('no-broken-removal');
        spies.push(
          jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
            isLatched: () => true,
          } as ReturnType<typeof daemonHealth.getElectronDaemonHealth>),
        );
        await expect(describe(event, target)).rejects.toThrow(
          /background service is unavailable/i,
        );
      } finally {
        await client.close();
        const idx = daemons.indexOf(daemon);
        if (idx >= 0) daemons.splice(idx, 1);
        await daemon.stop('test');
      }

      // Stop daemon before running Electron main's inspector + discardWorktreeInCore
      // on the same dataRoot so W5 workers never contend on teardown.
      try {
        // Cross-implementation check (single-repo): daemon confirmation matches
        // Electron main byte-for-byte and is NOT refused as `changed` by
        // `discardWorktreeInCore`.
        const electronSingle = await inspectElectronWorktreeDiscard(
          singleWsId,
          singleWtId,
        );
        expect(singleDaemonDesc.confirmation).toBe(
          electronSingle.description.confirmation,
        );
        const singleExec = await submitConfirmationToElectronExecutor({
          workspaceId: singleWsId,
          worktreeId: singleWtId,
          confirmation: singleDaemonDesc.confirmation,
        });
        expect(singleExec.bindingAccepted).toBe(true);
        expect(singleExec.result.status).toBe('discarded');

        // Cross-implementation check (multi-repo): daemon confirmation matches
        // Electron main byte-for-byte and is NOT refused as `changed` by
        // `discardWorktreeInCore`.
        const electronMulti = await inspectElectronWorktreeDiscard(
          multiWsId,
          multiWtId,
        );
        expect(multiDaemonDesc.confirmation).toBe(
          electronMulti.description.confirmation,
        );
        const multiExec = await submitConfirmationToElectronExecutor({
          workspaceId: multiWsId,
          worktreeId: multiWtId,
          confirmation: multiDaemonDesc.confirmation,
        });
        expect(multiExec.bindingAccepted).toBe(true);
        expect(multiExec.result.status).toBe('discarded');

        // Explicit empty includedRepoIds: [] matches Electron main too.
        const electronEmpty = await inspectElectronWorktreeDiscard(
          multiWsId,
          multiEmptyWtId,
        );
        expect(daemonEmptyDesc.confirmation).toBe(
          electronEmpty.description.confirmation,
        );
      } finally {
        if (prevDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = prevDataDir;
      }
    }, 45_000);
  });
}
