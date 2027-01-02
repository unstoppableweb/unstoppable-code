import { randomUUID } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { rethrowGitReadOutage } from '../lib/git-error-classification';
import { runWithGitRequestContext } from '@canopy/desktop-shared/node/git-request-context';
import { withGitObservation } from '../lib/git-observation';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { RetiredChatScopeError } from '../lib/retired-chat-scope-guard';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { withWorktreeGitRead } from '../lib/worktree-read-availability';
import {
  isSafeWorkerGitRelativePath,
  WorkerGitCheckoutScopeSchema,
} from '@canopy/protocol/canopy-core';
import {
  pairedRevertRefused,
  routeWindowFileRevert,
} from '../canopy-runtime/daemon-checkout-write-route';
import { logMainProcessError } from '../lib/main-process-logging';
import { realpathSync } from 'node:fs';
import {
  readActivityOutputTail,
  resolveActivityOutputPath,
} from '@canopy/core-runtime/node/worktree/activity-full-output';
import { open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  WORKSPACE_ROOT_REPO_ID,
  type ActivityChangedFilesRequest,
  type ActivityChangedFilesResponse,
  type ActivityFileDiffRequest,
  type ActivityFileDiffResponse,
  type ActivityLiveBgTasksChangedEvent,
  type ActivityLiveBgTasksRequest,
  type ActivityLiveBgTasksResponse,
  type ActivityReadFullOutputRequest,
  type ActivityReadFullOutputResponse,
  type ActivityReadTaskOutputRequest,
  type ActivityReadTaskOutputResponse,
  type ActivityReadWorkflowRunRequest,
  type ActivityReadChatWorkflowRunRequest,
  type ActivityReadChatWorkflowAgentTranscriptRequest,
  type ActivityReadWorkflowAgentTranscriptRequest,
  type ActivityReadWorkflowAgentTranscriptResponse,
  type ActivityRevertFileRequest,
  type ActivityStartOutputPollingRequest,
  type ActivityStopBgProcessRequest,
  type ActivityStopBgProcessOutcome,
  type ActivityStopOutputPollingRequest,
  type ChangedFileInfo,
  type ChangedFileStatus,
  type FileDiffSource,
  type TurnFileDiffRequest,
  type TurnFileDiffResponse,
  type WorkflowRunState,
} from '@canopy/desktop-shared/types';
import { isMultiRepoWorkspace } from '../lib/workspace-registry';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { revalidateDefaultBranchInBackground } from '../lib/git-default-branch';
import {
  fetchOrigin,
  getChangedFilesList,
  listedChangePaths,
  namedExactlyOnDisk,
  getFileDiffUncommitted,
  getFileDiffCommitted,
  getFileDiffCombined,
  capturedTurnPath,
  getFileDiffBetweenTrees,
  remoteReadPin,
  withWorkingTreePin,
  workingTreeIgnoreState,
  type FileDiffContent,
} from '../lib/git';
import { startOutputPolling, stopOutputPolling } from '../lib/bg-output-poller';
import {
  readTaskOutputFile,
  TASK_OUTPUT_GENERATION,
} from '../lib/task-output-reader';
import {
  deriveWorkflowRunStatePath,
  deriveWorkflowAgentTranscriptPath,
  deriveWorkflowJournalPath,
  deriveWorkflowAgentMetaPath,
  assertAllowedWorkflowPath,
  noteWorkflowReceipts,
  type WorkflowReceiptSearch,
  modifiedWithinWorkflowDir,
  readWithinWorkflowDir,
  WORKFLOW_RUN_ID_RE,
  SAFE_WORKFLOW_AGENT_ID_RE,
  parseWorkflowRunState,
  parseWorkflowJournalAgents,
  parseAgentMeta,
  extractAgentTranscriptStartedAt,
  extractAgentPromptPreview,
  buildLiveWorkflowRunState,
  readWorkflowAgentTranscript,
  readWorkflowArtifactFile,
  type WorkflowLiveAgentDetails,
} from '../lib/workflow-run-reader';
import {
  agentSessionRuntime,
  getLiveBackgroundTasksForChat,
  subscribeLiveBackgroundTasks,
} from '@canopy/core-runtime/node/agent/session';
import { parseDelegationSessionKey } from '@canopy/core-runtime/node/agent/session';
import { sendToAllWindows } from '../lib/window-send';
import { emitSessionEndedBackgroundTaskNotification } from '../lib/session-ended-background-tasks';
import { validateId } from '../lib/validation';
import { isPathInside } from '../lib/path-safety';
import {
  listWorkspaceWorktreeRepoEntries,
  type WorktreeRepoEntry,
} from '../lib/worktree-repo-entries';
import { resolveEffectiveBaseBranchForRepo } from '../lib/worktree-base-branches';
import { registerIpcHandler } from './register';
import type { SecretSafeReply } from '../agent-secrets/secret-safe-view';
import { secretSafeView } from '../agent-secrets/view-redaction';
import {
  pairedTaskOpen,
  PairedChatRefusedError,
} from '../remote-control/host/paired-chat-access';
import { pairedReaderMaySeeRun } from '../remote-control/host/paired-chat-copies';
import { chatClosedForPairedWindow } from '../remote-control/host/paired-window-chat';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
  remoteBridgeIsOneWindow,
} from '../remote-control/host/bridge-window';
import { assertWritableScope } from '../lib/read-only-scope';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { TRANSCRIPT_BLOCK_PAGE_LIMIT } from '@canopy/protocol/canopy-core/core';
import type {
  PersistedChatBlock,
  PersistedChatMessage,
} from '@canopy/agent-transcript/types';
import { isPersistedChatBlock } from '../lib/persisted-chat-message-validation';
import type { WorkerGitDispatcher } from '../canopy-runtime/worker-git-adapter';
import {
  listCommittedChangedFiles,
  listUncommittedChangedFiles,
  type GitReadRouteRequest,
} from '../canopy-runtime/worker-git-dispatch';
import type { DaemonGitRoute } from '../canopy-runtime/daemon-git-route';
import type { DesktopIpcCallerResolver } from './file-tree';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';

type DesktopCanopyTranscriptPages = Pick<
  DesktopCanopyDispatcher,
  'queryChatTranscriptPageForLegacyIpc' | 'query'
>;
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import {
  readActivityFileDiffInDaemon,
  readActivityFullOutputInDaemon,
  readActivityTurnFileDiffInDaemon,
  readActivityWorkflowAgentTranscriptInDaemon,
  readActivityWorkflowRunInDaemon,
} from '../lib/daemon-worktree-activity-route';
import {
  startActivityOutputPollingInDaemon,
  stopActivityOutputPollingInDaemon,
} from '../lib/daemon-activity-output-polling-route';
import {
  handleActivityBgTasksHostRequest,
  listLiveBgTasksInDaemon,
  readTaskOutputInDaemon,
  stopBgProcessInDaemon,
  withDaemonLiveBgTasks,
} from '../lib/daemon-activity-bg-tasks-route';
import { guardBotEntry } from '../bots/bot-entry-guard';

type SafeActivityDiff = SecretSafeReply<ActivityFileDiffResponse>;
type SafeTurnDiff = SecretSafeReply<TurnFileDiffResponse>;

const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
let unsubscribeLiveBackgroundTasks: (() => void) | null = null;
const pendingLiveBackgroundTaskKeys = new Set<string>();

function flushLiveBackgroundTaskChanges(): void {
  const sessionKeys = Array.from(pendingLiveBackgroundTaskKeys);
  pendingLiveBackgroundTaskKeys.clear();

  for (const sessionKey of sessionKeys) {
    const chat = parseDelegationSessionKey(sessionKey);
    if (!chat) continue;

    const tasks = getLiveBackgroundTasksForChat(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
    );
    const event: ActivityLiveBgTasksChangedEvent = withDaemonLiveBgTasks({
      ...chat,
      sessionActive: tasks !== undefined,
      liveTasks: tasks ?? [],
    });

    try {
      sendToAllWindows(IPC_CHANNELS.activityLiveBgTasksChanged, event);
    } catch (error: unknown) {
      logMainProcessError(
        'Live background-task change broadcast failed',
        error,
      );
    }
  }
}

function validateTaskId(value: string, label: string): void {
  if (!value || !SAFE_TASK_ID_RE.test(value)) {
    throw new Error(
      `Invalid ${label}: must be alphanumeric with hyphens, dots, or underscores`,
    );
  }
}

function claudeTmpdirOutputRoot(): string | null {
  const configured = process.env.CLAUDE_CODE_TMPDIR;
  const uid = process.getuid?.();
  if (!configured || !isAbsolute(configured) || uid === undefined) return null;
  let real = configured;
  try {
    real = realpathSync.native(configured);
  } catch {}
  return join(real, `claude-${uid}`);
}

const MAX_LIVE_PROMPT_PREFIX_BYTES = 16 * 1024;
const LIVE_PROMPT_MAX_CHARS = 400;
const MAX_LIVE_META_BYTES = 64 * 1024;

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
}

async function readWorkflowFilePrefix(
  derivedPath: string,
  maxBytes: number,
): Promise<string> {
  const validated = assertAllowedWorkflowPath(derivedPath);
  const file = await open(validated, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await file.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await file.close();
  }
}

interface WorkflowRunFiles {
  read(path: string, maxBytes?: number): Promise<string>;
  modified(path: string): Promise<number>;
}

const localWorkflowRunFiles: WorkflowRunFiles = {
  read: (path, maxBytes) =>
    maxBytes === undefined
      ? readWorkflowArtifactFile(assertAllowedWorkflowPath(path))
      : readWorkflowFilePrefix(path, maxBytes),
  modified: async (path) =>
    (await stat(assertAllowedWorkflowPath(path))).mtimeMs,
};

function withinWorkflowRunFiles(transcriptDir: string): WorkflowRunFiles {
  return {
    read: (path, maxBytes) =>
      readWithinWorkflowDir(path, transcriptDir, maxBytes),
    modified: (path) => modifiedWithinWorkflowDir(path, transcriptDir),
  };
}

async function resolvedRunDir(
  transcriptDir: string,
  runId: string,
): Promise<string | null> {
  const runDir = await realpath(transcriptDir);
  if (runDir.split(sep).slice(-3).join('/') !== `subagents/workflows/${runId}`)
    return null;
  assertAllowedWorkflowPath(runDir);
  return runDir;
}

const MAX_RECEIPT_PAGES = 20;
const MAX_RECEIPT_BLOCK_PAGES = 8;

async function withPagedBlocks(
  dispatcher: DesktopCanopyTranscriptPages,
  caller: CanopyCallerDescriptor,
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  message: PersistedChatMessage,
): Promise<PersistedChatMessage> {
  if (message.blocksRef === undefined) return message;
  const blocks: PersistedChatBlock[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < MAX_RECEIPT_BLOCK_PAGES; pages += 1) {
    const page = await dispatcher.query(
      'core.chat.transcript.blocks.page',
      {
        scope,
        messageId: message.id,
        limit: TRANSCRIPT_BLOCK_PAGE_LIMIT,
        cursor,
      },
      { caller },
    );
    if ('projection' in page) throw new Error('Expected raw block pages.');
    blocks.push(...page.blocks.filter(isPersistedChatBlock));
    if (page.cursor === undefined) return { ...message, blocks };
    cursor = page.cursor;
  }
  throw new Error('A paged row has more blocks than a receipt search reads.');
}

async function chatWorkflowTranscriptDir(
  dispatcher: DesktopCanopyTranscriptPages,
  caller: CanopyCallerDescriptor,
  request: ActivityReadChatWorkflowRunRequest,
): Promise<string | null> {
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  let page = (
    await dispatcher.queryChatTranscriptPageForLegacyIpc({ scope }, { caller })
  ).legacyResult;
  const search: WorkflowReceiptSearch = {
    runId: request.runId,
    calls: new Set(),
    dirs: new Map(),
  };
  for (let pages = 1; ; pages += 1) {
    for (const row of page.messages) {
      let blocks: PersistedChatMessage['blocks'];
      try {
        blocks = (await withPagedBlocks(dispatcher, caller, scope, row)).blocks;
      } catch {
        continue;
      }
      const dir = noteWorkflowReceipts(search, blocks);
      if (dir !== null) return dir;
    }
    if (page.before === undefined || pages >= MAX_RECEIPT_PAGES) return null;
    const before = page.before;
    page = (
      await dispatcher.queryChatTranscriptPageForLegacyIpc(
        { scope, before, transcriptRevision: page.transcriptRevision },
        { caller },
      )
    ).legacyResult;
    if (page.before === before) return null;
  }
}

async function buildLiveWorkflowRun(
  transcriptDir: string,
  runId: string,
  files: WorkflowRunFiles = localWorkflowRunFiles,
): Promise<WorkflowRunState | null> {
  let journalText: string;
  let journalModifiedAt: number | undefined;
  try {
    const journalPath = deriveWorkflowJournalPath(transcriptDir);
    journalText = await files.read(journalPath);
    try {
      journalModifiedAt = await files.modified(journalPath);
    } catch {}
  } catch {
    return null;
  }

  const journalAgents = parseWorkflowJournalAgents(journalText);
  if (journalAgents.length === 0) {
    return null;
  }

  const agentDetails: WorkflowLiveAgentDetails[] = [];
  for (const { agentId } of journalAgents) {
    let meta: ReturnType<typeof parseAgentMeta> = {};
    try {
      const metaText = await files.read(
        deriveWorkflowAgentMetaPath(transcriptDir, agentId),
        MAX_LIVE_META_BYTES,
      );
      meta = parseAgentMeta(metaText);
    } catch {}

    let promptPreview: string | undefined;
    let startedAt: number | undefined;
    let modifiedAt: number | undefined;
    try {
      const transcriptPath = deriveWorkflowAgentTranscriptPath(
        transcriptDir,
        agentId,
      );
      const prefix = await files.read(
        transcriptPath,
        MAX_LIVE_PROMPT_PREFIX_BYTES,
      );
      const extracted = extractAgentPromptPreview(prefix);
      if (extracted) {
        promptPreview = truncateText(
          extracted.replace(/\s+/g, ' '),
          LIVE_PROMPT_MAX_CHARS,
        );
      }
      startedAt = extractAgentTranscriptStartedAt(prefix);
    } catch {}
    try {
      const transcriptPath = deriveWorkflowAgentTranscriptPath(
        transcriptDir,
        agentId,
      );
      modifiedAt = await files.modified(transcriptPath);
    } catch {}

    agentDetails.push({
      agentId,
      ...meta,
      ...(promptPreview ? { promptPreview } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    });
  }

  return buildLiveWorkflowRunState(
    runId,
    journalText,
    agentDetails,
    journalModifiedAt,
  );
}

function validateFilePath(filePath: string): void {
  const hasTraversal = filePath
    .split(/[\\/]+/)
    .some((segment) => segment === '..');

  if (!filePath || hasTraversal || isAbsolute(filePath)) {
    throw new Error('Invalid filePath');
  }
}

function ignoredFileRefusal(): Error {
  return classifyError(
    new Error('Ignored files are not shown remotely'),
    'input.remote_ignored_file_refused',
  );
}

function validateChangedFileStatus(status: ChangedFileStatus): void {
  const validStatuses: ChangedFileStatus[] = [
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'unmerged',
    'type-changed',
    'untracked',
    'unknown',
  ];
  if (!validStatuses.includes(status)) {
    throw new Error('Invalid file status');
  }
}

function resolveRepoPath(
  worktreePath: string,
  projectId: string,
  repoId?: string,
): string {
  if (repoId && isMultiRepoWorkspace(projectId)) {
    if (repoId === WORKSPACE_ROOT_REPO_ID) {
      return worktreePath;
    }
    validateId(repoId, 'repoId');
    const repoPath = join(worktreePath, 'repos', repoId);
    if (!isPathInside(worktreePath, repoPath)) {
      throw new Error('Invalid repoId');
    }
    return repoPath;
  }
  return worktreePath;
}

async function resolveContainedRepoPath(
  worktreePath: string,
  projectId: string,
  repoId?: string,
): Promise<string> {
  const repoPath = resolveRepoPath(worktreePath, projectId, repoId);
  if (repoPath === worktreePath) return repoPath;
  const [root, repo] = await Promise.all([
    realpath(worktreePath),
    realpath(repoPath),
  ]);
  if (!isPathInside(root, repo)) throw new Error('Invalid repoId');
  return repo;
}

function sortByPath(files: ChangedFileInfo[]): ChangedFileInfo[] {
  return files.sort((left, right) =>
    `${left.repoName ?? ''}/${left.path}`.localeCompare(
      `${right.repoName ?? ''}/${right.path}`,
    ),
  );
}

const AUTOMATIC_ACTIVITY_FETCH_TTL_MS = 5 * 60_000;
const AUTOMATIC_ACTIVITY_FETCH_OPTIONS = Object.freeze({
  ttlMs: AUTOMATIC_ACTIVITY_FETCH_TTL_MS,
  backgroundPriority: true,
});
const AUTOMATIC_ACTIVITY_FETCH_HEAD_START_MS = 3_000;

async function waitForFetchHeadStart(fetch: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    fetch,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, AUTOMATIC_ACTIVITY_FETCH_HEAD_START_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

function listOnGitFailure(error: unknown): ChangedFileInfo[] {
  rethrowGitReadOutage(error);
  if (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'cancelled'
  )
    throw error;
  return [];
}

async function containedRepoEntries(
  worktreePath: string,
  entries: readonly WorktreeRepoEntry[],
): Promise<WorktreeRepoEntry[]> {
  const root = await realpath(worktreePath);
  const contained: WorktreeRepoEntry[] = [];
  for (const entry of entries) {
    const repoPath = await realpath(entry.repoPath).catch(() => null);
    if (repoPath !== null && isPathInside(root, repoPath))
      contained.push(entry);
  }
  return contained;
}

async function getWorkspaceChangedFiles(
  dispatcher: WorkerGitDispatcher,
  caller: CanopyCallerDescriptor,
  workspaceId: string,
  worktreeId: string,
  routing: GitReadRouteRequest | undefined,
): Promise<ActivityChangedFilesResponse> {
  const worktreePath = resolveWorktreeCwd(workspaceId, worktreeId);
  const repoEntries = await containedRepoEntries(
    worktreePath,
    await listWorkspaceWorktreeRepoEntries(workspaceId, worktreePath),
  );

  const results = await Promise.all(
    repoEntries.map((entry) =>
      withGitObservation(async () => {
        await waitForFetchHeadStart(
          fetchOrigin(entry.repoPath, AUTOMATIC_ACTIVITY_FETCH_OPTIONS),
        );
        revalidateDefaultBranchInBackground(entry.repoPath);
        const effectiveBaseBranch = await resolveEffectiveBaseBranchForRepo({
          projectId: workspaceId,
          worktreeId,
          repoId: entry.repoId,
          repoPath: entry.repoPath,
          allowRemoteLookup: false,
        });
        const target = {
          projectId: workspaceId,
          worktreeId,
          repoId: entry.repoId,
          repoPath: entry.repoPath,
        };
        const [uncommitted, committed] = await Promise.all([
          listUncommittedChangedFiles(
            dispatcher,
            caller,
            target,
            routing,
          ).catch(listOnGitFailure),
          listCommittedChangedFiles(
            dispatcher,
            caller,
            target,
            effectiveBaseBranch.branch ?? undefined,
            routing,
          ).catch(listOnGitFailure),
        ]);
        const enrich = (file: ChangedFileInfo): ChangedFileInfo => ({
          ...file,
          repoId: entry.repoId,
          repoName: entry.repoName,
        });
        return {
          uncommitted: uncommitted.map(enrich),
          committed: committed.map(enrich),
        };
      }),
    ),
  );

  return {
    uncommitted: sortByPath(results.flatMap((r) => r.uncommitted)),
    committed: sortByPath(results.flatMap((r) => r.committed)),
  };
}

export function registerActivityPanelHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: {
    dispatcher: WorkerGitDispatcher & DesktopCanopyTranscriptPages;
    resolveCaller: DesktopIpcCallerResolver;
    daemonGitRoute?: () => DaemonGitRoute;
  },
): void {
  const isLocalCaller = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): boolean =>
    !runtime
      .resolveCaller(event)
      .principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX);
  const assertLocalOutputCaller = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): void => {
    if (!isLocalCaller(event))
      throw new Error('Background output is read only on this computer.');
  };
  unsubscribeLiveBackgroundTasks?.();
  unsubscribeLiveBackgroundTasks = subscribeLiveBackgroundTasks(
    (sessionKey): void => {
      const wasEmpty = pendingLiveBackgroundTaskKeys.size === 0;
      pendingLiveBackgroundTaskKeys.add(sessionKey);
      if (wasEmpty) {
        queueMicrotask(flushLiveBackgroundTaskChanges);
      }
    },
  );

  registerIpcHandler<
    [ActivityChangedFilesRequest],
    ActivityChangedFilesResponse
  >(IPC_CHANNELS.activityChangedFiles, async (event, request) => {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    if (isRetiredPlanChatScope(request.projectId))
      throw new RetiredChatScopeError();
    const route = runtime.daemonGitRoute?.();
    const routing = route && {
      route,
      sender: event.sender,
      owner: route.ownerFor(event.sender),
    };
    return runWithGitRequestContext(
      { source: 'activity-changed-files', requestId: randomUUID() },
      () =>
        withWorktreeGitRead<ActivityChangedFilesResponse>(
          request.projectId,
          request.worktreeId,
          { uncommitted: [], committed: [] },
          () =>
            withGitObservation(async () => {
              if (isMultiRepoWorkspace(request.projectId)) {
                return getWorkspaceChangedFiles(
                  runtime.dispatcher,
                  runtime.resolveCaller(event),
                  request.projectId,
                  request.worktreeId,
                  routing,
                );
              }

              const worktreePath = resolveWorktreeCwd(
                request.projectId,
                request.worktreeId,
              );
              await waitForFetchHeadStart(
                fetchOrigin(worktreePath, AUTOMATIC_ACTIVITY_FETCH_OPTIONS),
              );
              revalidateDefaultBranchInBackground(worktreePath);
              const effectiveBaseBranch =
                await resolveEffectiveBaseBranchForRepo({
                  projectId: request.projectId,
                  worktreeId: request.worktreeId,
                  repoPath: worktreePath,
                  allowRemoteLookup: false,
                });
              const caller = runtime.resolveCaller(event);
              const target = {
                projectId: request.projectId,
                worktreeId: request.worktreeId,
                repoId: WORKSPACE_ROOT_REPO_ID,
                repoPath: worktreePath,
              };
              const [uncommitted, committed] = await Promise.all([
                listUncommittedChangedFiles(
                  runtime.dispatcher,
                  caller,
                  target,
                  routing,
                ),
                listCommittedChangedFiles(
                  runtime.dispatcher,
                  caller,
                  target,
                  effectiveBaseBranch.branch ?? undefined,
                  routing,
                ).catch(listOnGitFailure),
              ]);

              return { uncommitted, committed };
            }),
        ),
    );
  });

  registerIpcHandler<[ActivityFileDiffRequest], SafeActivityDiff>(
    IPC_CHANNELS.activityFileDiff,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateFilePath(request.filePath);

      const validSources: FileDiffSource[] = [
        'uncommitted',
        'committed',
        'combined',
      ];
      if (!validSources.includes(request.source)) {
        throw new Error('Invalid source');
      }

      const worktreePath = resolveWorktreeCwd(
        request.projectId,
        request.worktreeId,
      );
      const repoPath = await resolveContainedRepoPath(
        worktreePath,
        request.projectId,
        request.repoId,
      );
      await guardBotEntry(request.projectId, [repoPath]);
      await waitForFetchHeadStart(fetchOrigin(repoPath));
      revalidateDefaultBranchInBackground(repoPath);
      const effectiveBaseBranch = await resolveEffectiveBaseBranchForRepo({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        repoId:
          request.repoId === WORKSPACE_ROOT_REPO_ID
            ? WORKSPACE_ROOT_REPO_ID
            : request.repoId,
        repoPath,
        allowRemoteLookup: false,
      });

      const remoteCaller = runtime
        .resolveCaller(event)
        .principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX);
      const remote = request.source !== 'committed' && remoteCaller;
      const listing = remoteCaller
        ? await listedChangePaths(
            repoPath,
            request.source === 'uncommitted'
              ? null
              : { baseBranch: effectiveBaseBranch.branch ?? undefined },
            { workingTree: request.source !== 'committed' },
          )
        : undefined;
      const listed = listing?.paths.has(request.filePath) ?? false;
      const found = !remote
        ? undefined
        : listed
          ? await remoteReadPin(repoPath, request.filePath)
          : 'refused';
      if (found === 'refused' || (remoteCaller && !listed))
        throw classifyError(
          new Error('This file is not shown remotely'),
          'input.not_accepted',
        );
      if (
        found &&
        found !== 'absent' &&
        (await workingTreeIgnoreState(repoPath, request.filePath).catch(
          (): 'withheld' => 'withheld',
        )) === 'withheld'
      )
        throw ignoredFileRefusal();
      const pin =
        found &&
        found !== 'absent' &&
        listing?.deleted.has(request.filePath) &&
        !(await namedExactlyOnDisk(repoPath, request.filePath, found).catch(
          () => false,
        ))
          ? 'absent'
          : found;
      const pinned = <T>(read: () => Promise<T>): Promise<T> =>
        pin ? withWorkingTreePin(pin, read) : read();

      const readInProcess = async (): Promise<FileDiffContent> => {
        switch (request.source) {
          case 'uncommitted':
            return pinned(() =>
              getFileDiffUncommitted(repoPath, request.filePath),
            );
          case 'committed':
            return getFileDiffCommitted(
              repoPath,
              request.filePath,
              effectiveBaseBranch.branch ?? undefined,
            );
          case 'combined':
            return pinned(() =>
              getFileDiffCombined(
                repoPath,
                request.filePath,
                effectiveBaseBranch.branch ?? undefined,
              ),
            );
        }
      };

      const effectiveRepoId = isMultiRepoWorkspace(request.projectId)
        ? request.repoId
        : undefined;
      const raw = remoteCaller
        ? await readInProcess()
        : await readActivityFileDiffInDaemon(
            {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
              ...(effectiveRepoId !== undefined
                ? { repoId: effectiveRepoId }
                : {}),
              filePath: request.filePath,
              source: request.source,
              ...(effectiveBaseBranch.branch
                ? { baseBranch: effectiveBaseBranch.branch }
                : {}),
            },
            readInProcess,
          );
      const screened = await secretSafeView({
        kind: 'diff',
        oldValue: raw.oldValue,
        newValue: raw.newValue,
        truncated: raw.truncated,
        ...(raw.imagePreview ? { imagePreview: raw.imagePreview } : {}),
        paths: [join(repoPath, request.filePath)],
      });

      return {
        oldValue: screened.oldValue,
        newValue: screened.newValue,
        filePath: request.filePath,
        source: request.source,
        truncated: raw.truncated,
        binary: raw.binary,
        imagePreview: screened.imagePreview,
      };
    },
  );

  registerIpcHandler<[TurnFileDiffRequest], SafeTurnDiff>(
    IPC_CHANNELS.activityTurnFileDiff,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateFilePath(request.filePath);

      const SHA_RE = /^[0-9a-f]{40,64}$/;
      if (!SHA_RE.test(request.startTree) || !SHA_RE.test(request.endTree)) {
        throw new Error('Invalid tree SHA');
      }

      const worktreePath = resolveWorktreeCwd(
        request.projectId,
        request.worktreeId,
      );
      const repoPath = await resolveContainedRepoPath(
        worktreePath,
        request.projectId,
        request.repoId,
      );

      await guardBotEntry(request.projectId, [repoPath]);
      const remoteCaller = runtime
        .resolveCaller(event)
        .principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX);
      if (
        remoteCaller &&
        !(await capturedTurnPath(
          repoPath,
          request.projectId,
          request.worktreeId,
          request,
        ))
      )
        throw classifyError(
          new Error('This file is not shown remotely'),
          'input.not_accepted',
        );
      const readTurnInProcess = (): Promise<FileDiffContent> =>
        getFileDiffBetweenTrees(
          repoPath,
          request.filePath,
          request.startTree,
          request.endTree,
          remoteCaller ? { disableReplaceObjects: true } : undefined,
        );
      const effectiveRepoId = isMultiRepoWorkspace(request.projectId)
        ? request.repoId
        : undefined;
      const result = remoteCaller
        ? await readTurnInProcess()
        : await readActivityTurnFileDiffInDaemon(
            {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
              ...(effectiveRepoId !== undefined
                ? { repoId: effectiveRepoId }
                : {}),
              filePath: request.filePath,
              startTree: request.startTree,
              endTree: request.endTree,
            },
            readTurnInProcess,
          );
      const screened = await secretSafeView({
        kind: 'diff',
        oldValue: result.oldValue,
        newValue: result.newValue,
        truncated: result.truncated,
        ...(result.imagePreview ? { imagePreview: result.imagePreview } : {}),
        paths: [join(repoPath, request.filePath)],
      });

      return {
        oldValue: screened.oldValue,
        newValue: screened.newValue,
        filePath: request.filePath,
        truncated: result.truncated,
        binary: result.binary,
        imagePreview: screened.imagePreview,
      };
    },
  );

  registerIpcHandler<[ActivityRevertFileRequest], void>(
    IPC_CHANNELS.activityRevertFile,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      assertWritableScope(request.projectId);
      validateFilePath(request.filePath);
      validateChangedFileStatus(request.status);
      if (request.previousPath !== undefined) {
        validateFilePath(request.previousPath);
      }
      if (request.status === 'renamed' && request.previousPath === undefined) {
        throw new Error('previousPath is required for renamed files');
      }

      const worktreePath = resolveWorktreeCwd(
        request.projectId,
        request.worktreeId,
      );
      const repoPath = await resolveContainedRepoPath(
        worktreePath,
        request.projectId,
        request.repoId,
      );
      await guardBotEntry(request.projectId, [
        join(repoPath, request.filePath),
        ...(request.previousPath === undefined
          ? []
          : [join(repoPath, request.previousPath)]),
      ]);
      const currentFile = (await getChangedFilesList(repoPath)).find(
        (file) => file.path === request.filePath,
      );
      const revertStatus = currentFile ? currentFile.status : request.status;
      const revertPreviousPath = currentFile
        ? currentFile.previousPath
        : request.previousPath;
      if (revertStatus === 'renamed' && revertPreviousPath === undefined) {
        throw new Error('previousPath is required for renamed files');
      }
      if (
        revertPreviousPath !== undefined &&
        revertPreviousPath !== request.previousPath
      ) {
        await guardBotEntry(request.projectId, [
          join(repoPath, revertPreviousPath),
        ]);
      }

      const pairedDevice = runtime
        .resolveCaller(event)
        .principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX);
      if (
        !isSafeWorkerGitRelativePath(request.filePath) ||
        (revertPreviousPath !== undefined &&
          !isSafeWorkerGitRelativePath(revertPreviousPath))
      ) {
        throw new Error('Invalid filePath');
      }
      const parsedScope = WorkerGitCheckoutScopeSchema.safeParse({
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        ...(request.repoId !== undefined &&
        request.repoId !== WORKSPACE_ROOT_REPO_ID
          ? { repoId: request.repoId }
          : {}),
      });
      if (revertStatus === 'unknown' || !parsedScope.success)
        throw pairedDevice
          ? pairedRevertRefused()
          : new CanopyOperationError({
              kind: 'invalid_argument',
              message: parsedScope.success
                ? `Cannot revert file "${request.filePath}": unknown status is not supported`
                : 'Invalid revert scope',
              retry: { kind: 'never' },
            });
      await routeWindowFileRevert(
        runtime.resolveCaller(event),
        event.sender
          ? {
              sender: event.sender,
              mayCommit: remoteBridgeCommitGuard(event.sender),
            }
          : undefined,
        {
          scope: parsedScope.data,
          filePath: request.filePath,
          status: revertStatus,
          ...(revertPreviousPath === undefined
            ? {}
            : { previousPath: revertPreviousPath }),
        },
      );
    },
  );

  registerIpcHandler<
    [ActivityStopBgProcessRequest],
    ActivityStopBgProcessOutcome
  >(IPC_CHANNELS.activityStopBgProcess, async (event, request) => {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.chatId, 'chatId');
    validateTaskId(request.taskId, 'taskId');

    if (!pairedTaskOpen(request) && !isLocalCaller(event))
      throw new PairedChatRefusedError();
    const ids = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      taskId: request.taskId,
    };
    const deadTaskOutcome = await stopBgProcessInDaemon(ids, async () => {
      const answered = await handleActivityBgTasksHostRequest({
        action: 'task.stop',
        ...ids,
      });
      if (answered.action !== 'task.stop')
        throw new Error('Unexpected background task stop answer');
      return answered.outcome;
    });

    if (deadTaskOutcome !== 'stopped') {
      emitSessionEndedBackgroundTaskNotification(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        { taskId: request.taskId },
        ...(deadTaskOutcome === 'already-finished'
          ? [
              {
                reason: 'already_finished',
                summary: 'This task had already finished',
              },
            ]
          : []),
      );
      return deadTaskOutcome;
    }

    return 'stopped';
  });

  registerIpcHandler<[ActivityLiveBgTasksRequest], ActivityLiveBgTasksResponse>(
    IPC_CHANNELS.activityListLiveBgTasks,
    (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');

      if (!pairedTaskOpen(request) && !isLocalCaller(event))
        throw new PairedChatRefusedError();
      return listLiveBgTasksInDaemon(
        { projectId: request.projectId, worktreeId: request.worktreeId },
        () => ({
          chats: agentSessionRuntime().getLiveBackgroundTaskSnapshot(
            request.projectId,
            request.worktreeId,
          ),
        }),
      );
    },
  );

  registerIpcHandler<[ActivityStartOutputPollingRequest], void>(
    IPC_CHANNELS.activityStartOutputPolling,
    async (event, request) => {
      let validated: Awaited<ReturnType<typeof resolveActivityOutputPath>>;
      try {
        assertLocalOutputCaller(event);
        validateId(request.projectId, 'projectId');
        validateId(request.worktreeId, 'worktreeId');
        validateId(request.chatId, 'chatId');
        validateTaskId(request.taskId, 'taskId');
        validated = await resolveActivityOutputPath(
          request.outputFile,
          isLocalCaller(event) ? claudeTmpdirOutputRoot() : null,
        );
      } catch (error) {
        throw classifyError(error, 'input.not_accepted');
      }
      const claudeRoot = isLocalCaller(event) ? claudeTmpdirOutputRoot() : null;
      const startInProcess = (): void => {
        startOutputPolling(request, getWindow, {
          path: validated.path,
          extraRoots: claudeRoot ? [claudeRoot] : [],
        });
      };
      if (validated.root === 'claude') {
        startInProcess();
        return;
      }
      await startActivityOutputPollingInDaemon(
        request,
        validated.path,
        startInProcess,
      );
    },
  );

  registerIpcHandler<[ActivityStopOutputPollingRequest], void>(
    IPC_CHANNELS.activityStopOutputPolling,
    async (_event, request) => {
      try {
        if (
          !request ||
          typeof request !== 'object' ||
          typeof request.taskId !== 'string'
        )
          throw new Error('Invalid output polling stop request.');
        validateId(request.projectId, 'projectId');
        validateId(request.worktreeId, 'worktreeId');
        validateId(request.chatId, 'chatId');
        validateTaskId(request.taskId, 'taskId');
      } catch (error) {
        throw classifyError(error, 'input.not_accepted');
      }
      await stopActivityOutputPollingInDaemon(request, () => {
        stopOutputPolling(
          request.projectId,
          request.worktreeId,
          request.chatId,
          request.taskId,
        );
      });
    },
  );

  registerIpcHandler<
    [ActivityReadFullOutputRequest],
    ActivityReadFullOutputResponse
  >(IPC_CHANNELS.activityReadFullOutput, async (event, request) => {
    try {
      assertLocalOutputCaller(event);
    } catch (error) {
      throw classifyError(error, 'input.not_accepted');
    }
    if (!request.outputFile || typeof request.outputFile !== 'string') {
      return { lines: [], truncated: false };
    }

    let validated: Awaited<ReturnType<typeof resolveActivityOutputPath>>;
    try {
      validated = await resolveActivityOutputPath(
        request.outputFile,
        isLocalCaller(event) ? claudeTmpdirOutputRoot() : null,
      );
    } catch (error) {
      throw classifyError(error, 'input.not_accepted');
    }

    const readInProcess = async (): Promise<ActivityReadFullOutputResponse> => {
      const claudeRoot = isLocalCaller(event) ? claudeTmpdirOutputRoot() : null;
      try {
        return await readActivityOutputTail(validated.path, {
          os: hostOperatingSystem(),
          extraRoots: claudeRoot ? [claudeRoot] : [],
        });
      } catch {
        return { lines: [], truncated: false };
      }
    };
    if (validated.root === 'claude') return readInProcess();
    return readActivityFullOutputInDaemon(
      { outputFile: validated.path },
      readInProcess,
    );
  });

  registerIpcHandler<
    [ActivityReadTaskOutputRequest],
    ActivityReadTaskOutputResponse
  >(IPC_CHANNELS.activityReadTaskOutput, async (event, request) => {
    try {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      validateId(request.chatId, 'chatId');
      validateTaskId(request.taskId, 'taskId');
      if (
        request.fromOffset !== undefined &&
        !(Number.isSafeInteger(request.fromOffset) && request.fromOffset >= 0)
      )
        throw new Error('Invalid fromOffset');
      if (
        request.generation !== undefined &&
        !(
          typeof request.generation === 'string' &&
          TASK_OUTPUT_GENERATION.test(request.generation)
        )
      )
        throw new Error('Invalid generation');
    } catch (error) {
      throw classifyError(error, 'input.not_accepted');
    }
    if (await chatClosedForPairedWindow(event.sender, request))
      return { status: 'not_found' };
    const pairedWindow = remoteBridgeIsOneWindow(event.sender);
    const claudeRoot = claudeTmpdirOutputRoot();
    const readInProcess = async (): Promise<ActivityReadTaskOutputResponse> => {
      const recorded = agentSessionRuntime().getRecordedTaskOutput(
        request.projectId,
        request.worktreeId,
        request.chatId,
        request.taskId,
      );
      const slice = recorded
        ? await readTaskOutputFile(
            recorded.outputFile,
            request.fromOffset,
            !recorded.live,
            claudeRoot ? [claudeRoot] : [],
            pairedWindow,
            request.generation,
          ).catch(() => null)
        : null;
      if (!recorded || !slice) return { status: 'not_found' };
      const { atEnd, wholeLines, ...read } = slice;
      if (!wholeLines && pairedWindow) return { status: 'not_found' };
      return {
        status: 'ok',
        ...read,
        done: !recorded.live && atEnd,
      };
    };
    let readInProcessOnly = false;
    let result = await readTaskOutputInDaemon(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        taskId: request.taskId,
        ...(request.fromOffset !== undefined
          ? { fromOffset: request.fromOffset }
          : {}),
        ...(request.generation !== undefined
          ? { generation: request.generation }
          : {}),
        ...(pairedWindow ? { requireWholeLines: true } : {}),
      },
      () => {
        readInProcessOnly = true;
        return readInProcess();
      },
    );
    if (result.status === 'not_found' && claudeRoot && !readInProcessOnly)
      result = await readInProcess();
    if (
      result.status !== 'ok' ||
      (await chatClosedForPairedWindow(event.sender, request))
    )
      return { status: 'not_found' };
    return result;
  });

  registerIpcHandler<[ActivityReadWorkflowRunRequest], WorkflowRunState | null>(
    IPC_CHANNELS.activityReadWorkflowRun,
    async (event, request) => {
      if (
        !request.transcriptDir ||
        typeof request.transcriptDir !== 'string' ||
        !request.runId ||
        typeof request.runId !== 'string'
      ) {
        return null;
      }
      validateTaskId(request.runId, 'runId');
      const readInProcess = async (): Promise<WorkflowRunState | null> => {
        const transcriptDir = assertAllowedWorkflowPath(request.transcriptDir);
        const runStatePath = deriveWorkflowRunStatePath(
          transcriptDir,
          request.runId,
        );
        const validated = assertAllowedWorkflowPath(runStatePath);
        try {
          const raw = await readWorkflowArtifactFile(validated);
          const parsed = parseWorkflowRunState(raw, request.runId);
          if (parsed) {
            return parsed;
          }
        } catch {}
        try {
          return await buildLiveWorkflowRun(transcriptDir, request.runId);
        } catch {
          return null;
        }
      };

      if (!isLocalCaller(event)) {
        return readInProcess();
      }
      return readActivityWorkflowRunInDaemon(
        {
          transcriptDir: request.transcriptDir,
          runId: request.runId,
        },
        readInProcess,
      );
    },
  );

  async function chatWorkflowRunDir(
    event: Parameters<DesktopIpcCallerResolver>[0],
    request: ActivityReadChatWorkflowRunRequest,
  ): Promise<string | null> {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.chatId, 'chatId');
    if (
      typeof request.runId !== 'string' ||
      !WORKFLOW_RUN_ID_RE.test(request.runId)
    )
      return null;
    if (await chatClosedForPairedWindow(event.sender, request)) return null;
    try {
      const transcriptDir = await chatWorkflowTranscriptDir(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
      );
      if (transcriptDir === null) return null;
      const runDir = await resolvedRunDir(transcriptDir, request.runId);
      const paired =
        !isLocalCaller(event) || isRemoteBridgeSender(event.sender);
      return runDir !== null &&
        paired &&
        !(await pairedReaderMaySeeRun(request, runDir))
        ? null
        : runDir;
    } catch {
      return null;
    }
  }

  registerIpcHandler<
    [ActivityReadChatWorkflowRunRequest],
    WorkflowRunState | null
  >(IPC_CHANNELS.activityReadChatWorkflowRun, async (event, request) => {
    const run = await readChatWorkflowRun(event, request);
    return run !== null &&
      (await chatClosedForPairedWindow(event.sender, request))
      ? null
      : run;
  });

  async function readChatWorkflowRun(
    event: Parameters<DesktopIpcCallerResolver>[0],
    request: ActivityReadChatWorkflowRunRequest,
  ): Promise<WorkflowRunState | null> {
    const runDir = await chatWorkflowRunDir(event, request);
    if (runDir === null) return null;
    const statePath = deriveWorkflowRunStatePath(runDir, request.runId);
    try {
      const parsed = parseWorkflowRunState(
        await readWithinWorkflowDir(statePath, dirname(statePath)),
        request.runId,
      );
      if (parsed) return parsed;
    } catch {}
    try {
      return await buildLiveWorkflowRun(
        runDir,
        request.runId,
        withinWorkflowRunFiles(runDir),
      );
    } catch {
      return null;
    }
  }

  registerIpcHandler<
    [ActivityReadWorkflowAgentTranscriptRequest],
    ActivityReadWorkflowAgentTranscriptResponse
  >(
    IPC_CHANNELS.activityReadWorkflowAgentTranscript,
    async (event, request) => {
      if (
        !request.transcriptDir ||
        typeof request.transcriptDir !== 'string' ||
        !request.agentId ||
        typeof request.agentId !== 'string'
      ) {
        return { lines: [] };
      }
      if (!isLocalCaller(event)) {
        const runId =
          /[\\/]subagents[\\/]workflows[\\/](wf_[A-Za-z0-9_-]{1,128})$/.exec(
            request.transcriptDir,
          )?.[1];
        try {
          const runDir =
            runId === undefined
              ? null
              : await resolvedRunDir(request.transcriptDir, runId);
          if (runDir === null) return { lines: [] };
          return await readWorkflowAgentTranscript(
            deriveWorkflowAgentTranscriptPath(runDir, request.agentId),
            runDir,
          );
        } catch {
          return { lines: [] };
        }
      }
      if (!SAFE_WORKFLOW_AGENT_ID_RE.test(request.agentId)) {
        assertAllowedWorkflowPath(request.transcriptDir);
        return { lines: [] };
      }
      return readActivityWorkflowAgentTranscriptInDaemon(
        { transcriptDir: request.transcriptDir, agentId: request.agentId },
        async () => {
          const transcriptDir = assertAllowedWorkflowPath(
            request.transcriptDir,
          );
          let agentPath: string;
          try {
            agentPath = deriveWorkflowAgentTranscriptPath(
              transcriptDir,
              request.agentId,
            );
          } catch {
            return { lines: [] };
          }
          const validated = assertAllowedWorkflowPath(agentPath);
          try {
            return await readWorkflowAgentTranscript(validated);
          } catch {
            return { lines: [] };
          }
        },
      );
    },
  );

  registerIpcHandler<
    [ActivityReadChatWorkflowAgentTranscriptRequest],
    ActivityReadWorkflowAgentTranscriptResponse
  >(
    IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
    async (event, request) => {
      if (
        typeof request.agentId !== 'string' ||
        !SAFE_WORKFLOW_AGENT_ID_RE.test(request.agentId)
      )
        return { lines: [] };
      const runDir = await chatWorkflowRunDir(event, request);
      if (runDir === null) return { lines: [] };
      let transcript: ActivityReadWorkflowAgentTranscriptResponse;
      try {
        transcript = await readWorkflowAgentTranscript(
          deriveWorkflowAgentTranscriptPath(runDir, request.agentId),
          runDir,
        );
      } catch {
        return { lines: [] };
      }
      return (await chatClosedForPairedWindow(event.sender, request))
        ? { lines: [] }
        : transcript;
    },
  );
}
