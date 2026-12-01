// ---------------------------------------------------------------------------
// The requests and verdicts of a repository worktree's archive, recovery and
// setup on the page (REG-3022 C7), shared by `useCloudWorktreeLifecycle` and
// the project archive block. Browser-only: backend-relative JSON requests
// through `fetchBackendUrl`, a cancellable wait, a read-only worktree read
// (D10), and the failures whose message is already product copy.
// ---------------------------------------------------------------------------

import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { CloudWorktreeLifecycleBody } from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeArchiveStanding,
  cloudWorktreePath,
  readCloudWorktreeActionAnswer,
} from '@/lib/cloud-client/cloud-worktree-lifecycle';
import {
  CloudRequestError,
  cloudRequestErrorFromResponse,
  readRetryAfterSeconds,
} from './cloud-request-error';
import {
  CLOUD_WORKTREE_CHANGED_MESSAGE,
  cloudWorktreeActionFailureCopy,
  cloudWorktreeArchivePausedMessage,
} from './cloud-worktree-presentation';

/**
 * A failure whose message is already product copy, keeping the
 * `Retry-After` of the refusal it came from, if any.
 */
export class CloudWorktreeActionError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'CloudWorktreeActionError';
  }
}

/** An archive the server paused on the user's choice (`archive.block`). */
export class CloudWorktreeArchivePausedError extends Error {
  constructor(readonly worktree: CloudWorktreeSummaryDto) {
    super(cloudWorktreeArchivePausedMessage(worktree));
    this.name = 'CloudWorktreeArchivePausedError';
  }
}

/** An archive still running when the page stopped waiting for it. */
export class CloudWorktreeArchiveUnsettledError extends Error {
  constructor(readonly worktree: CloudWorktreeSummaryDto) {
    super('The archive is still running.');
    this.name = 'CloudWorktreeArchiveUnsettledError';
  }
}

/** The `Retry-After` a failure carried, in seconds, or null. */
export function retryAfterOf(error: unknown): number | null {
  return error instanceof CloudRequestError ||
    error instanceof CloudWorktreeActionError
    ? error.retryAfterSeconds
    : null;
}

/** The product copy of any failure from here. */
export function failureMessage(error: unknown): string {
  return error instanceof CloudWorktreeActionError ||
    error instanceof CloudWorktreeArchivePausedError
    ? error.message
    : cloudWorktreeActionFailureCopy(error);
}

export const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
};
export const WAKE_HEADERS: Record<string, string> = {
  ...JSON_HEADERS,
  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
};

/** A backend-relative JSON request; a non-2xx becomes `CloudRequestError`. */
export async function requestJson(
  url: string,
  init: RequestInit = {},
): Promise<{
  readonly body: unknown;
  readonly retryAfterSeconds: number | null;
}> {
  const response = await fetchBackendUrl(url, { cache: 'no-store', ...init });
  if (!response.ok) throw await cloudRequestErrorFromResponse(response);
  const body: unknown = await response.json();
  return { body, retryAfterSeconds: readRetryAfterSeconds(response.headers) };
}

export function waitFor(
  delayMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const finish = (completed: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(true), delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A read that says the worktree is gone or not this account's. */
export function isGone(error: unknown): boolean {
  return (
    error instanceof CloudRequestError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

/**
 * One read of a worktree: its row, gone, or a dropped request. A busy answer
 * (429 or 503) says how long to wait before the next read.
 */
export type WorktreeRead =
  | {
      readonly kind: 'read';
      readonly worktree: CloudWorktreeSummaryDto | null;
      readonly retryAfterMs?: number;
    }
  | { readonly kind: 'gone'; readonly error: unknown }
  | { readonly kind: 'dropped'; readonly retryAfterMs: number };

/** How a worktree is read: its GET route, unless the web core reads it. */
export type CloudWorktreeReader = (
  externalId: string,
  signal: AbortSignal,
) => Promise<unknown>;

const readOverRoute: CloudWorktreeReader = async (externalId, signal) =>
  (await requestJson(cloudWorktreePath(externalId), { signal })).body;

/** Reads `GET /cloud/worktrees/<id>` (read-only, D10). */
export async function readWorktree(
  externalId: string,
  signal: AbortSignal,
  read: CloudWorktreeReader = readOverRoute,
): Promise<WorktreeRead> {
  try {
    return {
      kind: 'read',
      worktree:
        readCloudWorktreeActionAnswer(await read(externalId, signal))
          ?.worktree ?? null,
    };
  } catch (error) {
    if (isGone(error)) return { kind: 'gone', error };
    const busy =
      error instanceof CloudRequestError &&
      (error.status === 429 || error.status === 503);
    return {
      kind: 'dropped',
      retryAfterMs: busy ? (retryAfterOf(error) ?? 0) * 1000 : 0,
    };
  }
}

/** How a continue is sent: the route, unless the web core sends it (CAN-6110). */
export type CloudWorktreeContinueSender = (
  worktree: CloudWorktreeSummaryDto,
  body: Extract<CloudWorktreeLifecycleBody, { continueArchive: true }>,
  signal: AbortSignal,
) => Promise<{
  readonly body: unknown;
  readonly retryAfterSeconds: number | null;
}>;

const continueOverRoute: CloudWorktreeContinueSender = (
  worktree,
  body,
  signal,
) =>
  requestJson(`${cloudWorktreePath(worktree.externalId)}/lifecycle`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
    signal,
  });

/** Continues the observed archive only; a stale refusal is reconciled by GET. */
export async function continueArchive(
  worktree: CloudWorktreeSummaryDto,
  signal: AbortSignal,
  send: CloudWorktreeContinueSender = continueOverRoute,
  read?: CloudWorktreeReader,
): Promise<WorktreeRead> {
  if (signal.aborted) return { kind: 'dropped', retryAfterMs: 0 };
  try {
    const answer = await send(
      worktree,
      {
        continueArchive: true,
        expectedArchiveAttempt: worktree.archive?.attempt ?? 0,
        expectedRevision: worktree.lifecycleRevision,
      },
      signal,
    );
    return {
      kind: 'read',
      worktree: readCloudWorktreeActionAnswer(answer.body)?.worktree ?? null,
      retryAfterMs: (answer.retryAfterSeconds ?? 0) * 1000,
    };
  } catch (error) {
    if (signal.aborted) return { kind: 'dropped', retryAfterMs: 0 };
    if (isGone(error)) return { kind: 'gone', error };
    if (error instanceof CloudRequestError && error.status === 409)
      return readWorktree(worktree.externalId, signal, read);
    return { kind: 'dropped', retryAfterMs: (retryAfterOf(error) ?? 0) * 1000 };
  }
}

/**
 * Where an archive the page waits out stands: the archived row ends it, a
 * running one (null) is read again, and anything else throws, so the
 * optimistic archive rolls its rows back: a block (paused on a choice) or an
 * archive that stopped without archiving.
 */
export function settledArchive(
  worktree: CloudWorktreeSummaryDto,
): CloudWorktreeSummaryDto | null {
  switch (cloudWorktreeArchiveStanding(worktree)) {
    case 'archived':
      return worktree;
    case 'blocked':
      throw new CloudWorktreeArchivePausedError(worktree);
    case 'stopped':
      throw new CloudWorktreeActionError(CLOUD_WORKTREE_CHANGED_MESSAGE);
    default:
      return null;
  }
}
