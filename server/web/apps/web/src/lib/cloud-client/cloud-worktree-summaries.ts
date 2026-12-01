import { worktreeSetupStatusSchema } from '@/lib/cloud/cloud-worktree-setup-status';
// ---------------------------------------------------------------------------
// Worktree summaries on the client (REG-3022). Browser-safe and pure.
//
// A repository project lists its worktrees as `CloudWorktreeSummaryDto` rows
// and every chat summary names the worktree it runs in. Those rows reach the
// shell by three routes, and each narrows them here before they are used:
//
// - a project answer (create), through `readWorkspaceSummary` in
//   `use-cloud-workspaces.ts`, which refetches when a row was dropped;
// - the workspace listing the chat hook fetches, and the one the sidebar
//   polls on every other route, both through `withReadableWorktrees`, which
//   never refetches: the listing is the refetch, and asking again for rows a
//   server keeps sending unreadable would loop.
//
// The readers narrow the untyped answer onto the contracts without trusting it:
//
// - A row is read whole or not at all. Every field of the summary must be
//   present in its exact form (a nullable field as `null`, never missing), so
//   a row the client cannot fully understand never reaches the projection as
//   a worktree with invented defaults.
// - A row is rebuilt from the fields it is known by: additive fields from a
//   newer server are not carried along, and neither is a full DTO's `chatIds`.
// - Block details go through the same allowlist the server applies.
// ---------------------------------------------------------------------------

import {
  CLOUD_PULL_REQUEST_CHECK_STATUSES,
  CLOUD_PULL_REQUEST_STATES,
  CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES,
  CLOUD_WORKTREE_STATES,
  isCloudWorktreeErrorCode,
  readCloudWorktreeErrorDetails,
  type CloudWorktreeArchiveBlockDto,
  type CloudWorktreeErrorDetails,
  type CloudWorktreeFirstMessageDto,
  type CloudWorktreeLifecycle,
  type CloudWorktreeRepositoryDto,
  type CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import { CLOUD_WORKTREE_COMBINE_STATUSES } from '@/lib/cloud/cloud-worktree-combine-contracts';
// Type-only (erased at build): the service module is server-only and must
// never enter the client bundle.
import type {
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

type FieldReader<T> = (value: unknown) => T | undefined;

const WORKTREE_LIFECYCLES: readonly CloudWorktreeLifecycle[] = [
  'active',
  'archived',
  'deleted',
  'purged',
];
const WORKTREE_CHECKOUT_STATES = [
  'PENDING',
  'READY',
  'FAILED',
  'MISSING',
] as const;
const WORKTREE_ARCHIVE_OUTCOMES = ['CHECKPOINTED', 'SKIPPED_BY_USER'] as const;
const WORKTREE_ARCHIVE_STEPS = [
  'FENCED',
  'CHECKPOINTING',
  'CHECKPOINT_BLOCKED',
  'TEARDOWN',
  'STOPPING',
] as const;
const WORKTREE_ARCHIVE_CHOICES = [
  'retry',
  'discard',
  'cancel',
  'wake',
] as const;
const WORKTREE_RECOVERY_VERIFICATIONS = [
  'verified',
  'deferred',
  'unknown',
] as const;

function readText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readFlag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readOneOf<T extends string>(
  options: readonly T[],
  value: unknown,
): T | undefined {
  return options.find((option) => option === value);
}

/** `null` stays `null`; anything else must read, or the field is unreadable. */
function readNullable<T>(
  value: unknown,
  read: FieldReader<T>,
): T | null | undefined {
  return value === null ? null : read(value);
}

/** Every entry must read: a list with one unreadable entry is unreadable. */
function readEntries<T>(
  value: unknown,
  read: FieldReader<T>,
): readonly T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const items: T[] = [];
  for (const entry of entries) {
    const item = read(entry);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return items;
}

function readCodeAndMessage(
  value: unknown,
): { readonly code: string; readonly message: string } | undefined {
  if (!isRecord(value)) return undefined;
  const code = readText(value.code);
  const message = readText(value.message);
  return code === undefined || message === undefined
    ? undefined
    : { code, message };
}

function readStateError(
  value: unknown,
): NonNullable<CloudWorktreeSummaryDto['stateError']> | undefined {
  if (!isRecord(value)) return undefined;
  const code = readText(value.code);
  const message = readText(value.message);
  const retryable = readFlag(value.retryable);
  return code === undefined || message === undefined || retryable === undefined
    ? undefined
    : { code, message, retryable };
}

function readArchiveOutcome(
  value: unknown,
): NonNullable<CloudWorktreeRepositoryDto['lastArchiveOutcome']> | undefined {
  if (!isRecord(value)) return undefined;
  const attempt = readNumber(value.attempt);
  const outcome = readOneOf(WORKTREE_ARCHIVE_OUTCOMES, value.outcome);
  const code = readNullable(value.code, readText);
  const recordedAtMs = readNumber(value.recordedAtMs);
  return attempt === undefined ||
    outcome === undefined ||
    code === undefined ||
    recordedAtMs === undefined
    ? undefined
    : { attempt, outcome, code, recordedAtMs };
}

function readCheckpoint(
  value: unknown,
): NonNullable<CloudWorktreeRepositoryDto['checkpoint']> | undefined {
  if (!isRecord(value)) return undefined;
  const checkpointSha = readText(value.checkpointSha);
  const ref = readText(value.ref);
  const recordedAtMs = readNumber(value.recordedAtMs);
  return value.outcome !== 'CHECKPOINTED' ||
    checkpointSha === undefined ||
    ref === undefined ||
    recordedAtMs === undefined
    ? undefined
    : { outcome: 'CHECKPOINTED', checkpointSha, ref, recordedAtMs };
}

/** Optional fields may be absent (older records); present ones must read. */
function readLastPullRequest(
  value: unknown,
): NonNullable<CloudWorktreeRepositoryDto['lastPullRequest']> | undefined {
  if (!isRecord(value)) return undefined;
  const number = readNumber(value.number);
  const url = readText(value.url);
  const state = readOneOf(CLOUD_PULL_REQUEST_STATES, value.state);
  const baseBranch = readText(value.baseBranch);
  const headSha = readText(value.headSha);
  const observedAt = readText(value.observedAt);
  const title = readText(value.title);
  const checkStatus = readOneOf(
    CLOUD_PULL_REQUEST_CHECK_STATUSES,
    value.checkStatus,
  );
  const repoId = readText(value.repoId);
  const repoName = readText(value.repoName);
  if (
    number === undefined ||
    url === undefined ||
    state === undefined ||
    baseBranch === undefined ||
    headSha === undefined ||
    observedAt === undefined ||
    (value.title !== undefined && title === undefined) ||
    (value.checkStatus !== undefined && checkStatus === undefined) ||
    (value.repoId !== undefined && repoId === undefined) ||
    (value.repoName !== undefined && repoName === undefined)
  ) {
    return undefined;
  }
  return {
    number,
    url,
    state,
    baseBranch,
    headSha,
    observedAt,
    ...(title === undefined ? {} : { title }),
    ...(checkStatus === undefined ? {} : { checkStatus }),
    ...(repoId === undefined ? {} : { repoId }),
    ...(repoName === undefined ? {} : { repoName }),
  };
}

function readWorktreeRepository(
  value: unknown,
): CloudWorktreeRepositoryDto | undefined {
  if (!isRecord(value)) return undefined;
  const setup =
    value.setup == null
      ? null
      : worktreeSetupStatusSchema.safeParse(value.setup);
  if (setup !== null && !setup.success) return undefined;
  const externalId = readText(value.externalId);
  const workspaceRepositoryId = readText(value.workspaceRepositoryId);
  // The sandbox's own mount id: `null` while the sandbox is not known yet.
  const repoId = readNullable(value.repoId, readText);
  const fullName = readText(value.fullName);
  const branchName = readText(value.branchName);
  const baseBranch = readText(value.baseBranch);
  const baseSha = readText(value.baseSha);
  const headSha = readNullable(value.headSha, readText);
  const upstreamRef = readNullable(value.upstreamRef, readText);
  const checkoutState = readOneOf(
    WORKTREE_CHECKOUT_STATES,
    value.checkoutState,
  );
  const checkoutError = readNullable(value.checkoutError, readCodeAndMessage);
  const lastArchiveOutcome = readNullable(
    value.lastArchiveOutcome,
    readArchiveOutcome,
  );
  const checkpoint = readNullable(value.checkpoint, readCheckpoint);
  const lastPullRequest = readNullable(
    value.lastPullRequest,
    readLastPullRequest,
  );
  if (
    externalId === undefined ||
    workspaceRepositoryId === undefined ||
    repoId === undefined ||
    fullName === undefined ||
    branchName === undefined ||
    baseBranch === undefined ||
    baseSha === undefined ||
    headSha === undefined ||
    upstreamRef === undefined ||
    checkoutState === undefined ||
    checkoutError === undefined ||
    lastArchiveOutcome === undefined ||
    checkpoint === undefined ||
    lastPullRequest === undefined
  ) {
    return undefined;
  }
  return {
    ...(value.setup === undefined ? {} : { setup: setup?.data ?? null }),
    externalId,
    workspaceRepositoryId,
    repoId,
    fullName,
    branchName,
    baseBranch,
    baseSha,
    headSha,
    upstreamRef,
    checkoutState,
    checkoutError,
    lastArchiveOutcome,
    checkpoint,
    lastPullRequest,
  };
}

function readBlockDetails(
  value: unknown,
): CloudWorktreeErrorDetails | null | undefined {
  if (value === null) return null;
  return isRecord(value) ? readCloudWorktreeErrorDetails(value) : undefined;
}

function readArchiveBlock(
  value: unknown,
): CloudWorktreeArchiveBlockDto | undefined {
  if (!isRecord(value)) return undefined;
  const { code } = value;
  const repositoryId = readNullable(value.repositoryId, readText);
  const message = readText(value.message);
  const retryable = readFlag(value.retryable);
  const details = readBlockDetails(value.details);
  const choices = readEntries(value.choices, (entry) =>
    readOneOf(WORKTREE_ARCHIVE_CHOICES, entry),
  );
  if (
    !isCloudWorktreeErrorCode(code) ||
    repositoryId === undefined ||
    message === undefined ||
    retryable === undefined ||
    details === undefined ||
    choices === undefined
  ) {
    return undefined;
  }
  return { code, repositoryId, message, retryable, details, choices };
}

function readWorktreeArchive(
  value: unknown,
): NonNullable<CloudWorktreeSummaryDto['archive']> | undefined {
  if (!isRecord(value)) return undefined;
  const attempt = readNumber(value.attempt);
  const step = readOneOf(WORKTREE_ARCHIVE_STEPS, value.step);
  const block = readNullable(value.block, readArchiveBlock);
  return attempt === undefined || step === undefined || block === undefined
    ? undefined
    : { attempt, step, block };
}

/** New Task's first message as the server holds it (REG-3094). */
function readWorktreeFirstMessage(
  value: unknown,
): CloudWorktreeFirstMessageDto | undefined {
  if (!isRecord(value)) return undefined;
  const chatId = readText(value.chatId);
  const text = readNullable(value.text, readText);
  const status = readOneOf(CLOUD_WORKTREE_FIRST_MESSAGE_STATUSES, value.status);
  const error = readNullable(value.error, readCodeAndMessage);
  const messageId =
    value.messageId === undefined ? undefined : readText(value.messageId);
  if (
    chatId === undefined ||
    text === undefined ||
    status === undefined ||
    error === undefined ||
    (value.messageId !== undefined && messageId === undefined)
  ) {
    return undefined;
  }
  return {
    chatId,
    text,
    status,
    error,
    ...(messageId === undefined ? {} : { messageId }),
  };
}

function readWorktreeRecovery(
  value: unknown,
): NonNullable<CloudWorktreeSummaryDto['recovery']> | undefined {
  if (!isRecord(value)) return undefined;
  const needed = readFlag(value.needed);
  const errorCode = readNullable(value.errorCode, readText);
  const scope = readEntries(value.scope, readText);
  const checkpointAvailable = readFlag(value.checkpointAvailable);
  const inProgress = readFlag(value.inProgress);
  const block = readNullable(value.block, readArchiveBlock);
  const verification = readOneOf(
    WORKTREE_RECOVERY_VERIFICATIONS,
    value.verification,
  );
  if (
    needed === undefined ||
    errorCode === undefined ||
    scope === undefined ||
    checkpointAvailable === undefined ||
    inProgress === undefined ||
    block === undefined ||
    verification === undefined
  ) {
    return undefined;
  }
  return {
    needed,
    errorCode,
    scope,
    checkpointAvailable,
    inProgress,
    block,
    verification,
  };
}

/**
 * One worktree row of a project listing, or `null` when any field of it
 * cannot be read (the caller drops the row and refetches).
 */
/** `undefined` is unreadable; an absent or null value reads as `null`. */
function readActiveCombine(
  value: unknown,
): CloudWorktreeSummaryDto['activeCombine'] | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  const id = readText(value.id);
  const status = readOneOf(CLOUD_WORKTREE_COMBINE_STATUSES, value.status);
  return id === undefined || status === undefined ? undefined : { id, status };
}

export function readWorktreeSummary(
  value: unknown,
): CloudWorktreeSummaryDto | null {
  if (!isRecord(value)) return null;
  const externalId = readText(value.externalId);
  const workspaceId = readText(value.workspaceId);
  const label = readNullable(value.label, readText);
  const hidden = readFlag(value.hidden);
  const state = readOneOf(CLOUD_WORKTREE_STATES, value.state);
  const stateError = readNullable(value.stateError, readStateError);
  const setup =
    value.setup == null
      ? null
      : worktreeSetupStatusSchema.safeParse(value.setup);
  if (setup !== null && !setup.success) return null;
  // Optional: a server older than REG-3094 does not send it.
  const firstMessage =
    value.firstMessage === undefined
      ? undefined
      : readNullable(value.firstMessage, readWorktreeFirstMessage);
  if (value.firstMessage !== undefined && firstMessage === undefined) {
    return null;
  }
  // Optional: only a server with Add repository sends it.
  const activeCombine = readActiveCombine(value.activeCombine);
  if (activeCombine === undefined) return null;
  const lifecycle = readOneOf(WORKTREE_LIFECYCLES, value.lifecycle);
  const lifecycleRevision = readNumber(value.lifecycleRevision);
  const revision = readNumber(value.revision);
  const createdAtMs = readNumber(value.createdAtMs);
  const lastActivityAtMs = readNullable(value.lastActivityAtMs, readNumber);
  const archivedAtMs = readNullable(value.archivedAtMs, readNumber);
  const expiresAtMs = readNullable(value.expiresAtMs, readNumber);
  const coreSandboxId = readNullable(value.coreSandboxId, readText);
  const sandboxRevision = readNumber(value.sandboxRevision);
  const repositories = readEntries(value.repositories, readWorktreeRepository);
  const archive = readNullable(value.archive, readWorktreeArchive);
  const recovery = readNullable(value.recovery, readWorktreeRecovery);
  if (
    externalId === undefined ||
    workspaceId === undefined ||
    label === undefined ||
    hidden === undefined ||
    state === undefined ||
    stateError === undefined ||
    lifecycle === undefined ||
    lifecycleRevision === undefined ||
    revision === undefined ||
    createdAtMs === undefined ||
    lastActivityAtMs === undefined ||
    archivedAtMs === undefined ||
    expiresAtMs === undefined ||
    coreSandboxId === undefined ||
    sandboxRevision === undefined ||
    repositories === undefined ||
    archive === undefined ||
    recovery === undefined
  ) {
    return null;
  }
  return {
    externalId,
    workspaceId,
    label,
    hidden,
    state,
    stateError,
    ...(value.setup === undefined ? {} : { setup: setup?.data ?? null }),
    ...(firstMessage === undefined ? {} : { firstMessage }),
    ...(activeCombine === null ? {} : { activeCombine }),
    lifecycle,
    lifecycleRevision,
    revision,
    createdAtMs,
    lastActivityAtMs,
    archivedAtMs,
    expiresAtMs,
    coreSandboxId,
    sandboxRevision,
    repositories,
    archive,
    recovery,
  };
}

/**
 * What a project answer's `worktrees` key says. `undefined` rows is "not
 * loaded": the key is absent (create, replay and owned-project answers omit
 * it, as does Cowork), and a present key whose value is not a list. An empty
 * list is a loaded, empty project, and stays distinct from both.
 */
interface WorktreeRowsRead {
  readonly rows: readonly CloudWorktreeSummaryDto[] | undefined;
  /** A row, or the whole list, could not be read and was left out. */
  readonly unreadable: boolean;
}

export function readWorktreeRows(value: unknown): WorktreeRowsRead {
  if (value === undefined) return { rows: undefined, unreadable: false };
  if (!Array.isArray(value)) return { rows: undefined, unreadable: true };
  const entries: readonly unknown[] = value;
  const rows = entries.flatMap((entry) => {
    const row = readWorktreeSummary(entry);
    return row === null ? [] : [row];
  });
  return { rows, unreadable: rows.length !== entries.length };
}

/**
 * A chat of a listing row, with a `worktreeId` that is not an id left out:
 * absent is how the server says "no worktree", so an unreadable value reads
 * the same instead of reaching the projection as a worktree it cannot place.
 */
function withReadableWorktreeId(chat: CloudChatSummary): CloudChatSummary {
  if (chat.worktreeId === undefined || typeof chat.worktreeId === 'string') {
    return chat;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- stripped on purpose
  const { worktreeId: unreadable, ...rest } = chat;
  return rest;
}

/**
 * A workspace listing row (`GET /api/cloud/workspaces`) with its worktree data
 * made readable (REG-3022). The listing reaches the projection typed only, so
 * a repository project's worktree rows are read here, once, at the fetch
 * boundary: an unreadable row is left out, a list that is not a list reads as
 * not loaded, an absent key stays absent, and a chat's `worktreeId` that is
 * not an id is left out. Nothing is refetched: the listing is the refetch.
 * Cowork rows, and rows of a kind that cannot be read, are returned as they
 * came, and so is a row that needed no change.
 */
export function withReadableWorktrees(
  workspace: CloudWorkspaceSummary,
): CloudWorkspaceSummary {
  if (workspace.executionKind !== 'REPOSITORY') return workspace;
  const { worktrees, chats, ...rest } = workspace;
  const readChats = chats.map(withReadableWorktreeId);
  const chatsChanged = readChats.some((chat, index) => chat !== chats[index]);
  if (worktrees === undefined && !chatsChanged) return workspace;
  const rows =
    worktrees === undefined ? undefined : readWorktreeRows(worktrees).rows;
  return {
    ...rest,
    ...(rows === undefined ? {} : { worktrees: rows }),
    chats: chatsChanged ? readChats : chats,
  };
}
