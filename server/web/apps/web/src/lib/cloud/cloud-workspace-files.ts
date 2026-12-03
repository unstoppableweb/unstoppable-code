import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import {
  CoreApiError,
  getCoreFacade,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type {
  CoreWorkspaceFileRef,
  CoreWorkspaceFilesRepairResult,
} from '@/lib/agentic-core/types';
import {
  getOwnedWorkspace,
  ensureWorkspaceSandbox,
  type OwnedChat,
  type OwnedWorkspace,
} from './cloud-service';
import { assertCloudWorkspaceExecutable } from './cloud-execution-guard';
import { acquireUpload, normalizedFilename } from './cloud-chat-attachments';
import {
  readRequestBodyWithLimit,
  contentLengthExceeds,
} from '@/lib/uploads/request-body-limit';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { isUuid } from '@/lib/uuid';

const logger = loggerFor('cloud-workspace-files');
export interface CloudWorkspaceFileRow extends CoreWorkspaceFileRef {
  readonly originChatId: string | null;
}
export class CloudWorkspaceFileError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CloudWorkspaceFileError';
  }
}
type Reconcile = 'done' | 'partial' | 'failed' | 'not-needed';
function mergeRepair(
  a: Reconcile,
  b: CoreWorkspaceFilesRepairResult,
): Reconcile {
  if (a === 'failed' || b.status === 'failed') return 'failed';
  if (a === 'partial' || b.status === 'partial' || b.skippedSessions.length > 0)
    return 'partial';
  return 'done';
}
async function origins(
  workspace: OwnedWorkspace,
  items: readonly CoreWorkspaceFileRef[],
): Promise<CloudWorkspaceFileRow[]> {
  const ids = items.flatMap((item) =>
    item.originAgentSessionId === null ? [] : [item.originAgentSessionId],
  );
  const chats =
    ids.length === 0
      ? []
      : await prisma.cloudChat.findMany({
          where: {
            workspaceId: workspace.id,
            archivedAt: null,
            coreAgentSessionId: { in: ids },
          },
          select: { externalId: true, coreAgentSessionId: true },
        });
  const bySession = new Map(
    chats.map((chat) => [chat.coreAgentSessionId, chat.externalId]),
  );
  return items.map((item) => ({
    ...item,
    originChatId:
      item.originAgentSessionId === null
        ? null
        : (bySession.get(item.originAgentSessionId) ?? null),
  }));
}
export async function listCloudWorkspaceFiles(args: {
  userId: number;
  workspaceId: string;
  core?: CoreFacade;
  /** False lists without advancing adoption: a paged listing's later pages. */
  adopt?: boolean;
}): Promise<{ items: readonly CloudWorkspaceFileRow[]; reconcile: Reconcile }> {
  const workspace = await getOwnedWorkspace(args.userId, args.workspaceId);
  if (workspace.coreSandboxId === null)
    return { items: [], reconcile: 'not-needed' };
  const core = args.core ?? getCoreFacade();
  let reconcile: Reconcile = 'not-needed';
  if (workspace.workspaceFilesReconciledAt == null && args.adopt === false)
    reconcile = 'partial';
  else if (workspace.workspaceFilesReconciledAt == null) {
    try {
      reconcile = await reconcileHistoricalFiles(
        { ...workspace, coreSandboxId: workspace.coreSandboxId },
        core,
      );
    } catch (error) {
      reconcile = 'failed';
      logger.warn('cloud_workspace_files_reconcile_failed', {
        workspaceId: args.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const rows = new Map<string, CoreWorkspaceFileRef>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await core.listWorkspaceFiles(
      workspace.coreContextAccountId,
      workspace.coreSandboxId,
      { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
    );
    reconcile = mergeRepair(reconcile, page.repair);
    for (const row of page.items) rows.set(row.id, row);
    cursor = page.nextCursor ?? undefined;
    if (
      cursor !== undefined &&
      (cursors.has(cursor) || rows.size >= 2000 || cursors.size >= 20)
    )
      throw new CloudWorkspaceFileError(
        502,
        'workspace file inventory is too large or incomplete',
      );
    if (cursor !== undefined) cursors.add(cursor);
  } while (cursor !== undefined);
  return { items: await origins(workspace, [...rows.values()]), reconcile };
}
// The active batch is a snapshot: inserts/deletes cannot shift its Core cursor.
const reconcileStateSchema = z.object({
  afterChatId: z.number().int().nonnegative(),
  agentSessionIds: z.array(z.string()).max(500).nullable(),
  cursor: z.string().nullable(),
});
async function reconcileHistoricalFiles(
  workspace: OwnedWorkspace & { coreSandboxId: string },
  core: CoreFacade,
): Promise<Reconcile> {
  const deadline = Date.now() + 15_000;
  const saved = await prisma.cloudWorkspace.findUniqueOrThrow({
    where: { id: workspace.id },
    select: {
      workspaceFilesReconcileState: true,
      workspaceFilesReconcileVersion: true,
      workspaceFilesReconciledAt: true,
    },
  });
  if (saved.workspaceFilesReconciledAt !== null) return 'done';
  let version = saved.workspaceFilesReconcileVersion;
  let state = reconcileStateSchema.parse(
    saved.workspaceFilesReconcileState ?? {
      afterChatId: 0,
      agentSessionIds: null,
      cursor: null,
    },
  );
  // Each successful compare-and-swap owns exactly the next checkpoint. A stale
  // request may replay idempotent Core work, but cannot rewind or stamp it.
  async function checkpoint(complete = false): Promise<boolean> {
    const result = await prisma.cloudWorkspace.updateMany({
      where: {
        id: workspace.id,
        coreSandboxId: workspace.coreSandboxId,
        workspaceFilesReconciledAt: null,
        workspaceFilesReconcileVersion: version,
      },
      data: {
        workspaceFilesReconcileState: state,
        workspaceFilesReconcileVersion: { increment: 1 },
        ...(complete ? { workspaceFilesReconciledAt: new Date() } : {}),
      },
    });
    if (result.count !== 1) return false;
    version++;
    return true;
  }
  const seen = new Set<string>();
  for (let pages = 0; ; pages++) {
    if (Date.now() >= deadline) return 'partial';
    let agentSessionIds = state.agentSessionIds;
    if (agentSessionIds === null) {
      const chats = await prisma.cloudChat.findMany({
        where: { workspaceId: workspace.id, id: { gt: state.afterChatId } },
        orderBy: { id: 'asc' },
        take: 500,
        select: { id: true, coreAgentSessionId: true },
      });
      if (chats.length === 0 && state.afterChatId > 0)
        return (await checkpoint(true)) ? 'done' : 'partial';
      agentSessionIds = [
        ...new Set(
          chats
            .map((chat) => chat.coreAgentSessionId)
            .filter((id) => id.length > 0),
        ),
      ];
      state = {
        afterChatId: chats.at(-1)?.id ?? 0,
        agentSessionIds,
        cursor: null,
      };
      if (!(await checkpoint())) return 'partial';
      seen.clear();
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0 || pages >= 20) return 'partial';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), remainingMs);
    let result: CoreWorkspaceFilesRepairResult;
    try {
      result = await core.reconcileWorkspaceFiles(
        workspace.coreContextAccountId,
        workspace.coreSandboxId,
        {
          agentSessionIds,
          ...(state.cursor === null ? {} : { cursor: state.cursor }),
        },
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted) return 'partial';
      throw error;
    } finally {
      clearTimeout(timeout);
    }
    if (result.status === 'failed' || result.skippedSessions.length > 0)
      return mergeRepair('done', result);
    const cursor = result.nextCursor;
    if (cursor !== null) {
      if (cursor === state.cursor || seen.has(cursor)) return 'partial';
      seen.add(cursor);
      state = { ...state, cursor };
      if (!(await checkpoint())) return 'partial';
    } else {
      if (result.status !== 'done') return 'partial';
      state = { ...state, agentSessionIds: null, cursor: null };
      const complete = state.afterChatId === 0;
      if (!(await checkpoint(complete))) return 'partial';
      if (complete) return 'done';
    }
  }
}
export async function downloadCloudWorkspaceFile(args: {
  userId: number;
  workspaceId: string;
  fileId: string;
  version?: string;
  signal?: AbortSignal;
  core?: CoreFacade;
}): Promise<Response> {
  const workspace = await getOwnedWorkspace(args.userId, args.workspaceId);
  validateIds(args.fileId, args.version);
  if (workspace.coreSandboxId === null)
    throw new CloudWorkspaceFileError(404, 'file not found');
  try {
    return await (args.core ?? getCoreFacade()).downloadWorkspaceFile(
      workspace.coreContextAccountId,
      workspace.coreSandboxId,
      args.fileId,
      { version: args.version, signal: args.signal },
    );
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      (error.status === 404 || error.status === 410)
    )
      throw new CloudWorkspaceFileError(
        error.status,
        error.status === 410 ? 'file removed' : 'file not found',
      );
    throw error;
  }
}
export async function uploadCloudWorkspaceFile(args: {
  userId: number;
  workspaceId: string;
  request: Request;
  operationId: string;
  expectedVersionId?: string;
  replaceFileId?: string;
  core?: CoreFacade;
}): Promise<CloudWorkspaceFileRow> {
  const query = new URL(args.request.url).searchParams;
  return uploadCloudWorkspaceFileBytes({
    ...args,
    mediaType: query.get('mediaType'),
    filename: query.get('filename'),
    contentLength: args.request.headers.get('content-length'),
    bytes: () =>
      readRequestBodyWithLimit(args.request, CLOUD_ATTACHMENT_MAX_BYTES),
    signal: args.request.signal,
  });
}
/**
 * One file's bytes into an owned workspace, or a new version of one of its
 * files: the REST routes and `worker.artifact.upload.commit` (CAN-6108)
 * share it.
 */
export async function uploadCloudWorkspaceFileBytes(args: {
  userId: number;
  workspaceId: string;
  mediaType: string | null;
  filename: string | null;
  /** The declared length, refused over the limit before a slot is held. */
  contentLength: string | null;
  /** The bytes, read once the slot is held. */
  bytes: () => Promise<ArrayBuffer | Uint8Array>;
  signal?: AbortSignal;
  operationId: string;
  expectedVersionId?: string;
  replaceFileId?: string;
  core?: CoreFacade;
}): Promise<CloudWorkspaceFileRow> {
  let workspace = await getOwnedWorkspace(args.userId, args.workspaceId);
  // REG-3021: before the body is read, an upload slot is held or a sandbox is
  // minted. A repository project has no sandbox to write to yet.
  assertCloudWorkspaceExecutable(workspace);
  validateIds(args.operationId, args.expectedVersionId, args.replaceFileId);
  if (args.replaceFileId !== undefined && args.expectedVersionId === undefined)
    throw new CloudWorkspaceFileError(400, 'expectedVersionId is required');
  const mediaType = args.mediaType;
  if (!isCloudAttachmentMediaType(mediaType))
    throw new CloudWorkspaceFileError(415, 'file media type is not supported');
  if (contentLengthExceeds(args.contentLength, CLOUD_ATTACHMENT_MAX_BYTES))
    throw new CloudWorkspaceFileError(413, 'file is too large');
  const filename = normalizedFilename(args.filename, mediaType, Date.now());
  const release = acquireUpload(args.userId);
  if (release === null)
    throw new CloudWorkspaceFileError(429, 'too many uploads are in progress');
  try {
    const bytes = new Uint8Array(await args.bytes());
    const contentSha256 = createHash('sha256').update(bytes).digest('hex');
    if (workspace.coreSandboxId === null) {
      await ensureWorkspaceSandbox(workspace, args.userId, {
        launchMode: 'DEFERRED',
        signal: args.signal,
      });
      workspace = await getOwnedWorkspace(args.userId, args.workspaceId);
    }
    if (workspace.coreSandboxId === null)
      throw new CloudWorkspaceFileError(503, 'workspace files are unavailable');
    const row = await (args.core ?? getCoreFacade()).uploadWorkspaceFile(
      workspace.coreContextAccountId,
      workspace.coreSandboxId,
      bytes,
      {
        filename,
        mediaType,
        contentSha256,
        operationId: args.operationId,
        expectedVersionId: args.expectedVersionId,
        replaceFileId: args.replaceFileId,
        signal: args.signal,
      },
    );
    if (
      row.version.size !== bytes.byteLength ||
      row.version.contentSha256 !== contentSha256 ||
      row.version.mediaType !== mediaType
    )
      throw new CloudWorkspaceFileError(
        502,
        'agentic-core returned mismatched file metadata',
      );
    return { ...row, originChatId: null };
  } finally {
    release();
  }
}
export async function removeCloudWorkspaceFile(args: {
  userId: number;
  workspaceId: string;
  fileId: string;
  core?: CoreFacade;
}): Promise<void> {
  const workspace = await getOwnedWorkspace(args.userId, args.workspaceId);
  assertCloudWorkspaceExecutable(workspace);
  validateIds(args.fileId);
  if (workspace.coreSandboxId === null)
    throw new CloudWorkspaceFileError(404, 'file not found');
  await (args.core ?? getCoreFacade()).removeWorkspaceFile(
    workspace.coreContextAccountId,
    workspace.coreSandboxId,
    args.fileId,
  );
}
export async function adoptCloudChatAttachments(args: {
  chat: OwnedChat;
  attachmentIds: readonly string[];
  core?: CoreFacade;
}): Promise<void> {
  // Project-level workspace files stay project-scoped (D9): a repository
  // chat runs in its worktree's sandbox, never the project's, so there is
  // nothing to adopt attachments into.
  const repositoryChat =
    args.chat.workspaceExecutionKind === 'REPOSITORY' ||
    (args.chat.worktree ?? null) !== null;
  if (
    !workspaceFilesEnabled() ||
    repositoryChat ||
    !args.chat.workspaceCoreSandboxId ||
    args.attachmentIds.length === 0
  )
    return;
  try {
    await (args.core ?? getCoreFacade()).adoptWorkspaceAttachments(
      args.chat.accountId,
      args.chat.workspaceCoreSandboxId,
      {
        agentSessionId: args.chat.coreAgentSessionId,
        attachmentIds: args.attachmentIds,
      },
    );
  } catch (error) {
    logger.warn('cloud_workspace_files_adopt_failed', {
      chatId: args.chat.chatId,
      workspaceId: args.chat.workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
function validateIds(...ids: (string | undefined)[]): void {
  if (ids.some((id) => id !== undefined && !isUuid(id)))
    throw new CloudWorkspaceFileError(400, 'invalid identifier');
}
