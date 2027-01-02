import {
  BRANCH_PR_LIMIT,
  readPullRequestActivity,
  type PullRequestActivityRow,
} from '@canopy/protocol/pull-requests';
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
        `    b${i}_latest: pullRequests(headRefName: $b${i}_head, first: ${BRANCH_PR_LIMIT}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${LATEST_FIELDS} additions deletions } }`,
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

export const PULL_REQUEST_FULL_READ_INTERVAL_MS = 30 * 60_000;

export interface PullRequestFingerprint {
  status: string;
  remarks: string;
}

export interface SweptPullRequest {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  headSha: string;
  baseRefName: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  checksInFlight: boolean;
  fingerprint: PullRequestFingerprint;
}

export type BranchPullRequestLookup =
  | { kind: 'none' }
  | {
      kind: 'found';
      pullRequest: SweptPullRequest;
      relatedPullRequests?: PullRequestActivityRow[];
    }
  | { kind: 'unresolved' };

const IN_FLIGHT_CHECK_RUN_STATES = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'PENDING',
  'REQUESTED',
]);
const IN_FLIGHT_STATUS_CONTEXT_STATES = new Set(['PENDING', 'EXPECTED']);

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readNodes(connection: unknown): unknown[] | null {
  return isRecord(connection) && Array.isArray(connection.nodes)
    ? connection.nodes
    : null;
}

function readTotalCount(connection: unknown): number | null {
  return isRecord(connection) && typeof connection.totalCount === 'number'
    ? connection.totalCount
    : null;
}

function newestEdit(nodes: unknown[]): string {
  let newest = '';
  for (const node of nodes) {
    const editedAt = isRecord(node) ? readString(node.lastEditedAt) : null;
    if (editedAt !== null && editedAt > newest) newest = editedAt;
  }
  return newest;
}

function readStateCounts(value: unknown): Array<[string, number]> | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const counts: Array<[string, number]> = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.state !== 'string' ||
      typeof entry.count !== 'number'
    ) {
      return null;
    }
    if (entry.count > 0) counts.push([entry.state, entry.count]);
  }
  return counts.sort(([left], [right]) => left.localeCompare(right));
}

interface CheckStateCounts {
  checkRuns: Array<[string, number]>;
  contexts: Array<[string, number]>;
}

function readCheckContexts(commits: unknown): CheckStateCounts | null {
  const nodes = readNodes(commits);
  if (nodes === null) return null;
  const node: unknown = nodes[0];
  if (node === undefined || node === null) {
    return { checkRuns: [], contexts: [] };
  }
  const commit = isRecord(node) ? node.commit : null;
  if (!isRecord(commit)) return null;
  const rollup = commit.statusCheckRollup;
  if (rollup === null || rollup === undefined) {
    return { checkRuns: [], contexts: [] };
  }
  const contexts = isRecord(rollup) ? rollup.contexts : null;
  if (!isRecord(contexts)) return null;
  const checkRuns = readStateCounts(contexts.checkRunCountsByState);
  const statusContexts = readStateCounts(contexts.statusContextCountsByState);
  return checkRuns && statusContexts
    ? { checkRuns, contexts: statusContexts }
    : null;
}

function toSweptState(value: unknown): SweptPullRequest['state'] | null {
  switch (value) {
    case 'OPEN':
      return 'open';
    case 'CLOSED':
      return 'closed';
    case 'MERGED':
      return 'merged';
    default:
      return null;
  }
}

interface PullRequestIdentity {
  headOwner: string | null;
  pullRequest: Omit<SweptPullRequest, 'checksInFlight' | 'fingerprint'>;
}

function decodeIdentity(node: unknown): PullRequestIdentity | null {
  if (!isRecord(node)) return null;
  const state = toSweptState(node.state);
  const url = readString(node.url);
  const title = readString(node.title);
  const headSha = readString(node.headRefOid);
  const baseRefName = readString(node.baseRefName);
  const createdAt = readString(node.createdAt);
  const updatedAt = readString(node.updatedAt);
  if (
    typeof node.number !== 'number' ||
    state === null ||
    url === null ||
    title === null ||
    typeof node.isDraft !== 'boolean' ||
    headSha === null ||
    baseRefName === null ||
    createdAt === null ||
    updatedAt === null
  ) {
    return null;
  }
  const owner = isRecord(node.headRepositoryOwner)
    ? readString(node.headRepositoryOwner.login)
    : null;
  return {
    headOwner: owner,
    pullRequest: {
      number: node.number,
      url,
      title,
      state,
      isDraft: node.isDraft,
      headSha,
      baseRefName,
      createdAt,
      updatedAt,
      mergedAt: readString(node.mergedAt),
    },
  };
}

function decodeOpenPullRequest(
  node: unknown,
): { headOwner: string | null; pullRequest: SweptPullRequest } | null {
  const identity = decodeIdentity(node);
  if (!identity || !isRecord(node)) return null;
  const comments = readNodes(node.comments);
  const reviews = readNodes(node.reviews);
  const threads = readNodes(node.reviewThreads);
  const commentCount = readTotalCount(node.comments);
  const reviewCount = readTotalCount(node.reviews);
  const threadCount = readTotalCount(node.reviewThreads);
  const queueEvents = isRecord(node.queueEvents)
    ? node.queueEvents.filteredCount
    : undefined;
  const checks = readCheckContexts(node.commits);
  const entry = node.mergeQueueEntry;
  if (
    comments === null ||
    reviews === null ||
    threads === null ||
    commentCount === null ||
    reviewCount === null ||
    threadCount === null ||
    typeof queueEvents !== 'number' ||
    checks === null ||
    typeof node.isInMergeQueue !== 'boolean' ||
    !(entry === null || isRecord(entry))
  ) {
    return null;
  }
  const unresolvedThreads = threads.filter(
    (thread) => isRecord(thread) && thread.isResolved === false,
  ).length;
  const { pullRequest } = identity;
  return {
    headOwner: identity.headOwner,
    pullRequest: {
      ...pullRequest,
      checksInFlight:
        checks.checkRuns.some(([state]) =>
          IN_FLIGHT_CHECK_RUN_STATES.has(state),
        ) ||
        checks.contexts.some(([state]) =>
          IN_FLIGHT_STATUS_CONTEXT_STATES.has(state),
        ),
      fingerprint: {
        status: JSON.stringify([
          pullRequest.state,
          pullRequest.isDraft,
          readString(node.mergeable),
          pullRequest.headSha,
          pullRequest.baseRefName,
          pullRequest.updatedAt,
          readString(node.reviewDecision),
          node.isInMergeQueue,
          entry ? readString(entry.id) : null,
          entry ? readString(entry.state) : null,
          entry && typeof entry.position === 'number' ? entry.position : null,
          queueEvents,
          checks.checkRuns,
          checks.contexts,
        ]),
        remarks: JSON.stringify([
          commentCount,
          newestEdit(comments),
          reviewCount,
          newestEdit(reviews),
          threadCount,
          unresolvedThreads,
        ]),
      },
    },
  };
}

function decodeLatestPullRequest(
  node: unknown,
): { headOwner: string | null; pullRequest: SweptPullRequest } | null {
  const identity = decodeIdentity(node);
  if (!identity || identity.pullRequest.state === 'open') return null;
  const { pullRequest } = identity;
  return {
    headOwner: identity.headOwner,
    pullRequest: {
      ...pullRequest,
      checksInFlight: false,
      fingerprint: {
        status: JSON.stringify([
          pullRequest.state,
          pullRequest.isDraft,
          pullRequest.headSha,
          pullRequest.baseRefName,
          pullRequest.updatedAt,
          pullRequest.mergedAt,
        ]),
        remarks: JSON.stringify([pullRequest.updatedAt]),
      },
    },
  };
}

function matchesOwner(headOwner: string | null, owner: string): boolean {
  return headOwner?.toLowerCase() === owner.toLowerCase();
}

function readRelatedNodes(nodes: unknown[], owner: string): unknown[] {
  return nodes.flatMap((node) => {
    const identity = decodeIdentity(node);
    if (
      !identity ||
      !isRecord(node) ||
      !matchesOwner(identity.headOwner, owner)
    )
      return [];
    const { pullRequest } = identity;
    return [
      {
        prNumber: pullRequest.number,
        prUrl: pullRequest.url,
        title: pullRequest.title,
        state:
          pullRequest.state === 'open' && pullRequest.isDraft
            ? 'draft'
            : pullRequest.state,
        additions: node.additions,
        deletions: node.deletions,
      },
    ];
  });
}

export function decodePullRequestSweepResponse(
  body: unknown,
  document: PullRequestSweepDocument,
  owner: string,
): Map<string, BranchPullRequestLookup> {
  const { repository, failedAliases } = validatePullRequestSweepEnvelope(
    body,
    document.branches.length,
  );
  const lookups = new Map<string, BranchPullRequestLookup>();
  document.branches.forEach((branch, index) => {
    const open = `b${index}`;
    const latest = `b${index}_latest`;
    if (failedAliases.has(open) || failedAliases.has(latest)) {
      lookups.set(branch, { kind: 'unresolved' });
      return;
    }
    const openNodes = readNodes(repository[open]);
    const latestNodes = readNodes(repository[latest]);
    if (openNodes === null || latestNodes === null) {
      lookups.set(branch, { kind: 'unresolved' });
      return;
    }
    const openNode: unknown = openNodes[0];
    const latestNode: unknown = latestNodes[0];
    if (openNode === undefined && latestNode === undefined) {
      lookups.set(branch, { kind: 'none' });
      return;
    }
    const decoded =
      openNode !== undefined
        ? decodeOpenPullRequest(openNode)
        : decodeLatestPullRequest(latestNode);
    if (!decoded || !matchesOwner(decoded.headOwner, owner)) {
      lookups.set(branch, { kind: 'unresolved' });
      return;
    }
    const { pullRequest } = decoded;
    lookups.set(branch, {
      kind: 'found',
      pullRequest,
      ...readPullRequestActivity(
        { relatedPullRequests: readRelatedNodes(latestNodes, owner) },
        pullRequest.number,
      ),
    });
  });
  return lookups;
}

export interface PreviousPullRequestRead {
  number: number;
  fingerprint: PullRequestFingerprint | null;
  checksInFlight: boolean;
  lastFullReadAt: number;
  includesComments: boolean;
}

export interface PullRequestReadPlan {
  read: boolean;
  graphQl: boolean;
  comments: boolean;
  full: boolean;
}

export function planPullRequestRead(args: {
  previous: PreviousPullRequestRead | null;
  current: SweptPullRequest;
  needsComments: boolean;
  now: number;
}): PullRequestReadPlan {
  const { previous, current } = args;
  const full =
    previous === null ||
    previous.number !== current.number ||
    args.now - previous.lastFullReadAt >= PULL_REQUEST_FULL_READ_INTERVAL_MS;
  const statusMoved =
    full || previous?.fingerprint?.status !== current.fingerprint.status;
  const remarksMoved =
    full || previous?.fingerprint?.remarks !== current.fingerprint.remarks;
  const inFlight =
    current.checksInFlight || (previous?.checksInFlight ?? false);
  const moved = statusMoved || remarksMoved;
  const comments =
    args.needsComments &&
    (remarksMoved || !(previous?.includesComments ?? false));
  return {
    read: moved || inFlight || comments,
    graphQl: moved,
    comments,
    full,
  };
}
