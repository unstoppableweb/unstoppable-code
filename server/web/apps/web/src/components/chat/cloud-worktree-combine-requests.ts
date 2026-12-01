// ---------------------------------------------------------------------------
// Add repository's combine requests on the web (Task 6): start or resume,
// read, cancel and retry one operation of a repository worktree. Browser-only
// transport beside the worktree lifecycle requests; the dialog only calls
// these. Backend-relative JSON with the same-origin wake proof on writes.
// ---------------------------------------------------------------------------

import {
  cloudWorktreeCombinePath,
  readCloudWorktreeCombineAnswer,
  type CloudWorktreeCombineAnswer,
} from '@/lib/cloud-client/cloud-worktree-combine';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import { WAKE_HEADERS, requestJson } from './cloud-worktree-lifecycle-requests';

/** An answer and how long the server asked to wait before the next read. */
export interface CloudWorktreeCombineRead {
  readonly answer: CloudWorktreeCombineAnswer;
  readonly retryAfterSeconds: number | null;
}

const UNREADABLE_MESSAGE = 'Couldn’t read the combine. Try again.';

async function combineRequest(
  path: string,
  init: RequestInit,
): Promise<CloudWorktreeCombineRead> {
  const response = await requestJson(path, init);
  const answer = readCloudWorktreeCombineAnswer(response.body);
  if (answer === null) throw new Error(UNREADABLE_MESSAGE);
  return { answer, retryAfterSeconds: response.retryAfterSeconds };
}

function post(
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<CloudWorktreeCombineRead> {
  return combineRequest(path, {
    method: 'POST',
    headers: WAKE_HEADERS,
    body: JSON.stringify(body),
    signal,
  });
}

/** Starts, or replays, one combine of the worktree with the selection. */
export function startCloudWorktreeCombine(
  worktreeId: string,
  request: {
    readonly operationId: string;
    readonly selectedWorkspaceIds: readonly string[];
    readonly expectedRevision: number;
  },
  signal: AbortSignal,
): Promise<CloudWorktreeCombineRead> {
  return post(cloudWorktreeCombinePath(worktreeId), request, signal);
}

/** Reads (and so advances) one combine. */
export function readCloudWorktreeCombine(
  worktreeId: string,
  operationId: string,
  signal: AbortSignal,
): Promise<CloudWorktreeCombineRead> {
  return combineRequest(cloudWorktreeCombinePath(worktreeId, operationId), {
    signal,
  });
}

/** Asks Core to retry a failed materialization of the saved operation. */
export function retryCloudWorktreeCombine(
  worktreeId: string,
  operationId: string,
  signal: AbortSignal,
): Promise<CloudWorktreeCombineRead> {
  return post(
    `${cloudWorktreeCombinePath(worktreeId, operationId)}/retry`,
    {},
    signal,
  );
}

/** Cancels an undecided combine; a committed one answers its destination. */
export function cancelCloudWorktreeCombine(
  worktreeId: string,
  operationId: string,
  expectedRevision: number,
  signal: AbortSignal,
): Promise<CloudWorktreeCombineRead> {
  return post(
    `${cloudWorktreeCombinePath(worktreeId, operationId)}/cancel`,
    { expectedRevision },
    signal,
  );
}

/** The four combine requests the dialog makes, over the routes or the web core. */
export interface CloudWorktreeCombineTransport {
  readonly start: (
    worktreeId: string,
    request: {
      readonly operationId: string;
      readonly selectedWorkspaceIds: readonly string[];
      readonly expectedRevision: number;
      /** The worktree the dialog read; only the web core fences by it. */
      readonly worktree: CloudWorktreeSummaryDto;
    },
    signal: AbortSignal,
  ) => Promise<CloudWorktreeCombineRead>;
  readonly read: typeof readCloudWorktreeCombine;
  readonly retry: typeof retryCloudWorktreeCombine;
  readonly cancel: typeof cancelCloudWorktreeCombine;
}

/** The combine routes, with the route's own start body. */
export const CLOUD_WORKTREE_COMBINE_ROUTES: CloudWorktreeCombineTransport = {
  start: (
    worktreeId,
    { operationId, selectedWorkspaceIds, expectedRevision },
    signal,
  ) =>
    startCloudWorktreeCombine(
      worktreeId,
      { operationId, selectedWorkspaceIds, expectedRevision },
      signal,
    ),
  read: readCloudWorktreeCombine,
  retry: retryCloudWorktreeCombine,
  cancel: cancelCloudWorktreeCombine,
};
