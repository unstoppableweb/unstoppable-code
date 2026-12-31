/**
 * CAN-9912 desktop daemon-access and local-projection golden suite for
 * Path C core.workspace operations:
 * - `core.workspace.sharedMultiRepo.{getCreation,listCreations}`
 * - `core.workspace.splitTemporary.{preview,approveDestructive,consumeDestructiveApproval}`
 * - `core.workspace.existingWorktreeJoinOptions.list`
 */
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
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { ChatStorageV2 } from '@canopy/core-runtime/node/chat/storage/chat-storage-v2';
import { createSharedMultiRepoJournalStore } from '@canopy/core-runtime/node/workspace/shared-multi-repo-journal';
import {
  createCoreWorkspaceSplitTemporaryPreviewModule,
  createSplitPreviewChatStoreReaders,
  type SplitPreviewPlanRecord,
} from '@canopy/core-runtime/node/workspace/split-temporary-preview';
import { createFakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import { createWorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  isChatTabPluginSelections,
  normalizeHookInputMap,
  normalizePluginSelections,
} from '@canopy/desktop-shared/node/lib/canopy-json';
import type * as DesktopSharedTypesModule from '@canopy/desktop-shared/types';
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
} from '@canopy/protocol/canopy-core';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import type * as RegisterIpcModule from '../../ipc/register';
import type * as SharedMultiRepoIpcModule from '../../ipc/org-shared-multi-repo';
import type * as SharedMultiRepoRouteModule from '../../lib/daemon-shared-multi-repo-creations-route';
import type { ElectronDaemonSession } from '../electron-daemon-connection';
import {
  DAEMON_EXISTING_WORKTREE_JOIN_OPTIONS_PLATFORMS,
  selectDaemonExistingWorktreeJoinOptions,
} from '../electron-daemon-existing-worktree-join-access';
import {
  createDaemonSharedMultiRepoCreationsAccess,
  DAEMON_SHARED_MULTI_REPO_CREATIONS_PLATFORMS,
  selectDaemonSharedMultiRepoCreations,
  type DaemonSharedMultiRepoCreationsClient,
} from '../electron-daemon-shared-multi-repo-creations-access';
import {
  DAEMON_SPLIT_TEMPORARY_APPROVAL_PLATFORMS,
  DAEMON_SPLIT_TEMPORARY_PREVIEW_PLATFORMS,
  selectDaemonSplitTemporaryApproval,
  selectDaemonSplitTemporaryPreview,
} from '../electron-daemon-split-preview-access';
import {
  listDaemonExistingWorktreeJoinOptions,
  projectDaemonExistingWorktreeJoinOptionsToLegacy,
} from '../../lib/daemon-existing-worktree-join-route';
import {
  getDaemonSharedMultiRepoCreation,
  listDaemonSharedMultiRepoCreations,
} from '../../lib/daemon-shared-multi-repo-creations-route';
import {
  approveDaemonSplitTemporaryWorkspaceDestructive,
  consumeDaemonSplitTemporaryWorkspaceDestructiveApproval,
  previewDaemonSplitTemporaryWorkspaceWorktree,
  projectDaemonSplitTemporaryPreviewToLegacy,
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

const DESKTOP_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'local-desktop',
  clientInstanceId: 'desktop-window:1',
  interfaceKind: 'desktop',
  grants: ['core.workspace.read'],
};

const REMOTE_CALLER: CanopyCallerDescriptor = {
  principalId: 'remote-device:phone-1',
  authorityId: 'remote-cloud',
  clientInstanceId: 'http-client:1',
  interfaceKind: 'http',
  grants: ['core.workspace.read'],
};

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

function makeVersion10ExecutionStateJson(input: {
  id: string;
  projectId: string;
  worktreeId: string;
  cwd: string;
  pipelineId: string;
  pipelineName: string;
  startedAt: string;
}): string {
  return JSON.stringify({
    version: 10,
    id: input.id,
    pipeline_id: input.pipelineId,
    project_id: input.projectId,
    worktree_id: input.worktreeId,
    status: 'success',
    started_at: input.startedAt,
    completed_at: input.startedAt,
    cwd: input.cwd,
    pipeline_snapshot: {
      name: input.pipelineName,
      on: 'dispatch',
      jobs: {
        build: {
          name: 'Build',
          needs: [],
          steps: [{ id: 's1', name: 'Step 1', run: 'echo ok' }],
        },
      },
    },
    jobs: {
      build: {
        status: 'success',
        steps: {
          s1: { status: 'success', outputs: {} },
        },
      },
    },
    job_definitions: {
      build: {
        logical_job_id: 'build',
        name: 'Build',
        needs: [],
        steps: [{ id: 's1', name: 'Step 1', run: 'echo ok' }],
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
  });
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function registerWorkspaceWscoreDesktopRouteSuite(): void {
  describe('CAN-9912 desktop daemon-access platform selection (win32: true)', () => {
    it('selects macOS, Linux, and Windows for all three wscore access clients', () => {
      for (const platforms of [
        DAEMON_SHARED_MULTI_REPO_CREATIONS_PLATFORMS,
        DAEMON_SPLIT_TEMPORARY_PREVIEW_PLATFORMS,
        DAEMON_EXISTING_WORKTREE_JOIN_OPTIONS_PLATFORMS,
      ]) {
        expect(platforms).toEqual({
          darwin: true,
          linux: true,
          win32: true,
        });
      }
      expect(selectDaemonSharedMultiRepoCreations('win32')).toBe(true);
      expect(selectDaemonSplitTemporaryPreview('win32')).toBe(true);
      expect(selectDaemonExistingWorktreeJoinOptions('win32')).toBe(true);
      expect(selectDaemonSharedMultiRepoCreations(null)).toBe(false);
      expect(selectDaemonSplitTemporaryPreview(null)).toBe(false);
      expect(selectDaemonExistingWorktreeJoinOptions(null)).toBe(false);
    });
  });

  describe('CAN-9912 desktop route caller enforcement and local path projection', () => {
    it('enforces desktop/paired caller rules on shared multi-repo creation routes', async () => {
      const sample = {
        creationKey: 'k1',
        organizationId: '11111111-1111-4111-8111-111111111111',
        deviceId: '33333333-3333-4333-8333-333333333333',
        state: 'ready' as const,
        updatedAt: '2026-12-19T12:00:00.000Z',
      };
      await expect(
        getDaemonSharedMultiRepoCreation(
          DESKTOP_CALLER,
          { creationKey: 'k1' },
          () => Promise.resolve(sample),
        ),
      ).resolves.toEqual(sample);
      await expect(
        listDaemonSharedMultiRepoCreations(DESKTOP_CALLER, { limit: 10 }, () =>
          Promise.resolve([sample]),
        ),
      ).resolves.toEqual([sample]);
      await expect(
        getDaemonSharedMultiRepoCreation(
          REMOTE_CALLER,
          { creationKey: 'k1' },
          () => Promise.resolve(sample),
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      await expect(
        listDaemonSharedMultiRepoCreations(REMOTE_CALLER, { limit: 10 }, () =>
          Promise.resolve([sample]),
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
    });

    it('flushes main chat state before querying the daemon in previewDaemonSplitTemporaryWorkspaceWorktree', async () => {
      const callOrder: string[] = [];
      const projected = await previewDaemonSplitTemporaryWorkspaceWorktree(
        { workspaceId: 'ws-temp-split', worktreeId: 'wt-1' },
        {
          flushScope: (workspaceId, worktreeId) => {
            callOrder.push(`flush:${workspaceId}/${worktreeId}`);
            return Promise.resolve();
          },
          queryPreview: ({ workspaceId, worktreeId }) => {
            callOrder.push(`query:${workspaceId}/${worktreeId}`);
            return Promise.resolve({
              previewRevision: 'b'.repeat(64),
              repos: [
                {
                  repoId: 'repo-alpha',
                  repoName: 'alpha',
                  destinationWorkspaceName: 'alpha',
                  removalMode: 'archive',
                  chats: { count: 0, entries: [] },
                  pipelines: { count: 0, entries: [] },
                  plans: { count: 0, entries: [] },
                },
              ],
              root: {
                present: true,
                canArchive: true,
                chats: { count: 0, entries: [] },
                pipelines: { count: 0, entries: [] },
                plans: { count: 0, entries: [] },
                attachments: { count: 0, entries: [] },
              },
            });
          },
          lookupRepoPaths: (workspaceId) => {
            callOrder.push(`lookup:${workspaceId}`);
            return Promise.resolve(
              new Map([['repo-alpha', '/local/repos/alpha']]),
            );
          },
        },
      );

      expect(callOrder).toEqual([
        'flush:ws-temp-split/wt-1',
        'query:ws-temp-split/wt-1',
        'lookup:ws-temp-split',
      ]);
      expect(projected.previewRevision).toBe('b'.repeat(64));

      // Flush failure aborts before querying the daemon.
      const abortedCalls: string[] = [];
      await expect(
        previewDaemonSplitTemporaryWorkspaceWorktree(
          { workspaceId: 'ws-temp-split', worktreeId: 'wt-1' },
          {
            flushScope: () => {
              abortedCalls.push('flush');
              return Promise.reject(new Error('flush failed'));
            },
            queryPreview: () => {
              abortedCalls.push('query');
              return Promise.reject(new Error('should not query'));
            },
          },
        ),
      ).rejects.toThrow('flush failed');
      expect(abortedCalls).toEqual(['flush']);
    });

    it('flushes main chat state before approving destructive split and strips host paths on consume', async () => {
      expect(DAEMON_SPLIT_TEMPORARY_APPROVAL_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonSplitTemporaryApproval('win32')).toBe(true);
      expect(selectDaemonSplitTemporaryApproval('darwin')).toBe(true);
      expect(selectDaemonSplitTemporaryApproval('linux')).toBe(true);

      const order: string[] = [];
      const approved = await approveDaemonSplitTemporaryWorkspaceDestructive(
        {
          workspaceId: 'ws-temp-split',
          worktreeId: 'wt-1',
          selections: { 'repo-alpha': 'split' },
          rootAction: 'delete',
          previewRevision: 'a'.repeat(64),
        },
        {
          flushScope: (workspaceId, worktreeId) => {
            order.push(`flush:${workspaceId}:${worktreeId}`);
            return Promise.resolve();
          },
          approveDestructive: (params) => {
            order.push(`approve:${params.workspaceId}:${params.worktreeId}`);
            expect(hasHostAbsolutePath(params)).toBe(false);
            return Promise.resolve({ approvalToken: 'tok-123' });
          },
        },
      );
      expect(order).toEqual([
        'flush:ws-temp-split:wt-1',
        'approve:ws-temp-split:wt-1',
      ]);
      expect(approved).toEqual({ approvalToken: 'tok-123' });

      const capturedConsume: unknown[] = [];
      await consumeDaemonSplitTemporaryWorkspaceDestructiveApproval(
        {
          workspaceId: 'ws-temp-split',
          worktreeId: 'wt-1',
          selections: { 'repo-alpha': 'split' },
          rootAction: 'delete',
          previewRevision: 'a'.repeat(64),
          destructiveApprovalToken: 'tok-123',
        },
        {
          previewRevision: 'a'.repeat(64),
          repos: [
            {
              repoId: 'repo-alpha',
              repoName: 'alpha',
              repoPath: '/local/repos/alpha',
              destinationWorkspaceId: 'ws-single-alpha',
              destinationWorkspaceName: 'Alpha Single',
              removalMode: 'archive',
              chats: { count: 0, entries: [] },
              pipelines: { count: 0, entries: [] },
              plans: { count: 0, entries: [] },
            },
          ],
          root: {
            present: true,
            canArchive: true,
            chats: { count: 0, entries: [] },
            pipelines: { count: 0, entries: [] },
            plans: { count: 0, entries: [] },
            attachments: { count: 0, entries: [] },
          },
        },
        {
          consumeDestructiveApproval: (params) => {
            capturedConsume.push(params);
            expect(hasHostAbsolutePath(params)).toBe(false);
            return Promise.resolve({ consumed: true });
          },
        },
      );
      expect(capturedConsume).toEqual([
        {
          workspaceId: 'ws-temp-split',
          worktreeId: 'wt-1',
          selections: { 'repo-alpha': 'split' },
          rootAction: 'delete',
          previewRevision: 'a'.repeat(64),
          destructiveApprovalToken: 'tok-123',
          preview: {
            previewRevision: 'a'.repeat(64),
            root: { present: true, canArchive: true },
            repos: [
              {
                repoId: 'repo-alpha',
                removalMode: 'archive',
                destinationWorkspaceId: 'ws-single-alpha',
              },
            ],
          },
        },
      ]);
    });

    it('wires workspace:split-temporary-preview, workspace:split-temporary-approve-destructive, and workspace:split-temporary approval consumption to core-daemon', async () => {
      const workspacesIpcSource = await readFile(
        path.resolve(__dirname, '../../ipc/workspaces.ts'),
        'utf8',
      );
      // workspace:split-temporary-preview -> core.workspace.splitTemporary.preview
      expect(workspacesIpcSource).toContain(
        'IPC_CHANNELS.workspaceSplitTemporaryPreview',
      );
      expect(workspacesIpcSource).toContain(
        'previewDaemonSplitTemporaryWorkspaceWorktree(request)',
      );
      expect(workspacesIpcSource).not.toContain(
        'previewSplitTemporaryWorkspaceWorktree',
      );
      // workspace:split-temporary-approve-destructive -> core.workspace.splitTemporary.approveDestructive
      expect(workspacesIpcSource).toContain(
        'IPC_CHANNELS.workspaceSplitTemporaryApproveDestructive',
      );
      expect(workspacesIpcSource).toContain(
        'approveDaemonSplitTemporaryWorkspaceDestructive(request)',
      );
      // workspace:split-temporary -> core.workspace.splitTemporary.consumeDestructiveApproval
      expect(workspacesIpcSource).toContain(
        'IPC_CHANNELS.workspaceSplitTemporary',
      );
      expect(workspacesIpcSource).toContain(
        'consumeDaemonSplitTemporaryWorkspaceDestructiveApproval(',
      );
      expect(workspacesIpcSource).not.toContain(
        'split-temporary-workspace-approval',
      );
    });

    it('projects local repoPath onto path-free splitTemporary.preview wire results', async () => {
      const projected = await projectDaemonSplitTemporaryPreviewToLegacy(
        'ws-temp-split',
        {
          previewRevision: 'a'.repeat(64),
          repos: [
            {
              repoId: 'repo-alpha',
              repoName: 'alpha',
              destinationWorkspaceId: 'ws-single-alpha',
              destinationWorkspaceName: 'Alpha Single',
              removalMode: 'archive',
              chats: { count: 1, entries: [{ title: 'Alpha chat' }] },
              pipelines: { count: 0, entries: [] },
              plans: { count: 0, entries: [] },
            },
          ],
          root: {
            present: true,
            canArchive: true,
            chats: { count: 0, entries: [] },
            pipelines: { count: 0, entries: [] },
            plans: { count: 0, entries: [] },
            attachments: { count: 0, entries: [] },
          },
        },
        () => Promise.resolve(new Map([['repo-alpha', '/local/repos/alpha']])),
      );

      expect(projected.repos).toEqual([
        {
          repoId: 'repo-alpha',
          repoName: 'alpha',
          repoPath: '/local/repos/alpha',
          destinationWorkspaceId: 'ws-single-alpha',
          destinationWorkspaceName: 'Alpha Single',
          removalMode: 'archive',
          chats: { count: 1, entries: [{ title: 'Alpha chat' }] },
          pipelines: { count: 0, entries: [] },
          plans: { count: 0, entries: [] },
        },
      ]);

      await expect(
        projectDaemonSplitTemporaryPreviewToLegacy(
          'ws-temp-split',
          {
            previewRevision: 'a'.repeat(64),
            repos: [
              {
                repoId: 'repo-missing',
                repoName: 'missing',
                destinationWorkspaceName: 'missing',
                removalMode: 'archive',
                chats: { count: 0, entries: [] },
                pipelines: { count: 0, entries: [] },
                plans: { count: 0, entries: [] },
              },
            ],
            root: {
              present: true,
              canArchive: true,
              chats: { count: 0, entries: [] },
              pipelines: { count: 0, entries: [] },
              plans: { count: 0, entries: [] },
              attachments: { count: 0, entries: [] },
            },
          },
          () => Promise.resolve(new Map()),
        ),
      ).rejects.toThrow('path is unavailable');
    });

    it('routes workspace:list-existing-worktree-join-options and App Advisor to core.workspace.existingWorktreeJoinOptions.list and propagates outages', async () => {
      const [ipc, advisor] = await Promise.all([
        readFile(path.resolve(__dirname, '../../ipc/workspaces.ts'), 'utf8'),
        readFile(
          path.resolve(
            __dirname,
            '../../app-advisor/advisor-workspace-action-host.ts',
          ),
          'utf8',
        ),
      ]);
      expect(ipc).toContain(
        'IPC_CHANNELS.workspaceListExistingWorktreeJoinOptions',
      );
      expect(ipc).toContain(
        'return listDaemonExistingWorktreeJoinOptions(request)',
      );
      expect(advisor).toContain(
        'listExistingWorktreeJoinOptions: listDaemonExistingWorktreeJoinOptions',
      );
      const unavailable = new Error('daemon unavailable');
      await expect(
        listDaemonExistingWorktreeJoinOptions(
          { sourceWorkspaceId: 'ws-source', sourceWorktreeId: 'wt-source' },
          { queryJoinOptions: () => Promise.reject(unavailable) },
        ),
      ).rejects.toBe(unavailable);
    });

    it('overlays main getActiveChatIds with legacy resolveBusyReason precedence in listDaemonExistingWorktreeJoinOptions', async () => {
      const sampleOverlap = {
        repoName: 'Alpha Single',
        sourceHasChanges: true,
        targetHasChanges: false,
        sourceBranch: 'feat/source',
        targetBranch: 'feat/target',
      };
      const response = await listDaemonExistingWorktreeJoinOptions(
        { sourceWorkspaceId: 'ws-source', sourceWorktreeId: 'wt-source' },
        {
          queryJoinOptions: () =>
            Promise.resolve({
              groups: [
                {
                  workspaceId: 'ws-single-alpha',
                  workspaceName: 'Alpha Single',
                  color: '#3b82f6',
                  isMultiRepo: false,
                  repoCount: 1,
                  temporary: false,
                  candidates: [
                    // Non-busy candidate with active chat -> becomes active-chat, clears overlaps & addsNewRepo.
                    {
                      workspaceId: 'ws-single-alpha',
                      worktreeId: 'wt-active-chat',
                      branchName: 'feat/active-chat',
                      repoOverlaps: [sampleOverlap],
                      addsNewRepo: true,
                    },
                    // Running-pipeline candidate with active chat -> active-chat takes precedence over running-pipeline.
                    {
                      workspaceId: 'ws-single-alpha',
                      worktreeId: 'wt-pipeline-and-chat',
                      branchName: 'feat/pipeline-and-chat',
                      busyReason: 'running-pipeline' as const,
                      repoOverlaps: [],
                      addsNewRepo: false,
                    },
                    // Setup-pending candidate with active chat -> setup-pending stays (higher precedence).
                    {
                      workspaceId: 'ws-single-alpha',
                      worktreeId: 'wt-pending-and-chat',
                      branchName: 'feat/pending-and-chat',
                      busyReason: 'setup-pending' as const,
                      repoOverlaps: [],
                      addsNewRepo: false,
                    },
                    // Health-issue candidate with active chat -> health-issue stays (higher precedence).
                    {
                      workspaceId: 'ws-single-alpha',
                      worktreeId: 'wt-health-and-chat',
                      branchName: 'feat/health-and-chat',
                      busyReason: 'health-issue' as const,
                      repoOverlaps: [],
                      addsNewRepo: false,
                    },
                    // Idle candidate without active chat -> unchanged.
                    {
                      workspaceId: 'ws-single-alpha',
                      worktreeId: 'wt-idle',
                      branchName: 'feat/idle',
                      repoOverlaps: [sampleOverlap],
                      addsNewRepo: true,
                    },
                  ],
                },
              ],
            }),
          lookupSingleRepoPath: (id) =>
            Promise.resolve(
              id === 'ws-single-alpha' ? '/local/repos/alpha' : undefined,
            ),
          getActiveChatIds: (_workspaceId, worktreeId) =>
            worktreeId === 'wt-idle' ? [] : ['chat-live-1'],
        },
      );

      expect(response.groups).toHaveLength(1);
      expect(response.groups[0]?.repoPath).toBe('/local/repos/alpha');
      expect(response.groups[0]?.candidates).toEqual([
        {
          workspaceId: 'ws-single-alpha',
          worktreeId: 'wt-active-chat',
          branchName: 'feat/active-chat',
          busyReason: 'active-chat',
          repoOverlaps: [],
          addsNewRepo: false,
        },
        {
          workspaceId: 'ws-single-alpha',
          worktreeId: 'wt-pipeline-and-chat',
          branchName: 'feat/pipeline-and-chat',
          busyReason: 'active-chat',
          repoOverlaps: [],
          addsNewRepo: false,
        },
        {
          workspaceId: 'ws-single-alpha',
          worktreeId: 'wt-pending-and-chat',
          branchName: 'feat/pending-and-chat',
          busyReason: 'setup-pending',
          repoOverlaps: [],
          addsNewRepo: false,
        },
        {
          workspaceId: 'ws-single-alpha',
          worktreeId: 'wt-health-and-chat',
          branchName: 'feat/health-and-chat',
          busyReason: 'health-issue',
          repoOverlaps: [],
          addsNewRepo: false,
        },
        {
          workspaceId: 'ws-single-alpha',
          worktreeId: 'wt-idle',
          branchName: 'feat/idle',
          repoOverlaps: [sampleOverlap],
          addsNewRepo: true,
        },
      ]);
    });

    it('projects local single-repo repoPath onto path-free existingWorktreeJoinOptions.list wire results', async () => {
      const projected = await projectDaemonExistingWorktreeJoinOptionsToLegacy(
        {
          groups: [
            {
              workspaceId: 'ws-single-alpha',
              workspaceName: 'Alpha Single',
              color: '#3b82f6',
              isMultiRepo: false,
              repoCount: 1,
              temporary: false,
              candidates: [],
            },
            {
              workspaceId: 'ws-perm-multi',
              workspaceName: 'Permanent Multi',
              color: '#a855f7',
              isMultiRepo: true,
              repoCount: 2,
              temporary: false,
              candidates: [],
            },
          ],
        },
        (id) =>
          Promise.resolve(
            id === 'ws-single-alpha' ? '/local/repos/alpha' : undefined,
          ),
      );

      expect(projected.groups).toEqual([
        {
          workspaceId: 'ws-single-alpha',
          workspaceName: 'Alpha Single',
          color: '#3b82f6',
          isMultiRepo: false,
          repoCount: 1,
          temporary: false,
          repoPath: '/local/repos/alpha',
          candidates: [],
        },
        {
          workspaceId: 'ws-perm-multi',
          workspaceName: 'Permanent Multi',
          color: '#a855f7',
          isMultiRepo: true,
          repoCount: 2,
          temporary: false,
          candidates: [],
        },
      ]);
    });
  });

  describe('CAN-9912 splitTemporary.preview revision parity against legacy main', () => {
    it('produces byte-for-byte identical previewRevision with pipeline executions and V2 transcript-tab attachments so destructive approval succeeds', async () => {
      const previousDataDir = process.env.CANOPY_DATA_DIR;
      const root = await realpath(
        await mkdtemp(path.join(tmpdir(), 'can9912-split-parity-')),
      );
      const dataRoot = path.join(root, 'data');
      const wsRoot = path.join(dataRoot, 'workspaces');
      const executionsDir = path.join(dataRoot, 'pipeline-executions');
      const repoAlphaPath = path.join(root, 'repos', 'alpha');
      const repoBetaPath = path.join(root, 'repos', 'beta');
      const repoAlphaAliasPath = path.join(root, 'repos', 'alpha-alias');
      const WT_PARITY = '11111111-1111-4111-8111-111111111111';
      const STORAGE_KEY = 'legacy-parity-key';
      const CHECKOUT_NAME = 'feat-parity';

      try {
        await mkdir(repoAlphaPath, { recursive: true });
        await mkdir(repoBetaPath, { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: repoAlphaPath });
        execFileSync('git', ['init', '-q'], { cwd: repoBetaPath });
        await symlink(repoAlphaPath, repoAlphaAliasPath, 'dir');

        await writeJsonFile(path.join(wsRoot, 'index.json'), {
          version: 1,
          workspaces: [
            {
              id: 'ws-temp-split',
              name: 'Temp Split',
              type: 'multi-repo',
              color: '#3b82f6',
              createdAt: '2026-12-19T10:00:00.000Z',
            },
            {
              id: 'ws-single-alpha',
              name: 'Alpha Single',
              type: 'single-repo',
              color: '#10b981',
              createdAt: '2026-12-19T09:00:00.000Z',
            },
          ],
        });

        await writeJsonFile(
          path.join(wsRoot, 'ws-temp-split', 'workspace.json'),
          {
            version: 1,
            id: 'ws-temp-split',
            name: 'Temp Split',
            type: 'multi-repo',
            temporary: true,
            color: '#3b82f6',
            createdAt: '2026-12-19T10:00:00.000Z',
            repos: [
              { id: 'repo-alpha', name: 'alpha', repoPath: repoAlphaPath },
              { id: 'repo-beta', name: 'beta', repoPath: repoBetaPath },
            ],
          },
        );
        await writeJsonFile(
          path.join(wsRoot, 'ws-single-alpha', 'workspace.json'),
          {
            version: 1,
            id: 'ws-single-alpha',
            name: 'Alpha Single',
            type: 'single-repo',
            color: '#10b981',
            repoPath: repoAlphaAliasPath,
            createdAt: '2026-12-19T09:00:00.000Z',
          },
        );

        await writeJsonFile(
          path.join(wsRoot, 'ws-temp-split', 'worktrees.json'),
          {
            version: 2,
            worktrees: [
              {
                uuid: WT_PARITY,
                displayName: CHECKOUT_NAME,
                branchName: 'feat/parity',
                createdAt: '2026-12-19T10:05:00.000Z',
                storageKey: STORAGE_KEY,
                checkoutName: CHECKOUT_NAME,
              },
            ],
          },
        );
        await writeJsonFile(
          path.join(wsRoot, 'ws-single-alpha', 'worktrees.json'),
          { version: 2, worktrees: [] },
        );

        const alphaCheckoutDir = path.join(
          wsRoot,
          'ws-temp-split',
          'worktrees',
          CHECKOUT_NAME,
          'repos',
          'repo-alpha',
        );
        await mkdir(alphaCheckoutDir, { recursive: true });

        // Attachments: one referenced from a V2 chat transcript tab (must land
        // in repo-alpha), one unreferenced (must land in root).
        const attachmentsDir = path.join(
          wsRoot,
          'ws-temp-split',
          'attachments',
          STORAGE_KEY,
        );
        await mkdir(attachmentsDir, { recursive: true });
        const alphaAttachmentPath = path.join(
          attachmentsDir,
          'alpha-transcript.png',
        );
        await writeFile(alphaAttachmentPath, 'png-bytes', 'utf8');
        await writeFile(
          path.join(attachmentsDir, 'root-only.txt'),
          'root-note',
          'utf8',
        );

        // Seed V1 chats & archives, then let legacy ChatStateService migrate
        // them to canonical V2 storage on disk.
        await writeJsonFile(
          path.join(wsRoot, 'ws-temp-split', 'chats', `${STORAGE_KEY}.json`),
          {
            version: 1,
            activeTabId: 'chat-alpha-v2',
            tabs: [
              {
                id: 'chat-alpha-v2',
                title: 'Alpha V2 Chat',
                createdAt: '2026-12-19T10:10:00.000Z',
                selectedRepoId: 'repo-alpha',
                messages: [
                  {
                    id: 'msg-alpha-1',
                    role: 'user',
                    timestamp: Date.parse('2026-12-19T10:10:01.000Z'),
                    blocks: [{ type: 'text', text: 'Inspect screenshot' }],
                    attachmentPaths: [alphaAttachmentPath],
                  },
                ],
              },
              {
                id: 'chat-root-v2',
                title: 'Root V2 Chat',
                createdAt: '2026-12-19T10:11:00.000Z',
                messages: [],
              },
            ],
          },
        );
        await writeJsonFile(
          path.join(
            wsRoot,
            'ws-temp-split',
            'chat-archives',
            `${STORAGE_KEY}.json`,
          ),
          {
            version: 1,
            archived: [
              {
                archivedAt: '2026-12-19T10:12:00.000Z',
                turnCount: 0,
                tab: {
                  id: 'chat-beta-archived',
                  title: 'Beta Archived Chat',
                  createdAt: '2026-12-19T10:09:00.000Z',
                  selectedRepoId: 'repo-beta',
                  messages: [],
                },
              },
            ],
          },
        );

        // Real version-10 pipeline execution matching worktreeId + another
        // worktree's execution (must NOT be included).
        const OTHER_WT = '22222222-2222-4222-8222-222222222222';
        await mkdir(executionsDir, { recursive: true });
        await writeFile(
          path.join(executionsDir, 'exec-alpha-1.json'),
          makeVersion10ExecutionStateJson({
            id: 'exec-alpha-1',
            projectId: 'ws-temp-split',
            worktreeId: WT_PARITY,
            cwd: alphaCheckoutDir,
            pipelineId: 'wf-alpha',
            pipelineName: 'Alpha Build',
            startedAt: '2026-12-19T10:15:00.000Z',
          }),
          'utf8',
        );
        await writeFile(
          path.join(executionsDir, 'exec-other-worktree.json'),
          makeVersion10ExecutionStateJson({
            id: 'exec-other-worktree',
            projectId: 'ws-temp-split',
            worktreeId: OTHER_WT,
            cwd: alphaCheckoutDir,
            pipelineId: 'wf-other',
            pipelineName: 'Other Worktree Run',
            startedAt: '2026-12-19T10:16:00.000Z',
          }),
          'utf8',
        );

        // Tracked plan without sourceRepoId linked to exec-alpha-1 (attributed
        // to repo-alpha via execution cwd) + root plan.
        await writeJsonFile(
          path.join(wsRoot, 'ws-temp-split', 'plans', `${STORAGE_KEY}.json`),
          {
            version: 1,
            plans: [
              {
                id: 'plan-linked-alpha',
                projectId: 'ws-temp-split',
                worktreeId: WT_PARITY,
                source: 'pipeline',
                title: 'Linked Alpha Plan',
                content: '# Linked Alpha Plan',
                reviewStatus: 'pending',
                createdAt: '2026-12-19T10:15:00.000Z',
                updatedAt: '2026-12-19T10:15:00.000Z',
                latestRevisionNumber: 1,
                revisions: [],
                linkedExecutionIds: ['exec-alpha-1'],
              },
              {
                id: 'plan-root',
                projectId: 'ws-temp-split',
                worktreeId: WT_PARITY,
                source: 'pipeline',
                title: 'Root Plan',
                content: '# Root Plan',
                reviewStatus: 'pending',
                createdAt: '2026-12-19T10:16:00.000Z',
                updatedAt: '2026-12-19T10:16:00.000Z',
                latestRevisionNumber: 1,
                revisions: [],
                linkedExecutionIds: [],
              },
            ],
          },
        );

        const previousChatService = getAdmittedChatStateService();
        if (previousChatService) {
          await previousChatService.drain().catch(() => undefined);
        }
        await settleLocalSessionDiagnostics().catch(() => undefined);
        await peekObservabilityService()
          ?.flush()
          .catch(() => undefined);
        process.env.CANOPY_DATA_DIR = dataRoot;
        if (previousChatService) {
          // Suppress fire-and-forget observability diagnostics emitted during
          // V1->V2 format-4 promotion so ObservabilityService's debounced
          // flush timer cannot concurrently recreate dataRoot/runtime or
          // dataRoot/agent-observability while teardown removes root.
          resetChatStateServiceForTests(
            new ChatStateService({ recordDiagnostic: (): void => undefined }),
          );
        } else {
          resetChatStateServiceForTests();
        }

        // 1. Run legacy main preview (which migrates the worktree chat scope
        // to canonical V2 storage on disk and computes legacy previewRevision).
        const legacyPreview = await previewSplitTemporaryWorkspaceWorktree({
          workspaceId: 'ws-temp-split',
          worktreeId: WT_PARITY,
        });

        // Prove the chat scope on disk is now canonical V2 (with transcripts).
        const storage = ChatStorageV2.fromLegacyPaths(
          {
            tabs: path.join(
              wsRoot,
              'ws-temp-split',
              'chats',
              `${STORAGE_KEY}.json`,
            ),
            archives: path.join(
              wsRoot,
              'ws-temp-split',
              'chat-archives',
              `${STORAGE_KEY}.json`,
            ),
            journal: path.join(
              wsRoot,
              'ws-temp-split',
              'chat-journals',
              `${STORAGE_KEY}.jsonl`,
            ),
          },
          { maxManifestVersion: 4 },
        );
        expect(await storage.authority()).toBe('v2');

        // 2. Run the daemon preview module over the exact same dataRoot using
        // the exact same readers as apps/core-daemon/src/split-temporary-preview.ts.
        const chatReaders = createSplitPreviewChatStoreReaders(wsRoot);
        const normalizer = createWorkspaceConfigNormalizer({
          normalizePluginSelections,
          isChatTabPluginSelections,
          normalizeHookInputMap,
        });
        const daemonMod = createCoreWorkspaceSplitTemporaryPreviewModule({
          dataRoot,
          pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
          normalizer,
          ...chatReaders,
          readTrackedPlans: async (workspaceId, storageKey) => {
            try {
              const parsed: unknown = JSON.parse(
                await readFile(
                  path.join(wsRoot, workspaceId, 'plans', `${storageKey}.json`),
                  'utf8',
                ),
              );
              if (!isRecord(parsed) || !Array.isArray(parsed.plans)) return [];
              return parsed.plans.filter(isPlanRecord);
            } catch {
              return [];
            }
          },
          listWorktreeExecutions: async (workspaceId, worktreeId, signal) => {
            const summaries = await listExecutionSummaries(executionsDir, {
              signal,
            });
            return summaries.filter(
              (summary) =>
                summary.project_id === workspaceId &&
                summary.worktree_id === worktreeId,
            );
          },
          listWorktreeAttachmentNames: async (workspaceId, storageKey) => {
            const dir = path.join(
              wsRoot,
              workspaceId,
              'attachments',
              storageKey,
            );
            try {
              const entries = await readdir(dir, { withFileTypes: true });
              return entries
                .filter((entry) => entry.isFile())
                .map((entry) => entry.name);
            } catch {
              return [];
            }
          },
          readGitCommonDir: async (repoPath) =>
            getGitCommonDir(repoPath).catch(() => null),
        });

        const dispatcher = createCanopyDispatcher({
          profile: 'core',
          definitions: {
            queries: CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_QUERY_DEFINITIONS,
            instructions:
              CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_INSTRUCTION_DEFINITIONS,
            streams: {},
          },
          handlers: daemonMod.handlers,
        });

        const wirePreview = await dispatcher.query(
          'core.workspace.splitTemporary.preview',
          { workspaceId: 'ws-temp-split', worktreeId: WT_PARITY },
          { caller: DESKTOP_CALLER },
        );
        const daemonProjected =
          await projectDaemonSplitTemporaryPreviewToLegacy(
            'ws-temp-split',
            wirePreview,
            () =>
              Promise.resolve(
                new Map([
                  ['repo-alpha', repoAlphaPath],
                  ['repo-beta', repoBetaPath],
                ]),
              ),
          );

        // Exact revision and payload parity with legacy main.
        expect(daemonProjected.previewRevision).toBe(
          legacyPreview.previewRevision,
        );
        expect(daemonProjected).toEqual(legacyPreview);

        // Verify V2 transcript attachment stayed out of root, and only the
        // target worktree's execution matched.
        expect(daemonProjected.root.attachments).toEqual({
          count: 1,
          entries: [{ title: 'root-only.txt' }],
        });
        expect(
          daemonProjected.repos.find((repo) => repo.repoId === 'repo-alpha'),
        ).toMatchObject({
          destinationWorkspaceId: 'ws-single-alpha',
          pipelines: { count: 1, entries: [{ title: 'Alpha Build' }] },
          plans: { count: 1, entries: [{ title: 'Linked Alpha Plan' }] },
        });

        // Destructive approval on core-daemon mints and consumes against the
        // matching legacy preview revision.
        const approvalCaller: CanopyCallerDescriptor = {
          ...DESKTOP_CALLER,
          grants: [
            ...DESKTOP_CALLER.grants,
            CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS.approveDestructive,
          ],
        };
        const { approvalToken } = await dispatcher.instruction(
          'core.workspace.splitTemporary.approveDestructive',
          {
            workspaceId: 'ws-temp-split',
            worktreeId: WT_PARITY,
            previewRevision: daemonProjected.previewRevision,
            selections: { 'repo-alpha': 'split', 'repo-beta': 'split' },
            rootAction: 'delete',
          },
          { caller: approvalCaller },
        );
        expect(approvalToken).toEqual(expect.any(String));
        await expect(
          consumeDaemonSplitTemporaryWorkspaceDestructiveApproval(
            {
              workspaceId: 'ws-temp-split',
              worktreeId: WT_PARITY,
              previewRevision: legacyPreview.previewRevision,
              destructiveApprovalToken: approvalToken ?? undefined,
              selections: { 'repo-alpha': 'split', 'repo-beta': 'split' },
              rootAction: 'delete',
            },
            legacyPreview,
            {
              consumeDestructiveApproval: (params) =>
                dispatcher.instruction(
                  'core.workspace.splitTemporary.consumeDestructiveApproval',
                  params,
                  { caller: approvalCaller },
                ),
            },
          ),
        ).resolves.toBeUndefined();
      } finally {
        try {
          const activeChatService = getAdmittedChatStateService();
          if (activeChatService) {
            await activeChatService.drain().catch(() => undefined);
          }
          resetChatStateServiceForTests();
          await settleLocalSessionDiagnostics().catch(() => undefined);
          await peekObservabilityService()
            ?.flush()
            .catch(() => undefined);
        } finally {
          if (previousDataDir === undefined) {
            delete process.env.CANOPY_DATA_DIR;
          } else {
            process.env.CANOPY_DATA_DIR = previousDataDir;
          }
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50,
          });
        }
      }
    }, 30_000);
  });

  describe('CAN-9912 sharedMultiRepo.{getCreation,listCreations} desktop route golden over real framed daemon', () => {
    const ORG_ID = '11111111-1111-4111-8111-111111111111';
    const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
    const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
    const OWNER_SECRET = randomBytes(32);

    const CLIENT_DEFINITIONS = {
      queries: CORE_SHARED_MULTI_REPO_QUERIES,
      instructions: {
        ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
        ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_ORG_PROJECT_CATALOG_STREAM_DEFINITIONS,
    } as const;

    function createStubSession(
      client: DaemonSharedMultiRepoCreationsClient,
      leaseId = 'lease-1',
    ): ElectronDaemonSession<DaemonSharedMultiRepoCreationsClient> {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        client,
        lease: {
          state: 'active',
          lease: {
            leaseId,
            clientInstanceId: 'electron-main:shared-multi-repo-creations',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            renewAfterMs: 30_000,
            revision: 1,
          },
          register: () => () => undefined,
        },
        close: () => {
          controller.abort();
          return Promise.resolve();
        },
      };
    }

    it('serves getCreation and listCreations across darwin, linux, and win32 over the real framed core-daemon socket', async () => {
      const root = await realpath(
        await mkdtemp(path.join(tmpdir(), 'can9912-smr-route-framed-')),
      );
      let runningDaemon: Awaited<ReturnType<typeof startCanopyDaemon>> | null =
        null;
      let framedClient: Awaited<
        ReturnType<
          typeof connectCanopyClient<
            typeof CLIENT_DEFINITIONS.queries,
            typeof CLIENT_DEFINITIONS.instructions,
            typeof CLIENT_DEFINITIONS.streams
          >
        >
      > | null = null;
      let catalogStream: { close(): void } | null = null;

      const server = createServer((req, res) => {
        if (req.url === '/api/v1/organizations') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              organizations: [{ id: ORG_ID, name: 'Org A', role: 'ADMIN' }],
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ projects: [] }));
      });
      await new Promise<void>((resolveListen) =>
        server.listen(0, '127.0.0.1', () => resolveListen()),
      );
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind loopback cloud stub');
      }
      const cloud = {
        baseUrl: `http://127.0.0.1:${address.port}`,
        wellKnownNamespace: 'canopy',
        apiNamespace: 'desktop-app',
      };

      try {
        const journalDir = path.join(root, 'org-shared-multi-repo-creations');
        const store = createSharedMultiRepoJournalStore({
          rootDir: () => journalDir,
          writeAtomic: async (filePath, content) => {
            await mkdir(path.dirname(filePath), { recursive: true });
            await writeFile(filePath, content, 'utf8');
          },
        });
        const params = CreateSharedMultiRepoParamsSchema.parse({
          mode: 'combine',
          selections: [{ kind: 'project', id: PROJECT_ID }],
          request: {
            organizationId: ORG_ID,
            creationKey: 'framed-route-key-1',
            name: 'Framed Route Project',
            sourceProjects: [{ projectId: PROJECT_ID, expectedRevision: 1 }],
          },
        });
        const expectedStatus = {
          creationKey: 'framed-route-key-1',
          organizationId: ORG_ID,
          deviceId: DEVICE_ID,
          state: 'ready' as const,
          updatedAt: '2026-12-20T01:00:00.000Z',
        };
        await store.write({
          version: 1,
          accountId: 'account-framed-1',
          deviceId: DEVICE_ID,
          params,
          requestDigest: createHash('sha256')
            .update(JSON.stringify(params))
            .digest('hex'),
          createdAt: '2026-12-20T00:55:00.000Z',
          status: expectedStatus,
        });

        const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
        runningDaemon = await startCanopyDaemon({
          dataRoot: root,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: path.join(root, 'secure'),
          coworkManagedDirName: '.canopy',
          environment: { PATH: process.env.PATH, HOME: process.env.HOME },
          ownerSecret: OWNER_SECRET,
          secretProtectionFor: () => kit.port,
          cloudAccount: { cloud, activationSelected: true },
          idleGraceMs: 60_000,
        });

        const daemon = runningDaemon;
        const dataRootHash = createHash('sha256').update(root).digest('hex');
        const authSecret = await readFile(daemon.descriptor.tokenRef, 'utf8');
        framedClient = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: daemon.descriptor.endpoint.path,
            auth: { secret: authSecret, dataRootHash },
          },
          desktopPeerProof: (id: string): string =>
            createCanopyDesktopPeerProof(OWNER_SECRET, id, dataRootHash),
          clientName: 'desktop-smr-route-golden',
          clientVersion: '0',
          definitions: CLIENT_DEFINITIONS,
        });

        expect(
          framedClient.manifest.has(
            'operations',
            'core.workspace.sharedMultiRepo.getCreation',
          ),
        ).toBe(true);
        expect(
          framedClient.manifest.has(
            'operations',
            'core.workspace.sharedMultiRepo.listCreations',
          ),
        ).toBe(true);

        await framedClient.instruction('core.client.lease.acquire', {
          clientInstanceId: 'electron-main:shared-multi-repo-creations',
          interfaceKind: 'desktop',
          label: 'Shared Multi-Repo Route Golden',
          interactive: true,
          foreground: true,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });

        await framedClient.instruction(
          'core.integration.cloudAccount.provision',
          {
            entry: {
              apiKey: 'cnp_live_framed_route_test_key',
              authMode: 'oauth',
              credentialSource: 'oauth_desktop',
              account: {
                id: 'account-framed-1',
                name: 'Framed User',
                email: 'framed@example.com',
                role: 'ADMIN',
              },
              capabilities: ['org-projects-v1'],
              organizations: [
                { id: ORG_ID, name: 'Org A', slug: 'org-a', role: 'ADMIN' },
              ],
              organizationsVerified: true,
              createdAt: '2026-12-20T00:50:00.000Z',
              updatedAt: '2026-12-20T00:50:00.000Z',
            },
            endpointAuthority: cloudAccountEndpointAuthority(cloud),
            expectedCredentialDigest: null,
            expectedCredentialGeneration: 0,
          },
        );

        catalogStream = await framedClient.openStream(
          'core.orgProject.catalog.events',
          { installId: DEVICE_ID },
        );

        const connected = framedClient;
        const authorityId = connected.identity.authorityId;
        if (authorityId === null) {
          throw new Error('Expected daemon authorityId on connected client');
        }

        for (const platform of ['darwin', 'linux', 'win32'] as const) {
          const access = createDaemonSharedMultiRepoCreationsAccess({
            operations: [
              'core.workspace.sharedMultiRepo.getCreation',
              'core.workspace.sharedMultiRepo.listCreations',
            ],
            clientInstanceId: 'electron-main:shared-multi-repo-creations',
            grants: ['core.workspace.read'],
            selected: () => selectDaemonSharedMultiRepoCreations(platform),
            unavailable: () =>
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'daemon unavailable',
                retry: { kind: 'same_request' },
              }),
            notOffered: () =>
              new CanopyOperationError({
                kind: 'capability_unavailable',
                message: 'operation not offered',
                retry: { kind: 'never' },
              }),
            connections: () => ({
              get: (): Promise<
                ElectronDaemonSession<DaemonSharedMultiRepoCreationsClient>
              > =>
                Promise.resolve(createStubSession(connected, 'lease-framed-1')),
            }),
            filesContext: () =>
              Promise.resolve({
                authorityId,
                canonicalDataRoot: root,
              }),
            sameDataRoot: (candidate) => Promise.resolve(candidate === root),
            health: {
              isLatched: () => false,
              enableConsumer: () => undefined,
              noteFallback: () => undefined,
            },
            onLeaseActive: () => (): void => undefined,
            adoptOwner: () => Promise.resolve(),
            isAnotherBuild: () => false,
          });

          try {
            const fetched = await getDaemonSharedMultiRepoCreation(
              DESKTOP_CALLER,
              { creationKey: 'framed-route-key-1' },
              (key) => access.getCreation(key),
            );
            expect(fetched).toEqual(expectedStatus);
            expect(hasHostAbsolutePath(fetched)).toBe(false);

            const missing = await getDaemonSharedMultiRepoCreation(
              DESKTOP_CALLER,
              { creationKey: 'nonexistent-key' },
              (key) => access.getCreation(key),
            );
            expect(missing).toBeNull();

            const listed = await listDaemonSharedMultiRepoCreations(
              DESKTOP_CALLER,
              { limit: 10 },
              (limit) => access.listCreations(limit),
            );
            expect(listed).toEqual([expectedStatus]);
            expect(hasHostAbsolutePath(listed)).toBe(false);
          } finally {
            access.resetForTests();
          }
        }
      } finally {
        catalogStream?.close();
        if (framedClient !== null) {
          await framedClient.close().catch(() => undefined);
        }
        if (runningDaemon !== null) {
          await runningDaemon.stop('test-teardown').catch(() => undefined);
        }
        await new Promise<void>((resolveClose) =>
          server.close(() => resolveClose()),
        );
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);

    it.each(['darwin', 'linux', 'win32'] as const)(
      'fails closed with capability_unavailable on %s when client.manifest.has omits the operation (zero query calls)',
      async (platform: PlatformOperatingSystem) => {
        const queryMock = jest.fn(() =>
          Promise.reject(new Error('query must not be called')),
        );
        const manifestHas = jest.fn(() => false);
        const clientSignal = new AbortController().signal;
        const stubClient: DaemonSharedMultiRepoCreationsClient = {
          query: queryMock,
          instruction: jest.fn(() =>
            Promise.reject(new Error('unexpected instruction')),
          ),
          manifest: {
            has: manifestHas,
            operations: new Set<string>(),
            events: new Set<string>(),
            streams: new Set<string>(),
            schemaRevisions: new Map(),
          },
          signal: clientSignal,
          identity: {
            connectionId: 'conn-test',
            authorityId: 'auth-test',
            runtimeId: 'runtime-test',
            hostId: 'host-test',
            daemonEpoch: 'epoch-test',
            profile: 'core+worker',
            buildVersion: 'test',
            protocolVersion: 1,
          },
          close: () => Promise.resolve(),
        };

        const adoptOwner = jest.fn(() => Promise.resolve());
        const access = createDaemonSharedMultiRepoCreationsAccess({
          operations: [
            'core.workspace.sharedMultiRepo.getCreation',
            'core.workspace.sharedMultiRepo.listCreations',
          ],
          clientInstanceId: 'electron-main:shared-multi-repo-creations',
          grants: ['core.workspace.read'],
          selected: () => selectDaemonSharedMultiRepoCreations(platform),
          unavailable: () =>
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'daemon unavailable',
              retry: { kind: 'same_request' },
            }),
          notOffered: () =>
            new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                "The app's background service does not support reading shared project creations.",
              retry: { kind: 'never' },
            }),
          connections: () => ({
            get: (): Promise<
              ElectronDaemonSession<DaemonSharedMultiRepoCreationsClient>
            > => Promise.resolve(createStubSession(stubClient)),
          }),
          filesContext: () =>
            Promise.resolve({
              authorityId: 'auth-test',
              canonicalDataRoot: '/data',
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => false,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: () => (): void => undefined,
          adoptOwner,
          isAnotherBuild: () => false,
        });

        try {
          await expect(
            getDaemonSharedMultiRepoCreation(
              DESKTOP_CALLER,
              { creationKey: 'k1' },
              (key) => access.getCreation(key),
            ),
          ).rejects.toMatchObject({
            payload: { kind: 'capability_unavailable' },
          });
          await expect(
            listDaemonSharedMultiRepoCreations(
              DESKTOP_CALLER,
              { limit: 5 },
              (limit) => access.listCreations(limit),
            ),
          ).rejects.toMatchObject({
            payload: { kind: 'capability_unavailable' },
          });
          expect(manifestHas).toHaveBeenCalledWith(
            'operations',
            'core.workspace.sharedMultiRepo.getCreation',
          );
          expect(manifestHas).toHaveBeenCalledWith(
            'operations',
            'core.workspace.sharedMultiRepo.listCreations',
          );
          expect(adoptOwner).toHaveBeenCalled();
          expect(queryMock).not.toHaveBeenCalled();
        } finally {
          access.resetForTests();
        }
      },
    );

    it('fails closed with unavailable when daemon client is absent or latched unhealthy', async () => {
      const unreachableAccess = createDaemonSharedMultiRepoCreationsAccess({
        operations: [
          'core.workspace.sharedMultiRepo.getCreation',
          'core.workspace.sharedMultiRepo.listCreations',
        ],
        clientInstanceId: 'electron-main:shared-multi-repo-creations',
        grants: ['core.workspace.read'],
        selected: () => selectDaemonSharedMultiRepoCreations('win32'),
        unavailable: () =>
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'daemon unavailable',
            retry: { kind: 'same_request' },
          }),
        notOffered: () =>
          new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'not offered',
            retry: { kind: 'never' },
          }),
        connections: () => ({
          get: (): Promise<
            ElectronDaemonSession<DaemonSharedMultiRepoCreationsClient>
          > => Promise.reject(new Error('connect ECONNREFUSED')),
        }),
        filesContext: () =>
          Promise.resolve({
            authorityId: 'auth-test',
            canonicalDataRoot: '/data',
          }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => false,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: () => (): void => undefined,
        adoptOwner: () => Promise.resolve(),
        isAnotherBuild: () => false,
      });

      const latchedAccess = createDaemonSharedMultiRepoCreationsAccess({
        operations: [
          'core.workspace.sharedMultiRepo.getCreation',
          'core.workspace.sharedMultiRepo.listCreations',
        ],
        clientInstanceId: 'electron-main:shared-multi-repo-creations',
        grants: ['core.workspace.read'],
        selected: () => selectDaemonSharedMultiRepoCreations('darwin'),
        unavailable: () =>
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'daemon latched',
            retry: { kind: 'same_request' },
          }),
        notOffered: () =>
          new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'not offered',
            retry: { kind: 'never' },
          }),
        connections: () => ({
          get: (): Promise<
            ElectronDaemonSession<DaemonSharedMultiRepoCreationsClient>
          > => Promise.reject(new Error('should not connect')),
        }),
        filesContext: () =>
          Promise.resolve({
            authorityId: 'auth-test',
            canonicalDataRoot: '/data',
          }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => true,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: () => (): void => undefined,
        adoptOwner: () => Promise.resolve(),
        isAnotherBuild: () => false,
      });

      try {
        await expect(
          getDaemonSharedMultiRepoCreation(
            DESKTOP_CALLER,
            { creationKey: 'k1' },
            (key) => unreachableAccess.getCreation(key),
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        await expect(
          listDaemonSharedMultiRepoCreations(DESKTOP_CALLER, {}, (limit) =>
            unreachableAccess.listCreations(limit),
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        await expect(
          getDaemonSharedMultiRepoCreation(
            DESKTOP_CALLER,
            { creationKey: 'k1' },
            (key) => latchedAccess.getCreation(key),
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      } finally {
        unreachableAccess.resetForTests();
        latchedAccess.resetForTests();
      }
    });

    describe('org-projects:shared-multi-repo-get-creation (IPC_CHANNELS.orgProjectsSharedMultiRepoGetCreation) and org-projects:shared-multi-repo-list-creations (IPC_CHANNELS.orgProjectsSharedMultiRepoListCreations) IPC wiring', () => {
      let registerModule: typeof RegisterIpcModule;
      let routeModule: typeof SharedMultiRepoRouteModule;
      let ipcModule: typeof SharedMultiRepoIpcModule;
      let channels: (typeof DesktopSharedTypesModule)['IPC_CHANNELS'];
      const spies: jest.SpyInstance[] = [];

      beforeAll(async () => {
        await jest.isolateModulesAsync(async () => {
          registerModule = await import('../../ipc/register');
          routeModule =
            await import('../../lib/daemon-shared-multi-repo-creations-route');
          ipcModule = await import('../../ipc/org-shared-multi-repo');
          ({ IPC_CHANNELS: channels } =
            await import('@canopy/desktop-shared/types'));
        });
      });

      afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
      });

      function mountIpcHandlers(resolvedCaller: CanopyCallerDescriptor): {
        getCreation: (event: unknown, request: unknown) => unknown;
        listCreations: (event: unknown, request: unknown) => unknown;
        getRouteSpy: jest.SpyInstance;
        listRouteSpy: jest.SpyInstance;
        dispatcherQuery: jest.Mock;
      } {
        const handlers = new Map<
          string,
          (event: unknown, request: unknown) => unknown
        >();
        spies.push(
          jest.spyOn(registerModule, 'registerIpcHandler').mockImplementation(((
            channel: string,
            handler: (event: unknown, request: unknown) => unknown,
          ): void => {
            handlers.set(channel, handler);
          }) as never),
        );
        const sample = {
          creationKey: 'ipc-key-1',
          organizationId: ORG_ID,
          deviceId: DEVICE_ID,
          state: 'ready' as const,
          updatedAt: '2026-12-20T01:05:00.000Z',
        };
        const getRouteSpy = jest
          .spyOn(routeModule, 'getDaemonSharedMultiRepoCreation')
          .mockResolvedValue(sample);
        const listRouteSpy = jest
          .spyOn(routeModule, 'listDaemonSharedMultiRepoCreations')
          .mockResolvedValue([sample]);
        spies.push(getRouteSpy, listRouteSpy);
        const dispatcherQuery = jest.fn();
        ipcModule.registerSharedMultiRepoHandlers({
          dispatcher: {
            query: dispatcherQuery,
            instruction: jest.fn(),
          },
          resolveCaller: () => resolvedCaller,
        });
        const getCreation = handlers.get(
          channels.orgProjectsSharedMultiRepoGetCreation,
        );
        const listCreations = handlers.get(
          channels.orgProjectsSharedMultiRepoListCreations,
        );
        if (!getCreation || !listCreations) {
          throw new Error('shared multi-repo creation handlers not registered');
        }
        return {
          getCreation,
          listCreations,
          getRouteSpy,
          listRouteSpy,
          dispatcherQuery,
        };
      }

      it('routes both renderer IPC channels to core-daemon and never calls runtime.dispatcher.query', async () => {
        expect(channels.orgProjectsSharedMultiRepoGetCreation).toBe(
          'org-projects:shared-multi-repo-get-creation',
        );
        expect(channels.orgProjectsSharedMultiRepoListCreations).toBe(
          'org-projects:shared-multi-repo-list-creations',
        );
        const {
          getCreation,
          listCreations,
          getRouteSpy,
          listRouteSpy,
          dispatcherQuery,
        } = mountIpcHandlers({ ...DESKTOP_CALLER, grants: [] });

        const got = await getCreation({}, { creationKey: 'ipc-key-1' });
        expect(got).toMatchObject({ creationKey: 'ipc-key-1', state: 'ready' });
        expect(getRouteSpy).toHaveBeenCalledWith(
          { ...DESKTOP_CALLER, grants: ['core.workspace.read'] },
          { creationKey: 'ipc-key-1' },
        );

        const listed = await listCreations({}, { limit: 25 });
        expect(listed).toEqual([
          expect.objectContaining({ creationKey: 'ipc-key-1' }),
        ]);
        expect(listRouteSpy).toHaveBeenCalledWith(
          { ...DESKTOP_CALLER, grants: ['core.workspace.read'] },
          { limit: 25 },
        );

        expect(dispatcherQuery).not.toHaveBeenCalled();
      });

      it('propagates daemon unavailability fail-closed with zero fallback to runtime.dispatcher.query', async () => {
        const {
          getCreation,
          listCreations,
          getRouteSpy,
          listRouteSpy,
          dispatcherQuery,
        } = mountIpcHandlers({ ...DESKTOP_CALLER, grants: [] });
        const unavailable = new CanopyOperationError({
          kind: 'unavailable',
          message: 'daemon unavailable',
          retry: { kind: 'same_request' },
        });
        const notOffered = new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'op absent',
          retry: { kind: 'never' },
        });
        getRouteSpy.mockRejectedValueOnce(unavailable);
        listRouteSpy.mockRejectedValueOnce(notOffered);

        await expect(
          getCreation({}, { creationKey: 'ipc-key-1' }),
        ).rejects.toBe(unavailable);
        await expect(listCreations({}, {})).rejects.toBe(notOffered);
        expect(dispatcherQuery).not.toHaveBeenCalled();
      });

      it('rejects malformed params before calling the daemon route', () => {
        const { getCreation, listCreations, getRouteSpy, listRouteSpy } =
          mountIpcHandlers({ ...DESKTOP_CALLER, grants: [] });
        expect(() => getCreation({}, { creationKey: '' })).toThrow();
        expect(() => listCreations({}, { limit: -1 })).toThrow();
        expect(getRouteSpy).not.toHaveBeenCalled();
        expect(listRouteSpy).not.toHaveBeenCalled();
      });
    });
  });
}
