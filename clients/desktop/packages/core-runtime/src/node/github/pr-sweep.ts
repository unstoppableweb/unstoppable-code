import { isRecord } from '../type-guards';

export const PULL_REQUEST_SWEEP_CHUNK_SIZE = 25;
export const QUEUE_EVENT_ITEM_TYPES =
  '[ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]';
export const OPEN_PR_GRAPHQL_STATE_QUERY =
  'query ($owner: String!, $repo: String!, $number: Int!, $cursor: String, $withQueueEvents: Boolean!) { ' +
  'repository(owner: $owner, name: $repo) { pullRequest(number: $number) { isMergeQueueEnabled isInMergeQueue ' +
  'mergeQueueEntry { id enqueuedAt position state estimatedTimeToMerge } ' +
  `queueEvents: timelineItems(itemTypes: ${QUEUE_EVENT_ITEM_TYPES}, last: 10) @include(if: $withQueueEvents) { ` +
  'filteredCount pageInfo { hasPreviousPage startCursor } nodes { __typename ... on AddedToMergeQueueEvent { id createdAt } ... on RemovedFromMergeQueueEvent { id createdAt reason } } } ' +
  'reviewThreads(first: 100, after: $cursor) { nodes { isResolved } pageInfo { hasNextPage endCursor } } } } }';

export interface PullRequestSweepDocument {
  query: string;
  variables: Record<string, string>;
  branches: string[];
}
export type PullRequestSweepRemote = { owner: string; repo: string };
export class PullRequestSweepBatchError extends Error {
  override readonly name = 'PullRequestSweepBatchError';
}

const LATEST_FIELDS =
  'number url title state isDraft createdAt updatedAt mergedAt headRefOid baseRefName headRepositoryOwner { login }';
const OPEN_FIELDS =
  `${LATEST_FIELDS} mergeable reviewDecision isInMergeQueue mergeQueueEntry { id state position } ` +
  'comments(first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { totalCount nodes { lastEditedAt } } ' +
  'reviews(last: 100) { totalCount nodes { lastEditedAt } } reviewThreads(first: 100) { totalCount nodes { isResolved } } ' +
  `queueEvents: timelineItems(itemTypes: ${QUEUE_EVENT_ITEM_TYPES}, first: 1) { filteredCount } ` +
  'commits(last: 1) { nodes { commit { statusCheckRollup { contexts { checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }';

function buildSweepQuery(n: number): string {
  const decls = ['$owner: String!', '$name: String!'];
  const fields: string[] = [];
  for (let i = 0; i < n; i += 1) {
    decls.push(`$b${i}_head: String!`);
    fields.push(
      `    b${i}: pullRequests(headRefName: $b${i}_head, states: [OPEN], first: 1, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${OPEN_FIELDS} } }\n` +
        `    b${i}_latest: pullRequests(headRefName: $b${i}_head, first: 1, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${LATEST_FIELDS} } }`,
    );
  }
  return `query PullRequestSweep(${decls.join(', ')}) {\n  repository(owner: $owner, name: $name) {\n${fields.join('\n')}\n  }\n}`;
}

const ALLOWED_SWEEP_DOCS = new Map<string, number>(
  Array.from({ length: PULL_REQUEST_SWEEP_CHUNK_SIZE }, (_, i) => [
    buildSweepQuery(i + 1),
    i + 1,
  ]),
);

export const pullRequestSweepBranchCount = (q: string): number | null =>
  ALLOWED_SWEEP_DOCS.get(q) ?? null;
export const isPullRequestSweepDocument = (q: string): boolean =>
  ALLOWED_SWEEP_DOCS.has(q);

export function buildPullRequestSweepDocuments(
  remote: PullRequestSweepRemote,
  branches: readonly string[],
): PullRequestSweepDocument[] {
  const unique = Array.from(new Set(branches));
  const docs: PullRequestSweepDocument[] = [];
  for (let i = 0; i < unique.length; i += PULL_REQUEST_SWEEP_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + PULL_REQUEST_SWEEP_CHUNK_SIZE);
    const variables: Record<string, string> = {
      owner: remote.owner,
      name: remote.repo,
      ...Object.fromEntries(chunk.map((b, idx) => [`b${idx}_head`, b])),
    };
    docs.push({
      query: buildSweepQuery(chunk.length),
      variables,
      branches: chunk,
    });
  }
  return docs;
}

export const isGraphQlRateLimited = (body: unknown): boolean =>
  isRecord(body) &&
  Array.isArray(body.errors) &&
  body.errors.some((e: unknown) => isRecord(e) && e.type === 'RATE_LIMITED');

function failSweep(message: string): never {
  throw new PullRequestSweepBatchError(message);
}

export function validatePullRequestSweepEnvelope(
  body: unknown,
  branchCount: number,
): { repository: Record<string, unknown>; failedAliases: Set<string> } {
  if (
    !Number.isInteger(branchCount) ||
    branchCount < 1 ||
    branchCount > PULL_REQUEST_SWEEP_CHUNK_SIZE
  )
    failSweep('Pull request sweep branch count is out of bounds.');
  const repo =
    isRecord(body) && isRecord(body.data) ? body.data.repository : undefined;
  const errors = isRecord(body) ? body.errors : undefined;
  const failedAliases = new Set<string>();
  if (errors !== undefined && errors !== null) {
    if (!Array.isArray(errors)) failSweep('Malformed sweep errors.');
    for (const err of errors) {
      const p = isRecord(err) ? err.path : undefined;
      if (
        !Array.isArray(p) ||
        p[0] !== 'repository' ||
        typeof p[1] !== 'string'
      )
        failSweep('Batch error in pull request sweep.');
      failedAliases.add(p[1]);
    }
  }
  if (!isRecord(repo)) failSweep('Missing repository in pull request sweep.');
  return { repository: repo, failedAliases };
}
