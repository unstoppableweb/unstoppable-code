import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import { ChatStorageV2 } from '@canopy/core-runtime/node/chat/storage/chat-storage-v2';
import { createSharedMultiRepoJournalStore } from '@canopy/core-runtime/node/workspace/shared-multi-repo-journal';
import {
  createCoreWorkspaceSplitTemporaryPreviewModule,
  createSplitPreviewChatStoreReaders,
  type SplitPreviewPlanRecord,
} from '@canopy/core-runtime/node/workspace/split-temporary-preview';
import { createWorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  createFakeSecretProtection,
  standIn,
} from '@canopy/core-runtime/platform/testing';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  isChatTabPluginSelections,
  normalizeHookInputMap,
  normalizePluginSelections,
} from '@canopy/desktop-shared/node/lib/canopy-json';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { listExecutionSummaries } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import {
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
  CORE_SHARED_MULTI_REPO_QUERIES,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS,
  CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_QUERY_DEFINITIONS,
  CreateSharedMultiRepoParamsSchema,
  cloudAccountEndpointAuthority,
  hasHostAbsolutePath,
  type CanopyCallerDescriptor,
  type CoreWorkspaceExistingWorktreeJoinOptionsListResult,
  type CoreWorkspaceSplitTemporaryPreviewResult,
} from '@canopy/protocol/canopy-core';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import { registerSharedMultiRepoHandlers } from '../../ipc/org-shared-multi-repo';
import * as register from '../../ipc/register';
import { listDaemonExistingWorktreeJoinOptions } from '../../lib/daemon-existing-worktree-join-route';
import * as creationRoutes from '../../lib/daemon-shared-multi-repo-creations-route';
import {
  approveDaemonSplitTemporaryWorkspaceDestructive,
  consumeDaemonSplitTemporaryWorkspaceDestructiveApproval,
  previewDaemonSplitTemporaryWorkspaceWorktree,
} from '../../lib/daemon-split-preview-route';
import { getGitCommonDir } from '../../lib/git';
import { previewSplitTemporaryWorkspaceWorktree } from '../../lib/split-temporary-workspace';
import { peekObservabilityService } from '../../observability';
import { settleLocalSessionDiagnostics } from '../../observability/chat-wait-diagnostics';
import {
  ChatStateService,
  getAdmittedChatStateService,
  resetChatStateServiceForTests,
} from '../../services/chat-state-service';
import type { ElectronDaemonSession } from '../electron-daemon-connection';
import * as creationsAccess from '../electron-daemon-shared-multi-repo-creations-access';

const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'local-desktop',
  clientInstanceId: 'desktop-window:1',
  interfaceKind: 'desktop',
  grants: ['core.workspace.read'],
};
const NOW = '2026-12-19T10:00:00.000Z';
const nothing = { count: 0, entries: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isPlanRecord(value: unknown): value is SplitPreviewPlanRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    Array.isArray(value.linkedExecutionIds)
  );
}
async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value)}\n`);
}

export function registerWorkspaceWscoreDesktopRouteSuite(): void {
  describe('splitting a temporary project', () => {
    const PROJECT = 'ws-temp-split';
    const TASK = '11111111-1111-4111-8111-111111111111';
    const KEY = 'storage-key';
    const choice = {
      workspaceId: PROJECT,
      worktreeId: TASK,
      selections: { 'repo-alpha': 'split' as const },
      rootAction: 'delete' as const,
    };

    it('uses the daemon split and join routes in workspace IPC and the Advisor', async (): Promise<void> => {
      const { registerWorkspaceHandlers } =
        await import('../../ipc/workspaces');
      const { mainAdvisorWorkspaceActionHost } =
        await import('../../app-advisor/advisor-workspace-action-host');
      const split = await import('../../lib/daemon-split-preview-route');
      const workspaces = await import('../../lib/split-temporary-workspace');
      const join =
        await import('../../lib/daemon-existing-worktree-join-route');
      const handlers = new Map<
        string,
        Parameters<typeof register.registerIpcHandler>[1]
      >();
      const invoke = async (
        channel: string,
        request: object,
      ): Promise<unknown> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`Missing handler for ${channel}`);
        const answer: unknown = await Reflect.apply(handler, undefined, [
          { sender: { id: 1 } },
          request,
        ]);
        return answer;
      };
      const restore: (() => void)[] = [];
      try {
        const registering = jest
          .spyOn(register, 'registerIpcHandler')
          .mockImplementation((channel, handler): void => {
            handlers.set(channel, handler);
          });
        restore.push((): void => registering.mockRestore());
        registerWorkspaceHandlers((): null => null, {
          dispatcher: standIn({}),
          resolveCaller: (): CanopyCallerDescriptor => WINDOW,
        });
        const preview = standIn<
          Awaited<
            ReturnType<typeof previewDaemonSplitTemporaryWorkspaceWorktree>
          >
        >({ previewRevision: 'b'.repeat(64) });
        const show = jest
          .spyOn(split, 'previewDaemonSplitTemporaryWorkspaceWorktree')
          .mockResolvedValue(preview);
        restore.push((): void => show.mockRestore());
        const approve = jest
          .spyOn(split, 'approveDaemonSplitTemporaryWorkspaceDestructive')
          .mockResolvedValue({ approvalToken: 'token' });
        restore.push((): void => approve.mockRestore());
        const consume = jest
          .spyOn(
            split,
            'consumeDaemonSplitTemporaryWorkspaceDestructiveApproval',
          )
          .mockResolvedValue(undefined);
        restore.push((): void => consume.mockRestore());
        const perform = jest
          .spyOn(workspaces, 'splitTemporaryWorkspaceWorktree')
          .mockImplementation(async (_request, hooks): Promise<never> => {
            await hooks?.consumeDestructiveApproval?.(preview);
            throw new Error('Stopped before splitting');
          });
        restore.push((): void => perform.mockRestore());
        const list = jest
          .spyOn(join, 'listDaemonExistingWorktreeJoinOptions')
          .mockRejectedValue(new Error('Join unavailable'));
        restore.push((): void => list.mockRestore());
        const request = { ...choice, previewRevision: preview.previewRevision };
        const approved = { ...request, destructiveApprovalToken: 'token' };
        expect(
          await invoke(IPC_CHANNELS.workspaceSplitTemporaryPreview, choice),
        ).toBe(preview);
        expect(show).toHaveBeenCalledWith(choice);
        expect(
          await invoke(
            IPC_CHANNELS.workspaceSplitTemporaryApproveDestructive,
            request,
          ),
        ).toEqual({ approvalToken: 'token' });
        expect(approve).toHaveBeenCalledWith(request);
        await expect(
          invoke(IPC_CHANNELS.workspaceSplitTemporary, approved),
        ).rejects.toThrow('Stopped before splitting');
        expect(consume.mock.calls).toEqual([
          [approved, preview, undefined, undefined],
        ]);
        const from = { sourceWorkspaceId: PROJECT, sourceWorktreeId: TASK };
        await expect(
          invoke(IPC_CHANNELS.workspaceListExistingWorktreeJoinOptions, from),
        ).rejects.toThrow('Join unavailable');
        const advisor = mainAdvisorWorkspaceActionHost({ chatId: 'chat-1' });
        await expect(
          advisor.listExistingWorktreeJoinOptions(from),
        ).rejects.toThrow('Join unavailable');
        expect(list.mock.calls).toEqual([[from], [from]]);
      } finally {
        for (const close of restore.reverse()) close();
      }
    });

    it('saves chats before it is previewed or approved, and stops if that fails', async () => {
      const revision = 'b'.repeat(64);
      const wire: CoreWorkspaceSplitTemporaryPreviewResult = {
        previewRevision: revision,
        repos: [
          {
            repoId: 'repo-alpha',
            repoName: 'alpha',
            destinationWorkspaceName: 'alpha',
            removalMode: 'archive',
            chats: nothing,
            pipelines: nothing,
            plans: nothing,
          },
        ],
        root: {
          present: true,
          canArchive: true,
          chats: nothing,
          pipelines: nothing,
          plans: nothing,
          attachments: nothing,
        },
      };
      let repoPaths = new Map([['repo-alpha', '/local/repos/alpha']]);
      let flush = (): Promise<void> => Promise.resolve();
      const steps: string[] = [];
      const step = <T>(name: string, result: T): Promise<T> => {
        steps.push(name);
        return Promise.resolve(result);
      };
      const deps = {
        flushScope: (
          workspaceId: string,
          worktreeId: string,
        ): Promise<void> => {
          steps.push(`flush ${workspaceId}/${worktreeId}`);
          return flush();
        },
        queryPreview: (): Promise<CoreWorkspaceSplitTemporaryPreviewResult> =>
          step('preview', wire),
        approveDestructive: (): Promise<{ approvalToken: string }> =>
          step('approve', { approvalToken: 'token' }),
        lookupRepoPaths: (): Promise<Map<string, string>> =>
          Promise.resolve(repoPaths),
      };
      const preview = (): ReturnType<
        typeof previewDaemonSplitTemporaryWorkspaceWorktree
      > => previewDaemonSplitTemporaryWorkspaceWorktree(choice, deps);
      const approve = (): Promise<unknown> =>
        approveDaemonSplitTemporaryWorkspaceDestructive(
          { ...choice, previewRevision: revision },
          deps,
        );
      await expect(preview()).resolves.toMatchObject({
        previewRevision: revision,
        repos: [{ repoPath: '/local/repos/alpha' }],
      });
      await expect(approve()).resolves.toEqual({ approvalToken: 'token' });
      const saved = `flush ${PROJECT}/${TASK}`;
      expect(steps.splice(0)).toEqual([saved, 'preview', saved, 'approve']);

      flush = (): Promise<void> => Promise.reject(new Error('Not saved.'));
      for (const call of [preview, approve])
        await expect(call()).rejects.toThrow('Not saved.');
      expect(steps).toEqual([saved, saved]);

      flush = (): Promise<void> => Promise.resolve();
      repoPaths = new Map();
      await expect(preview()).rejects.toThrow('path is unavailable');
    });

    async function writeProject(root: string): Promise<void> {
      const workspaces = path.join(root, 'data', 'workspaces');
      const project = path.join(workspaces, PROJECT);
      const repos = path.join(root, 'repos');
      for (const name of ['alpha', 'beta']) {
        await mkdir(path.join(repos, name), { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: path.join(repos, name) });
      }
      await symlink(
        path.join(repos, 'alpha'),
        path.join(repos, 'alias'),
        'dir',
      );
      const temporary = {
        id: PROJECT,
        name: 'Temp Split',
        type: 'multi-repo',
        color: '#3b82f6',
        createdAt: NOW,
      };
      const single = {
        id: 'ws-single-alpha',
        name: 'Alpha Single',
        type: 'single-repo',
        color: '#10b981',
        createdAt: NOW,
      };
      const checkout = path.join(
        project,
        'worktrees',
        'feat-parity',
        'repos',
        'repo-alpha',
      );
      await mkdir(checkout, { recursive: true });
      const attachments = path.join(project, 'attachments', KEY);
      await mkdir(attachments, { recursive: true });
      const picture = path.join(attachments, 'alpha.png');
      await writeFile(picture, 'png');
      await writeFile(path.join(attachments, 'root-only.txt'), 'note');
      const slug = (title: string): string =>
        title.toLowerCase().replace(' ', '-');
      const chat = (
        title: string,
        selectedRepoId?: string,
        attachmentPaths?: string[],
      ): object => ({
        id: slug(title),
        title,
        createdAt: NOW,
        ...(selectedRepoId && { selectedRepoId }),
        messages: attachmentPaths
          ? [
              {
                id: `${slug(title)}-message`,
                role: 'user',
                timestamp: Date.parse(NOW),
                blocks: [{ type: 'text', text: 'Look' }],
                attachmentPaths,
              },
            ]
          : [],
      });
      const plan = (title: string, linkedExecutionIds: string[]): object => ({
        id: slug(title),
        projectId: PROJECT,
        worktreeId: TASK,
        source: 'pipeline',
        title,
        content: `# ${title}`,
        reviewStatus: 'pending',
        createdAt: NOW,
        updatedAt: NOW,
        latestRevisionNumber: 1,
        revisions: [],
        linkedExecutionIds,
      });
      const steps = [{ id: 's1', name: 'Step 1', run: 'echo ok' }];
      const execution = (
        name: string,
        worktreeId: string,
      ): [string, object] => [
        path.join(root, 'data', 'pipeline-executions', `${slug(name)}.json`),
        {
          version: 10,
          id: slug(name),
          pipeline_id: 'workflow',
          project_id: PROJECT,
          worktree_id: worktreeId,
          status: 'success',
          started_at: NOW,
          completed_at: NOW,
          cwd: checkout,
          pipeline_snapshot: {
            name,
            on: 'dispatch',
            jobs: { build: { name: 'Build', needs: [], steps } },
          },
          jobs: {
            build: {
              status: 'success',
              steps: { s1: { status: 'success', outputs: {} } },
            },
          },
          job_definitions: {
            build: {
              logical_job_id: 'build',
              name: 'Build',
              needs: [],
              steps,
            },
          },
          job_groups: {
            build: {
              kind: 'single',
              status: 'success',
              variant_job_ids: ['build'],
            },
          },
          pending_pauses: [],
        },
      ];
      const files: [string, object][] = [
        [
          path.join(workspaces, 'index.json'),
          { version: 1, workspaces: [temporary, single] },
        ],
        [
          path.join(project, 'workspace.json'),
          {
            version: 1,
            ...temporary,
            temporary: true,
            repos: ['alpha', 'beta'].map((name) => ({
              id: `repo-${name}`,
              name,
              repoPath: path.join(repos, name),
            })),
          },
        ],
        [
          path.join(workspaces, single.id, 'workspace.json'),
          { version: 1, ...single, repoPath: path.join(repos, 'alias') },
        ],
        [
          path.join(project, 'worktrees.json'),
          {
            version: 2,
            worktrees: [
              {
                uuid: TASK,
                displayName: 'feat-parity',
                branchName: 'feat/parity',
                createdAt: NOW,
                storageKey: KEY,
                checkoutName: 'feat-parity',
              },
            ],
          },
        ],
        [
          path.join(workspaces, single.id, 'worktrees.json'),
          { version: 2, worktrees: [] },
        ],
        [
          path.join(project, 'chats', `${KEY}.json`),
          {
            version: 1,
            activeTabId: 'alpha-chat',
            tabs: [
              chat('Alpha chat', 'repo-alpha', [picture]),
              chat('Root chat'),
            ],
          },
        ],
        [
          path.join(project, 'chat-archives', `${KEY}.json`),
          {
            version: 1,
            archived: [
              {
                archivedAt: NOW,
                turnCount: 0,
                tab: chat('Beta archived', 'repo-beta'),
              },
            ],
          },
        ],
        [
          path.join(project, 'plans', `${KEY}.json`),
          {
            version: 1,
            plans: [plan('Alpha plan', ['alpha-build']), plan('Root plan', [])],
          },
        ],
        execution('Alpha build', TASK),
        execution('Other task', '22222222-2222-4222-8222-222222222222'),
      ];
      for (const [file, value] of files) await writeJson(file, value);
    }

    async function settleChats(): Promise<void> {
      await getAdmittedChatStateService()?.drain();
      await settleLocalSessionDiagnostics();
      await peekObservabilityService()?.flush();
    }

    it('shows where everything goes, and is approved for what was shown', async () => {
      const previousDataDir = process.env.CANOPY_DATA_DIR;
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'split-')));
      const dataRoot = path.join(root, 'data');
      const workspaces = path.join(dataRoot, 'workspaces');
      const project = path.join(workspaces, PROJECT);
      try {
        await writeProject(root);
        const admitted = getAdmittedChatStateService() !== null;
        await settleChats();
        process.env.CANOPY_DATA_DIR = dataRoot;
        resetChatStateServiceForTests(
          ...(admitted
            ? [
                new ChatStateService({
                  recordDiagnostic: (): undefined => undefined,
                }),
              ]
            : []),
        );
        const request = { workspaceId: PROJECT, worktreeId: TASK };
        const here = await previewSplitTemporaryWorkspaceWorktree(request);
        const storage = ChatStorageV2.fromLegacyPaths(
          {
            tabs: path.join(project, 'chats', `${KEY}.json`),
            archives: path.join(project, 'chat-archives', `${KEY}.json`),
            journal: path.join(project, 'chat-journals', `${KEY}.jsonl`),
          },
          { maxManifestVersion: 4 },
        );
        expect(await storage.authority()).toBe('v2');

        const service = createCoreWorkspaceSplitTemporaryPreviewModule({
          dataRoot,
          pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
          normalizer: createWorkspaceConfigNormalizer({
            normalizePluginSelections,
            isChatTabPluginSelections,
            normalizeHookInputMap,
          }),
          ...createSplitPreviewChatStoreReaders(workspaces),
          readTrackedPlans: async (workspaceId, storageKey) => {
            const parsed: unknown = JSON.parse(
              await readFile(
                path.join(
                  workspaces,
                  workspaceId,
                  'plans',
                  `${storageKey}.json`,
                ),
                'utf8',
              ),
            );
            return isRecord(parsed) && Array.isArray(parsed.plans)
              ? parsed.plans.filter(isPlanRecord)
              : [];
          },
          listWorktreeExecutions: async (workspaceId, worktreeId, signal) =>
            (
              await listExecutionSummaries(
                path.join(dataRoot, 'pipeline-executions'),
                { signal },
              )
            ).filter(
              (summary) =>
                summary.project_id === workspaceId &&
                summary.worktree_id === worktreeId,
            ),
          listWorktreeAttachmentNames: (workspaceId, storageKey) =>
            readdir(
              path.join(workspaces, workspaceId, 'attachments', storageKey),
            ),
          readGitCommonDir: (repoPath) => getGitCommonDir(repoPath),
        });
        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_QUERY_DEFINITIONS,
            instructions:
              CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: service.handlers,
        });
        const caller: CanopyCallerDescriptor = {
          ...WINDOW,
          grants: [
            ...WINDOW.grants,
            CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS.approveDestructive,
          ],
        };
        const wire: unknown[] = [];
        const preview = await previewDaemonSplitTemporaryWorkspaceWorktree(
          request,
          {
            queryPreview: async (params) => {
              const result = await dispatcher.query(
                'core.workspace.splitTemporary.preview',
                params,
                { caller },
              );
              wire.push(params, result);
              return result;
            },
          },
        );
        expect(preview).toEqual(here);
        expect(preview.root).toMatchObject({
          chats: { entries: [{ title: 'Root chat' }] },
          plans: { entries: [{ title: 'Root plan' }] },
          attachments: { count: 1, entries: [{ title: 'root-only.txt' }] },
        });
        expect(preview.repos).toMatchObject([
          {
            repoId: 'repo-alpha',
            repoPath: path.join(root, 'repos', 'alpha'),
            destinationWorkspaceId: 'ws-single-alpha',
            chats: { entries: [{ title: 'Alpha chat' }] },
            pipelines: { count: 1, entries: [{ title: 'Alpha build' }] },
            plans: { count: 1, entries: [{ title: 'Alpha plan' }] },
          },
          {
            repoId: 'repo-beta',
            chats: { entries: [{ title: 'Beta archived' }] },
          },
        ]);

        const approving = {
          ...choice,
          selections: {
            'repo-alpha': 'split' as const,
            'repo-beta': 'split' as const,
          },
          previewRevision: preview.previewRevision,
        };
        const { approvalToken } =
          await approveDaemonSplitTemporaryWorkspaceDestructive(approving, {
            approveDestructive: (params) => {
              wire.push(params);
              return dispatcher.instruction(
                'core.workspace.splitTemporary.approveDestructive',
                params,
                { caller },
              );
            },
          });
        expect(approvalToken).toEqual(expect.any(String));
        const split = (rootAction: 'delete' | 'archive'): Promise<void> =>
          consumeDaemonSplitTemporaryWorkspaceDestructiveApproval(
            {
              ...approving,
              rootAction,
              destructiveApprovalToken: approvalToken ?? undefined,
            },
            here,
            {
              consumeDestructiveApproval: (params) => {
                wire.push(params);
                return dispatcher.instruction(
                  'core.workspace.splitTemporary.consumeDestructiveApproval',
                  params,
                  { caller },
                );
              },
            },
          );
        await expect(split('delete')).resolves.toBeUndefined();
        await expect(split('delete')).rejects.toThrow();
        await expect(split('archive')).resolves.toBeUndefined();
        expect(wire).toHaveLength(6);
        for (const sent of wire) expect(hasHostAbsolutePath(sent)).toBe(false);
      } finally {
        await settleChats();
        resetChatStateServiceForTests();
        if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previousDataDir;
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }, 30_000);
  });

  it('a task to join is offered with its repository, unless a chat is running in it', async () => {
    const overlap = {
      repoName: 'Alpha Single',
      sourceHasChanges: true,
      targetHasChanges: false,
      sourceBranch: 'feat/source',
      targetBranch: 'feat/target',
    };
    type Group =
      CoreWorkspaceExistingWorktreeJoinOptionsListResult['groups'][number];
    type Candidate = Group['candidates'][number];
    const candidate = (
      worktreeId: string,
      busyReason?: Candidate['busyReason'],
    ): Candidate => ({
      workspaceId: 'single',
      worktreeId,
      branchName: `feat/${worktreeId}`,
      ...(busyReason && { busyReason }),
      repoOverlaps: busyReason ? [] : [overlap],
      addsNewRepo: !busyReason,
    });
    const single: Group = {
      workspaceId: 'single',
      workspaceName: 'Alpha Single',
      color: '#3b82f6',
      isMultiRepo: false,
      repoCount: 1,
      temporary: false,
      candidates: [
        candidate('chatting'),
        candidate('building', 'running-pipeline'),
        candidate('preparing', 'setup-pending'),
        candidate('broken', 'health-issue'),
        candidate('idle'),
      ],
    };
    const multi: Group = {
      ...single,
      workspaceId: 'multi',
      isMultiRepo: true,
      repoCount: 2,
      candidates: [],
    };
    const request = { sourceWorkspaceId: 'source', sourceWorktreeId: 'task' };
    await expect(
      listDaemonExistingWorktreeJoinOptions(request, {
        queryJoinOptions: () => Promise.resolve({ groups: [single, multi] }),
        lookupSingleRepoPath: (id) => Promise.resolve(`/local/${id}`),
        getActiveChatIds: (_workspaceId, worktreeId) =>
          worktreeId === 'idle' ? [] : ['chat'],
      }),
    ).resolves.toEqual({
      groups: [
        {
          ...single,
          repoPath: '/local/single',
          candidates: [
            candidate('chatting', 'active-chat'),
            candidate('building', 'active-chat'),
            candidate('preparing', 'setup-pending'),
            candidate('broken', 'health-issue'),
            candidate('idle'),
          ],
        },
        multi,
      ],
    });
    const down = new Error('The service is down.');
    await expect(
      listDaemonExistingWorktreeJoinOptions(request, {
        queryJoinOptions: () => Promise.reject(down),
      }),
    ).rejects.toBe(down);
  });

  describe('a shared project being created', () => {
    const ORG_ID = '11111111-1111-4111-8111-111111111111';
    const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
    const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
    const LEASE = 'electron-main:shared-multi-repo-creations';
    type Client = creationsAccess.DaemonSharedMultiRepoCreationsClient;
    const refusal = (
      kind: 'unavailable' | 'capability_unavailable',
    ): CanopyOperationError =>
      new CanopyOperationError({
        kind,
        message: kind,
        retry: { kind: 'never' },
      });

    function open(
      connect: () => Promise<Client>,
      latched = false,
    ): {
      get: (creationKey: string) => Promise<unknown>;
      list: (limit?: number) => Promise<unknown>;
      as: (caller: CanopyCallerDescriptor) => void;
      close: () => void;
    } {
      const session = (client: Client): ElectronDaemonSession<Client> => ({
        signal: new AbortController().signal,
        client,
        lease: {
          state: 'active',
          lease: {
            leaseId: 'lease-1',
            clientInstanceId: LEASE,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            renewAfterMs: 30_000,
            revision: 1,
          },
          register: () => () => undefined,
        },
        close: () => Promise.resolve(),
      });
      const access = creationsAccess.createDaemonSharedMultiRepoCreationsAccess(
        {
          operations: [
            'core.workspace.sharedMultiRepo.getCreation',
            'core.workspace.sharedMultiRepo.listCreations',
          ],
          clientInstanceId: LEASE,
          grants: ['core.workspace.read'],
          selected: () => true,
          unavailable: () => refusal('unavailable'),
          notOffered: () => refusal('capability_unavailable'),
          connections: () => ({
            get: async (): Promise<
              ElectronDaemonSession<creationsAccess.DaemonSharedMultiRepoCreationsClient>
            > => session(await connect()),
          }),
          filesContext: () =>
            Promise.resolve({
              authorityId: 'local',
              canonicalDataRoot: '/data',
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => latched,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: () => (): undefined => undefined,
          adoptOwner: () => Promise.resolve(),
          isAnotherBuild: () => false,
        },
      );
      const getting = jest
        .spyOn(creationsAccess, 'queryDaemonSharedMultiRepoGetCreation')
        .mockImplementation((key) => access.getCreation(key));
      const listing = jest
        .spyOn(creationsAccess, 'queryDaemonSharedMultiRepoListCreations')
        .mockImplementation((limit) => access.listCreations(limit));
      const handlers = new Map<
        string,
        Parameters<typeof register.registerIpcHandler>[1]
      >();
      const registering = jest
        .spyOn(register, 'registerIpcHandler')
        .mockImplementation((channel, handler) => {
          handlers.set(channel, handler);
        });
      let asking = WINDOW;
      registerSharedMultiRepoHandlers({ resolveCaller: () => asking });
      registering.mockRestore();
      const invoke = async (
        channel: string,
        request: object,
      ): Promise<unknown> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`Missing handler for ${channel}`);
        const reply: unknown = await Reflect.apply(handler, undefined, [
          {},
          request,
        ]);
        return reply;
      };
      return {
        get: (creationKey) =>
          invoke(IPC_CHANNELS.orgProjectsSharedMultiRepoGetCreation, {
            creationKey,
          }),
        list: (limit) =>
          invoke(IPC_CHANNELS.orgProjectsSharedMultiRepoListCreations, {
            limit,
          }),
        as: (caller) => {
          asking = caller;
        },
        close: () => {
          getting.mockRestore();
          listing.mockRestore();
          access.resetForTests();
        },
      };
    }

    it('is followed through the background service, by a window here or a paired one', async () => {
      const closing: (() => unknown)[] = [];
      try {
        const root = await realpath(
          await mkdtemp(path.join(tmpdir(), 'shared-creation-')),
        );
        closing.push(() => rm(root, { recursive: true, force: true }));
        const organization = {
          id: ORG_ID,
          name: 'Org A',
          role: 'ADMIN' as const,
        };
        const server = createServer((request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify(
              request.url === '/api/v1/organizations'
                ? { organizations: [organization] }
                : { projects: [] },
            ),
          );
        });
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', () => resolve()),
        );
        closing.push(() => new Promise((resolve) => server.close(resolve)));
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('The cloud stub did not start.');
        const cloud = {
          baseUrl: `http://127.0.0.1:${address.port}`,
          wellKnownNamespace: 'canopy',
          apiNamespace: 'desktop-app',
        };
        const params = CreateSharedMultiRepoParamsSchema.parse({
          mode: 'combine',
          selections: [{ kind: 'project', id: PROJECT_ID }],
          request: {
            organizationId: ORG_ID,
            creationKey: 'creation-1',
            name: 'Shared project',
            sourceProjects: [{ projectId: PROJECT_ID, expectedRevision: 1 }],
          },
        });
        const status = {
          creationKey: 'creation-1',
          organizationId: ORG_ID,
          deviceId: DEVICE_ID,
          state: 'ready' as const,
          updatedAt: NOW,
        };
        await createSharedMultiRepoJournalStore({
          rootDir: () => path.join(root, 'org-shared-multi-repo-creations'),
          writeAtomic: async (filePath, content) => {
            await mkdir(path.dirname(filePath), { recursive: true });
            await writeFile(filePath, content);
          },
        }).write({
          version: 1,
          accountId: 'account-1',
          deviceId: DEVICE_ID,
          params,
          requestDigest: createHash('sha256')
            .update(JSON.stringify(params))
            .digest('hex'),
          createdAt: NOW,
          status,
        });
        const ownerSecret = randomBytes(32);
        const { port } = createFakeSecretProtection({
          backend: 'macos_keychain',
        });
        const daemon = await startCanopyDaemon({
          dataRoot: root,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: path.join(root, 'secure'),
          coworkManagedDirName: '.canopy',
          environment: { PATH: process.env.PATH, HOME: process.env.HOME },
          ownerSecret,
          secretProtectionFor: () => port,
          cloudAccount: { cloud, activationSelected: true },
          idleGraceMs: 60_000,
        });
        closing.push(() => daemon.stop('test-teardown'));
        const dataRootHash = createHash('sha256').update(root).digest('hex');
        const client = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: daemon.descriptor.endpoint.path,
            auth: {
              secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
              dataRootHash,
            },
          },
          desktopPeerProof: (id) =>
            createCanopyDesktopPeerProof(ownerSecret, id, dataRootHash),
          clientName: 'shared-creations',
          clientVersion: '0',
          definitions: {
            queries: CORE_SHARED_MULTI_REPO_QUERIES,
            instructions: {
              ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
              ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
            },
            streams: CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
          },
        });
        closing.push(() => client.close());
        await client.instruction('core.client.lease.acquire', {
          clientInstanceId: LEASE,
          interfaceKind: 'desktop',
          label: 'Shared creations',
          interactive: true,
          foreground: true,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });
        await client.instruction('core.integration.cloudAccount.provision', {
          entry: {
            apiKey: 'cnp_live_shared_creation_test_key',
            authMode: 'oauth',
            credentialSource: 'oauth_desktop',
            account: {
              id: 'account-1',
              name: 'User',
              email: 'user@example.com',
              role: 'ADMIN',
            },
            capabilities: ['org-projects-v1'],
            organizations: [{ ...organization, slug: 'org-a' }],
            organizationsVerified: true,
            createdAt: NOW,
            updatedAt: NOW,
          },
          endpointAuthority: cloudAccountEndpointAuthority(cloud),
          expectedCredentialDigest: null,
          expectedCredentialGeneration: 0,
        });
        const catalog = await client.openStream(
          'core.orgProject.catalog.events',
          { installId: DEVICE_ID },
        );
        closing.push(() => catalog.close());

        const get = jest.spyOn(
          creationRoutes,
          'getDaemonSharedMultiRepoCreation',
        );
        closing.push(() => get.mockRestore());
        const list = jest.spyOn(
          creationRoutes,
          'listDaemonSharedMultiRepoCreations',
        );
        closing.push(() => list.mockRestore());
        const window = open(() => Promise.resolve(client));
        closing.push(window.close);
        for (const caller of [
          WINDOW,
          {
            ...WINDOW,
            interfaceKind: 'portal' as const,
            clientInstanceId: 'portal-session:1',
          },
        ]) {
          window.as({ ...caller, grants: [] });
          await expect(window.get('creation-1')).resolves.toEqual(status);
          expect(get).toHaveBeenLastCalledWith(caller, {
            creationKey: 'creation-1',
          });
          await expect(window.get('unknown')).resolves.toBeNull();
          await expect(window.list(10)).resolves.toEqual([status]);
          expect(list).toHaveBeenLastCalledWith(caller, { limit: 10 });
        }
      } finally {
        for (const close of closing.reverse()) await close();
      }
    }, 30_000);

    it('is not shown to anyone else, nor made up while the service cannot tell', async () => {
      const query = jest.fn();
      const client: Client = {
        query,
        instruction: jest.fn(),
        manifest: {
          has: () => false,
          operations: new Set<string>(),
          events: new Set<string>(),
          streams: new Set<string>(),
          schemaRevisions: new Map(),
        },
        signal: new AbortController().signal,
        identity: {
          connectionId: 'connection',
          authorityId: 'local',
          runtimeId: 'runtime',
          hostId: 'host',
          daemonEpoch: 'epoch',
          profile: 'core+worker',
          buildVersion: 'test',
          protocolVersion: 1,
        },
        close: () => Promise.resolve(),
      };
      const offline = (): Promise<never> =>
        Promise.reject(new Error('connect ECONNREFUSED'));
      const older = (): Promise<Client> => Promise.resolve(client);
      for (const [connect, latched, kind] of [
        [older, false, 'capability_unavailable'],
        [offline, false, 'unavailable'],
        [older, true, 'unavailable'],
      ] as const) {
        const window = open(connect, latched);
        try {
          for (const read of [
            (): Promise<unknown> => window.get('creation-1'),
            window.list,
          ])
            await expect(read()).rejects.toMatchObject({ payload: { kind } });
          await expect(window.get('')).rejects.toThrow('creationKey');
          await expect(window.list(-1)).rejects.toThrow('limit');
          for (const stranger of [
            {
              principalId: 'remote-device:phone-1',
              authorityId: 'remote-cloud',
              clientInstanceId: 'http-client:1',
              interfaceKind: 'http' as const,
            },
            { principalId: 'remote-device:phone-1' },
            { authorityId: 'remote-cloud' },
            { interfaceKind: 'portal' as const },
          ]) {
            window.as({ ...WINDOW, ...stranger });
            for (const read of [
              (): Promise<unknown> => window.get('creation-1'),
              window.list,
            ])
              await expect(read()).rejects.toMatchObject({
                payload: { kind: 'permission_denied' },
              });
          }
        } finally {
          window.close();
        }
      }
      expect(query).not.toHaveBeenCalled();
    });
  });
}
