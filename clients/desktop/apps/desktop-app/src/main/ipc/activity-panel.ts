import { randomUUID } from 'node:crypto';
import { runWithGitRequestContext } from '@canopy/desktop-shared/node/git-request-context';
import { withGitObservation } from '../lib/git-observation';
import { CanopyOperationError } from '@canopy/core-runtime';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { withWorktreeGitRead } from '../lib/worktree-read-availability';
import {
  revertFileThroughWorker,
  type WorkerGitLocalMutationDispatcher,
} from '../canopy-runtime/worker-git-local-mutations-dispatch';
import { logMainProcessError } from '../lib/main-process-logging';
import { realpathSync } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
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
  getLiveBackgroundTasksForChat,
  getLiveBackgroundTaskSnapshot,
  getRecordedTaskOutput,
  isSessionUnavailableForTaskStopError,
  subscribeLiveBackgroundTasks,
  stopTaskForSession,
} from '../agents/session-manager';
import { parseDelegationSessionKey } from '../agents/delegation/activity';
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
import { secretSafeView } from '../agent-secrets/view-redaction';
import { chatClosedForPairedWindow } from '../remote-control/host/paired-window-chat';
import { remoteBridgeIsOneWindow } from '../remote-control/host/bridge-window';
import { getSharedContainerReader } from '../shared-containers/read/reader';
import { resolveSharedContainerViewerReadRoots } from '../shared-containers/read/viewer-root';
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

/** The chat transcript pages a chat's workflow read searches (CAN-8572). */
type DesktopCanopyTranscriptPages = Pick<
  DesktopCanopyDispatcher,
  'queryChatTranscriptPageForLegacyIpc' | 'query'
>;
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import { guardBotEntry } from '../bots/bot-entry-guard';

const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_FULL_OUTPUT_BYTES = 1024 * 1024;
const MAX_FULL_OUTPUT_LINES = 5000;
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
    const event: ActivityLiveBgTasksChangedEvent = {
      ...chat,
      sessionActive: tasks !== undefined,
      liveTasks: tasks ?? [],
    };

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

/**
 * The real path, or null for a missing file or a link that leads nowhere.
 * Resolved as the system opens it: the JavaScript resolver collapses `..` in
 * a link's target as text, past a link before it (CAN-9017).
 */
function tryRealpath(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

function safeRealpath(p: string): string {
  return tryRealpath(p) ?? p;
}

/**
 * The folder the Claude CLI writes background output into when a person sets
 * CLAUDE_CODE_TMPDIR, as on a machine whose /tmp is RAM-backed (CAN-9017):
 * only its own `claude-<uid>` subfolder of the real folder. An unset or
 * relative value adds none. The subfolder itself isn't resolved, so a link
 * there that leads elsewhere matches nothing. Only this computer's own
 * windows read from it, and only a file that exists there.
 */
function claudeTmpdirOutputRoot(): string | null {
  const configured = process.env.CLAUDE_CODE_TMPDIR;
  const uid = process.getuid?.();
  if (!configured || !isAbsolute(configured) || uid === undefined) return null;
  return join(safeRealpath(configured), `claude-${uid}`);
}

function isInsideRoot(root: string, real: string): boolean {
  const rel = relative(root, real);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function assertAllowedOutputPath(filePath: string, local: boolean): string {
  const resolved = resolve(filePath);
  const realResolved = safeRealpath(resolved);

  const claudeRoot = local ? claudeTmpdirOutputRoot() : null;
  const real = claudeRoot ? tryRealpath(resolved) : null;
  // The poller opens the path as written, where `..` follows a link's target
  // rather than the checked path, so the Claude root takes none.
  const plain = !filePath.split(/[\\/]/).includes('..');
  if (claudeRoot && plain && real && isInsideRoot(claudeRoot, real))
    return resolved;

  // On macOS /tmp is a symlink to /private/tmp, but os.tmpdir() returns
  // /var/folders/.../T/ — a completely different directory.  Allow both.
  const allowedRoots = [
    safeRealpath(resolve(tmpdir())),
    safeRealpath('/tmp'),
    safeRealpath('/private/tmp'),
  ];

  const isAllowed = allowedRoots.some((root) =>
    isInsideRoot(root, realResolved),
  );

  if (!isAllowed) {
    throw new Error('outputFile must be under a temp directory');
  }

  return resolved;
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

/** Build live workflow progress from the journal and per-agent files. */
/** How a live run's files are read: by this computer's own check, or inside the run. */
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

/** A run's files read only inside its own transcript dir (CAN-8572). */
function withinWorkflowRunFiles(transcriptDir: string): WorkflowRunFiles {
  return {
    read: (path, maxBytes) =>
      readWithinWorkflowDir(path, transcriptDir, maxBytes),
    modified: (path) => modifiedWithinWorkflowDir(path, transcriptDir),
  };
}

/**
 * `transcriptDir` resolved, when it is still `runId`'s own run dir once links
 * resolve and within this computer's path policy; otherwise null.
 */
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

/** The most transcript pages searched for a chat's launch receipt. */
const MAX_RECEIPT_PAGES = 20;
/** The most block pages read for one row whose blocks are paged. */
const MAX_RECEIPT_BLOCK_PAGES = 8;

/**
 * A row whose blocks live in block pages (`blocksRef`), with its blocks read
 * as the caller. A failed read, or a row past the cap, throws: the search
 * then skips the row, so no receipt comes from part of a row.
 */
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

/**
 * The transcript dir a chat's own launch receipt names for a run (CAN-8572),
 * read as the caller (so only a chat it may read), newest page first.
 */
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
  // One page at a time, keeping only the calls and this run's receipts.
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
        continue; // A row that can't be read whole adds nothing.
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
    } catch {
      // The journal may be replaced between its read and stat.
    }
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
    } catch {
      // Meta is best-effort; the id remains a final label fallback.
    }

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
    } catch {
      // transcript may not exist yet; fall back to an id-based label.
    }
    try {
      const transcriptPath = deriveWorkflowAgentTranscriptPath(
        transcriptDir,
        agentId,
      );
      modifiedAt = await files.modified(transcriptPath);
    } catch {
      // Transcript mtime is best-effort, as the file may not exist yet.
    }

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

async function readOutputTail(filePath: string): Promise<{
  lines: string[];
  truncated: boolean;
}> {
  const fileStat = await stat(filePath);
  const start = Math.max(0, fileStat.size - MAX_FULL_OUTPUT_BYTES);
  const length = fileStat.size - start;
  if (length <= 0) {
    return { lines: [], truncated: false };
  }

  const file = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const result = await file.read(buffer, 0, length, start);
    const content = buffer
      .subarray(0, result.bytesRead)
      .toString('utf8')
      .replace(/\r\n/g, '\n');
    const lines = content.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const cappedLines =
      lines.length > MAX_FULL_OUTPUT_LINES
        ? lines.slice(-MAX_FULL_OUTPUT_LINES)
        : lines;
    return {
      lines: cappedLines,
      truncated:
        start > 0 ||
        cappedLines.length < lines.length ||
        result.bytesRead < length,
    };
  } finally {
    await file.close();
  }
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

/**
 * {@link resolveRepoPath} for a read or write in a multi-repo task's
 * checkout: `repos/<id>` must also resolve inside the worktree before Git
 * runs there, since a symlinked repository folder would point it at another
 * checkout on this computer (CAN-8656).
 */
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
  // Git runs in the path that was checked, not an alias of it.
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

/**
 * Changed Files and its diffs show local state and must not wait on the
 * network. A remote whose credential helper never answers would otherwise keep
 * them empty for as long as git allows. A normal fetch still lands within the
 * head start, so committed files reflect the fresh remote; a slow one keeps
 * running in the background (fetches are deduplicated) and a later refresh
 * picks it up.
 */
async function waitForFetchHeadStart(fetch: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    fetch,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, AUTOMATIC_ACTIVITY_FETCH_HEAD_START_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** A cancelled request stays cancelled; any other read failure lists nothing. */
function listNothingUnlessCancelled(error: unknown): ChangedFileInfo[] {
  if (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'cancelled'
  )
    throw error;
  return [];
}

/**
 * The repositories of a multi-repo task whose folder resolves inside its
 * worktree: a symlinked `repos/` would list and fetch another checkout on
 * this computer (CAN-8685). Each keeps its own path, which the worker route
 * rebuilds and compares, so a worktree reached through a compatibility link
 * keeps that route. A folder swapped for a link after the check isn't
 * caught, as for the other readers.
 */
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
        // `ls-remote` can wait on a credential helper as long as the fetch, so
        // the remote default branch is revalidated in the background instead.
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
          ).catch(listNothingUnlessCancelled),
          listCommittedChangedFiles(
            dispatcher,
            caller,
            target,
            effectiveBaseBranch.branch ?? undefined,
            routing,
          ).catch(listNothingUnlessCancelled),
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

async function getViewerChangedFiles(
  containerId: string,
): Promise<ActivityChangedFilesResponse> {
  const roots = await resolveSharedContainerViewerReadRoots(containerId);
  const revisionId = roots[0]?.revisionId;
  if (!revisionId) return { uncommitted: [], committed: [] };
  const reader = getSharedContainerReader();
  const repositories = await reader.listRepositories({
    containerId,
    revisionId,
  });
  const uncommitted: ChangedFileInfo[] = [];
  const committed: ChangedFileInfo[] = [];
  for (const repository of repositories) {
    let cursor: string | undefined;
    do {
      const page = await reader.listRepositoryTree({
        containerId,
        revisionId,
        repoId: repository.repoId,
        ...(cursor ? { cursor } : {}),
        limit: 100,
      });
      for (const item of page.items) {
        if (item.kind !== 'file' || !item.status || !item.source) continue;
        const target = item.source === 'committed' ? committed : uncommitted;
        target.push({
          path: item.path,
          status: item.status,
          insertions: item.insertions ?? 0,
          deletions: item.deletions ?? 0,
          repoId: repository.repoId,
          repoName: repository.repoName,
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return {
    uncommitted: sortByPath(uncommitted),
    committed: sortByPath(committed),
  };
}

export function registerActivityPanelHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: {
    dispatcher: WorkerGitDispatcher &
      WorkerGitLocalMutationDispatcher &
      DesktopCanopyTranscriptPages;
    resolveCaller: DesktopIpcCallerResolver;
    /** Changed files through the daemon where it is selected (CAN-4729). */
    daemonGitRoute?: () => DaemonGitRoute;
  },
): void {
  // A paired computer's window reaches these handlers too (CAN-9017).
  const isLocalCaller = (
    event: Parameters<DesktopIpcCallerResolver>[0],
  ): boolean =>
    !runtime
      .resolveCaller(event)
      .principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX);
  // A path names any file under the temp folders, so another computer's
  // window reads no background output by path (CAN-9010). Its reads come back
  // by task id from the host's own record (CAN-8752).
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
        // This batches provider bursts only; renderer ordering against chat events is not guaranteed or required.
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
    if (request.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
      return getViewerChangedFiles(request.worktreeId);
    const route = runtime.daemonGitRoute?.();
    // The owner is taken before discovery's awaits, so a navigation during
    // them cancels this request instead of passing it to the next document.
    const routing = route && {
      route,
      sender: event.sender,
      owner: route.ownerFor(event.sender),
    };
    // Tags every Git launch of this read, including the background
    // revalidation it starts, for diagnostic attribution (CAN-4397).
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
              // `ls-remote` can wait on a credential helper as long as the fetch, so the
              // remote default branch is revalidated in the background instead.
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
                ).catch(listNothingUnlessCancelled),
              ]);

              return { uncommitted, committed };
            }),
        ),
    );
  });

  registerIpcHandler<[ActivityFileDiffRequest], ActivityFileDiffResponse>(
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

      if (request.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
        if (!request.repoId) throw new Error('repoId is required');
        const roots = await resolveSharedContainerViewerReadRoots(
          request.worktreeId,
        );
        const revisionId = roots[0]?.revisionId;
        if (!revisionId)
          throw new Error('Shared-container revision is unavailable');
        const reader = getSharedContainerReader();
        const read = (
          source: 'uncommitted' | 'committed',
        ): Promise<FileDiffContent> =>
          reader.readOverlayDiff({
            containerId: request.worktreeId,
            revisionId,
            repoId: request.repoId as string,
            path: request.filePath,
            source,
          });
        const raw =
          request.source === 'combined'
            ? await Promise.allSettled([
                read('committed'),
                read('uncommitted'),
              ]).then(([committed, uncommitted]) => {
                if (
                  committed.status === 'rejected' &&
                  uncommitted.status === 'rejected'
                ) {
                  throw uncommitted.reason;
                }
                const first =
                  committed.status === 'fulfilled'
                    ? committed.value
                    : undefined;
                const second =
                  uncommitted.status === 'fulfilled'
                    ? uncommitted.value
                    : undefined;
                return {
                  oldValue: first?.oldValue ?? second?.oldValue ?? '',
                  newValue: second?.newValue ?? first?.newValue ?? '',
                  truncated:
                    first?.truncated === true || second?.truncated === true,
                  binary: first?.binary === true || second?.binary === true,
                  imagePreview: second?.imagePreview ?? first?.imagePreview,
                };
              })
            : await read(request.source);
        // A diff of a file holding agent secret values is withheld whole.
        await secretSafeView({
          kind: 'diff',
          oldValue: raw.oldValue,
          newValue: raw.newValue,
          truncated: raw.truncated === true,
          ...(raw.imagePreview ? { imagePreview: raw.imagePreview } : {}),
        });
        const result = raw;
        return {
          oldValue: result.oldValue,
          newValue: result.newValue,
          filePath: request.filePath,
          source: request.source,
          truncated: result.truncated,
          binary: result.binary,
          imagePreview: result.imagePreview,
        };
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

      // A remote caller reads only a row Changed Files lists: never Git
      // metadata such as `.git/config`, opening only the entry checked
      // (CAN-8720), nor an unchanged tracked file's history (CAN-7777).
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
            // A committed diff is held to the committed changes alone.
            { workingTree: request.source !== 'committed' },
          )
        : undefined;
      const listed = listing?.paths.has(request.filePath) ?? false;
      // A committed diff reads only Git's history, so it opens no
      // working-tree entry at all (no pin).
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
      // A listed entry the pin found that is untracked and ignored, such as a
      // staged deletion recreated as a local .env, is refused too. An absent
      // one reads nothing under the 'absent' pin, so a deletion shows only
      // Git's side (CAN-8685).
      if (
        found &&
        found !== 'absent' &&
        (await workingTreeIgnoreState(repoPath, request.filePath).catch(
          (): 'withheld' => 'withheld',
        )) === 'withheld'
      )
        throw ignoredFileRefusal();
      // A listed deletion's file is gone to Git, so an entry found under it
      // opens only by its exact name: on a case-insensitive checkout another,
      // unlisted file could answer (CAN-8867). Otherwise only Git's side shows.
      // This runs after the ignore check, which an absent pin skips (#11821
      // review 1).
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

      let raw: {
        oldValue: string;
        newValue: string;
        truncated: boolean;
        binary: boolean;
        imagePreview?: ActivityFileDiffResponse['imagePreview'];
      };
      switch (request.source) {
        case 'uncommitted':
          raw = await pinned(() =>
            getFileDiffUncommitted(repoPath, request.filePath),
          );
          break;
        case 'committed':
          raw = await getFileDiffCommitted(
            repoPath,
            request.filePath,
            effectiveBaseBranch.branch ?? undefined,
          );
          break;
        case 'combined':
          raw = await pinned(() =>
            getFileDiffCombined(
              repoPath,
              request.filePath,
              effectiveBaseBranch.branch ?? undefined,
            ),
          );
          break;
      }
      // A diff of a file holding agent secret values is withheld whole:
      // either full side, or the secrets file itself.
      await secretSafeView({
        kind: 'diff',
        oldValue: raw.oldValue,
        newValue: raw.newValue,
        truncated: raw.truncated,
        ...(raw.imagePreview ? { imagePreview: raw.imagePreview } : {}),
        paths: [join(repoPath, request.filePath)],
      });
      const result = raw;

      return {
        oldValue: result.oldValue,
        newValue: result.newValue,
        filePath: request.filePath,
        source: request.source,
        truncated: result.truncated,
        binary: result.binary,
        imagePreview: result.imagePreview,
      };
    },
  );

  registerIpcHandler<[TurnFileDiffRequest], TurnFileDiffResponse>(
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
      // A remote caller reads only between two snapshots this host captured
      // for the task, and only a file its own diff of them names (CAN-8806).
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
      // ...read as the recorded objects, never a replacement (review 4).
      const result = await getFileDiffBetweenTrees(
        repoPath,
        request.filePath,
        request.startTree,
        request.endTree,
        remoteCaller ? { disableReplaceObjects: true } : undefined,
      );
      // A diff of a file holding agent secret values is withheld whole.
      await secretSafeView({
        kind: 'diff',
        oldValue: result.oldValue,
        newValue: result.newValue,
        truncated: result.truncated,
        ...(result.imagePreview ? { imagePreview: result.imagePreview } : {}),
        paths: [join(repoPath, request.filePath)],
      });

      return {
        oldValue: result.oldValue,
        newValue: result.newValue,
        filePath: request.filePath,
        truncated: result.truncated,
        binary: result.binary,
        imagePreview: result.imagePreview,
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
      // Prefer the current git state; fall back to modal snapshot data only
      // when the file is no longer present in the latest changed-files list.
      const revertStatus = currentFile ? currentFile.status : request.status;
      const revertPreviousPath = currentFile
        ? currentFile.previousPath
        : request.previousPath;
      if (revertStatus === 'renamed' && revertPreviousPath === undefined) {
        throw new Error('previousPath is required for renamed files');
      }
      // The current Git state can replace the path from the request.
      if (
        revertPreviousPath !== undefined &&
        revertPreviousPath !== request.previousPath
      ) {
        await guardBotEntry(request.projectId, [
          join(repoPath, revertPreviousPath),
        ]);
      }

      await revertFileThroughWorker(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        repoPath,
        {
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
  >(IPC_CHANNELS.activityStopBgProcess, async (_event, request) => {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.chatId, 'chatId');
    validateTaskId(request.taskId, 'taskId');

    // A task that is already dead is a success, not a failure. It will not
    // produce a provider terminal notification, so Canopy emits a synthetic
    // one. A running task is reconciled only by the provider notification.
    // Genuine provider failures still reject.
    let deadTaskOutcome: 'none' | 'session-ended' | 'already-finished';
    try {
      deadTaskOutcome =
        (await stopTaskForSession(
          request.projectId,
          request.worktreeId,
          request.chatId,
          request.taskId,
        )) === 'already-finished'
          ? 'already-finished'
          : 'none';
    } catch (error: unknown) {
      if (!isSessionUnavailableForTaskStopError(error)) {
        throw error;
      }
      deadTaskOutcome = 'session-ended';
    }

    if (deadTaskOutcome !== 'none') {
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
    (_event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');

      return {
        chats: getLiveBackgroundTaskSnapshot(
          request.projectId,
          request.worktreeId,
        ),
      };
    },
  );

  registerIpcHandler<[ActivityStartOutputPollingRequest], void>(
    IPC_CHANNELS.activityStartOutputPolling,
    (event, request) => {
      // Refused inputs (including a subagent transcript symlinked out of the
      // temp directory) are expected rejections, not unexpected errors.
      try {
        assertLocalOutputCaller(event);
        validateId(request.projectId, 'projectId');
        validateId(request.worktreeId, 'worktreeId');
        validateId(request.chatId, 'chatId');
        validateTaskId(request.taskId, 'taskId');
        assertAllowedOutputPath(request.outputFile, isLocalCaller(event));
      } catch (error) {
        throw classifyError(error, 'input.not_accepted');
      }
      startOutputPolling(request, getWindow);
    },
  );

  registerIpcHandler<[ActivityStopOutputPollingRequest], void>(
    IPC_CHANNELS.activityStopOutputPolling,
    (_event, request) => {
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
      stopOutputPolling(
        request.projectId,
        request.worktreeId,
        request.chatId,
        request.taskId,
      );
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

    let validatedPath: string;
    try {
      validatedPath = assertAllowedOutputPath(
        request.outputFile,
        isLocalCaller(event),
      );
    } catch (error) {
      throw classifyError(error, 'input.not_accepted');
    }

    try {
      return await readOutputTail(validatedPath);
    } catch {
      return { lines: [], truncated: false };
    }
  });

  // A task's output by its ids alone, from its provider's record (CAN-8752).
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
    // A paired window reads only a live chat's output, as its workflow runs
    // (CAN-9286): checked here and again once the read is done.
    if (await chatClosedForPairedWindow(event.sender, request))
      return { status: 'not_found' };
    const recorded = getRecordedTaskOutput(
      request.projectId,
      request.worktreeId,
      request.chatId,
      request.taskId,
    );
    const claudeRoot = claudeTmpdirOutputRoot();
    const slice = recorded
      ? await readTaskOutputFile(
          recorded.outputFile,
          request.fromOffset,
          !recorded.live,
          claudeRoot ? [claudeRoot] : [],
          remoteBridgeIsOneWindow(event.sender),
          request.generation,
        ).catch(() => null)
      : null;
    if (
      !recorded ||
      !slice ||
      (await chatClosedForPairedWindow(event.sender, request))
    )
      return { status: 'not_found' };
    const { atEnd, wholeLines, ...read } = slice;
    // A paired window's output is screened page by page, so a page cut
    // inside a line could hold part of a value unredacted (CAN-8752).
    if (!wholeLines && remoteBridgeIsOneWindow(event.sender))
      return { status: 'not_found' };
    return {
      status: 'ok',
      ...read,
      done: !recorded.live && atEnd,
    };
  });

  registerIpcHandler<[ActivityReadWorkflowRunRequest], WorkflowRunState | null>(
    IPC_CHANNELS.activityReadWorkflowRun,
    async (_event, request) => {
      if (
        !request.transcriptDir ||
        typeof request.transcriptDir !== 'string' ||
        !request.runId ||
        typeof request.runId !== 'string'
      ) {
        return null;
      }
      validateTaskId(request.runId, 'runId');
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
      } catch {
        // The completed run-state snapshot is not written until the workflow
        // finishes; fall back to live journal-derived progress below.
      }
      try {
        return await buildLiveWorkflowRun(transcriptDir, request.runId);
      } catch {
        return null;
      }
    },
  );

  /**
   * A chat's run dir by ids (CAN-8572): the dir that chat's own launch
   * receipt names, read as the caller, then resolved. It must still be the
   * run's own once links resolve, and within this computer's path policy,
   * before any read. Null when there is no such run.
   */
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
    // A paired window reads only a live chat's runs (CAN-9286, as its tool
    // output, CAN-9186): checked here and again once the read is done.
    if (await chatClosedForPairedWindow(event.sender, request)) return null;
    try {
      const transcriptDir = await chatWorkflowTranscriptDir(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
      );
      if (transcriptDir === null) return null;
      return await resolvedRunDir(transcriptDir, request.runId);
    } catch {
      return null;
    }
  }

  // A chat's workflow run by ids only (CAN-8572): its dir comes from that
  // chat's own launch receipt, read as the caller, and its files are read
  // only inside the run. Another computer's paired window reads runs this
  // way, never by path.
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
    // Every read below is held inside the run's dir, or inside its
    // session's resolved run states.
    const statePath = deriveWorkflowRunStatePath(runDir, request.runId);
    try {
      const parsed = parseWorkflowRunState(
        await readWithinWorkflowDir(statePath, dirname(statePath)),
        request.runId,
      );
      if (parsed) return parsed;
    } catch {
      // No finished snapshot yet: the live journal below.
    }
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
      // Another computer (web Remote Control's tunnel) reads only inside a
      // run's own transcript dir (CAN-9219): the dir as written names a
      // run, it is still that run's once resolved, and the file is opened
      // only inside it. This computer's own reads keep its path policy.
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
      const transcriptDir = assertAllowedWorkflowPath(request.transcriptDir);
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

  // A chat's workflow agent's transcript by ids only (CAN-9219): the run's
  // dir comes from that chat's own launch receipt, as the run read's does,
  // and the agent's file is opened only inside it. Another computer's
  // paired window reads agents this way, never by path.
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
