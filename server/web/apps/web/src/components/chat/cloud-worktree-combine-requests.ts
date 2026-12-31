import {
  cloudWorktreeCombinePath,
  readCloudWorktreeCombineAnswer,
  type CloudWorktreeCombineAnswer,
} from '@/lib/cloud-client/cloud-worktree-combine';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import { WAKE_HEADERS, requestJson } from './cloud-worktree-lifecycle-requests';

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

export function readCloudWorktreeCombine(
  worktreeId: string,
  operationId: string,
  signal: AbortSignal,
): Promise<CloudWorktreeCombineRead> {
  return combineRequest(cloudWorktreeCombinePath(worktreeId, operationId), {
    signal,
  });
}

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

export interface CloudWorktreeCombineTransport {
  readonly start: (
    worktreeId: string,
    request: {
      readonly operationId: string;
      readonly selectedWorkspaceIds: readonly string[];
      readonly expectedRevision: number;
      readonly worktree: CloudWorktreeSummaryDto;
    },
    signal: AbortSignal,
  ) => Promise<CloudWorktreeCombineRead>;
  readonly read: typeof readCloudWorktreeCombine;
  readonly retry: typeof retryCloudWorktreeCombine;
  readonly cancel: typeof cancelCloudWorktreeCombine;
}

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
