import {
  toPrMergeQueuePhase,
  type PrMergeQueueMembership,
  type PrMergeQueueTimelineEvent,
} from '@canopy/protocol/app-advisor-watchers/merge-queue';
import type { PrMergeQueueSnapshot } from '@canopy/protocol/github-pr-state';
import { isRecord } from '../type-guards';
import type {
  PrMergeQueueStatus,
  RepoPrTrackingData,
} from './pr-tracking-model';

export const QUEUE_EVENTS_PAGE_SIZE = 10;
export const OPEN_PR_GRAPHQL_MAX_PAGES = 10;
const REVIEW_THREADS_PAGE_SIZE = 100;
const VALID_CURSOR = /^[A-Za-z0-9+/=_:-]{1,512}$/;

const MAX_ENTRY_ID_LENGTH = 128;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_NODE_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 512;
const MAX_ESTIMATED_SECONDS_TO_MERGE = 7 * 24 * 60 * 60;
const QUEUE_REMOVAL_REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const QUEUE_EVENTS_ERROR_PATH = ['repository', 'pullRequest', 'queueEvents'];

export interface GitHubQueueTimelinePage {
  filteredCount: number;
  startCursor: string | null;
  events: PrMergeQueueTimelineEvent[];
}

export interface OpenPrGraphQlState {
  unresolvedReviewThreadCount: number | undefined;
  mergeQueue: PrMergeQueueStatus | undefined;
  mergeQueueSnapshot: PrMergeQueueSnapshot | undefined;
  incomplete?: true;
}

function boundedEntryId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, MAX_ENTRY_ID_LENGTH)
    : null;
}

export function isoTimestampOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_TIMESTAMP_LENGTH) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function positionOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function readMergeQueueEstimatedSeconds(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_ESTIMATED_SECONDS_TO_MERGE
    ? value
    : null;
}

export function readPrMergeQueueMembership(raw: {
  isInMergeQueue?: unknown;
  mergeQueueEntry?: unknown;
}): PrMergeQueueMembership {
  const entry = isRecord(raw.mergeQueueEntry) ? raw.mergeQueueEntry : null;
  if (raw.isInMergeQueue !== true && entry === null) {
    return { inQueue: false, entryId: null, enqueuedAt: null, position: null };
  }
  return {
    inQueue: true,
    entryId: boundedEntryId(entry?.id),
    phase: toPrMergeQueuePhase(entry?.state),
    enqueuedAt: isoTimestampOrNull(entry?.enqueuedAt),
    position: positionOrNull(entry?.position),
  };
}

export function hasOnlyQueueEventsErrors(
  body: Record<string, unknown>,
): boolean {
  const { errors } = body;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((error: unknown) => {
      if (!isRecord(error) || !Array.isArray(error.path)) return false;
      const path: unknown[] = error.path;
      return QUEUE_EVENTS_ERROR_PATH.every(
        (segment, index) => path[index] === segment,
      );
    })
  );
}

function queueTimelineEvent(node: unknown): PrMergeQueueTimelineEvent | null {
  if (!isRecord(node)) return null;
  const id = node.id;
  const createdAt = isoTimestampOrNull(node.createdAt);
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > MAX_NODE_ID_LENGTH ||
    !createdAt
  ) {
    return null;
  }
  if (node.__typename === 'AddedToMergeQueueEvent') {
    return { type: 'added', id, createdAt };
  }
  if (node.__typename !== 'RemovedFromMergeQueueEvent') return null;
  const reason =
    typeof node.reason === 'string' &&
    QUEUE_REMOVAL_REASON_PATTERN.test(node.reason)
      ? node.reason
      : null;
  return { type: 'removed', id, createdAt, reason };
}

export function parseQueueTimelinePage(
  connection: unknown,
  pageSize: number,
  expectedFilteredCount?: number,
): GitHubQueueTimelinePage | null {
  if (!isRecord(connection) || !isRecord(connection.pageInfo)) return null;
  const { filteredCount, nodes } = connection;
  const { hasPreviousPage, startCursor } = connection.pageInfo;
  if (
    typeof filteredCount !== 'number' ||
    !Number.isSafeInteger(filteredCount) ||
    filteredCount < 0 ||
    (expectedFilteredCount !== undefined &&
      filteredCount !== expectedFilteredCount) ||
    !Array.isArray(nodes) ||
    nodes.length !== Math.min(pageSize, filteredCount) ||
    hasPreviousPage !== filteredCount > nodes.length
  ) {
    return null;
  }
  let cursor: string | null = null;
  if (startCursor !== null) {
    if (
      typeof startCursor !== 'string' ||
      startCursor.length === 0 ||
      startCursor.length > MAX_CURSOR_LENGTH
    ) {
      return null;
    }
    cursor = startCursor;
  }
  const events: PrMergeQueueTimelineEvent[] = [];
  for (const node of nodes) {
    const event = queueTimelineEvent(node);
    const previous: PrMergeQueueTimelineEvent | undefined =
      events[events.length - 1];
    if (
      !event ||
      (previous && Date.parse(event.createdAt) < Date.parse(previous.createdAt))
    ) {
      return null;
    }
    events.push(event);
  }
  return { filteredCount, startCursor: cursor, events };
}

function mergeQueueEstimate(
  entry: Record<string, unknown> | null,
): Pick<PrMergeQueueStatus, 'estimatedSecondsToMerge'> {
  const estimatedSecondsToMerge = readMergeQueueEstimatedSeconds(
    entry?.estimatedTimeToMerge,
  );
  return estimatedSecondsToMerge === null ? {} : { estimatedSecondsToMerge };
}

export function toMergeQueueStatus(
  pullRequest: Record<string, unknown>,
  observedAt: string,
): PrMergeQueueStatus | undefined {
  const required =
    typeof pullRequest.isMergeQueueEnabled === 'boolean'
      ? pullRequest.isMergeQueueEnabled
      : undefined;
  const entry = isRecord(pullRequest.mergeQueueEntry)
    ? pullRequest.mergeQueueEntry
    : null;
  const inQueue =
    entry !== null
      ? true
      : typeof pullRequest.isInMergeQueue === 'boolean'
        ? pullRequest.isInMergeQueue
        : undefined;
  if (required === undefined && inQueue === undefined) return undefined;
  return {
    ...(required !== undefined ? { required } : {}),
    ...(inQueue !== undefined ? { inQueue } : {}),
    ...(inQueue ? { position: positionOrNull(entry?.position) } : {}),
    ...(inQueue && entry !== null
      ? { phase: toPrMergeQueuePhase(entry.state) }
      : {}),
    ...(inQueue ? mergeQueueEstimate(entry) : {}),
    ...(inQueue ? { observedAt } : {}),
  };
}

export function toMergeQueueSnapshot(
  pullRequest: Record<string, unknown>,
  queueEventsFailed: boolean,
): PrMergeQueueSnapshot | undefined {
  if (
    typeof pullRequest.isMergeQueueEnabled !== 'boolean' ||
    typeof pullRequest.isInMergeQueue !== 'boolean' ||
    !(
      pullRequest.mergeQueueEntry === null ||
      isRecord(pullRequest.mergeQueueEntry)
    )
  ) {
    return undefined;
  }
  const page = queueEventsFailed
    ? null
    : parseQueueTimelinePage(pullRequest.queueEvents, QUEUE_EVENTS_PAGE_SIZE);
  return {
    required: pullRequest.isMergeQueueEnabled,
    membership: readPrMergeQueueMembership(pullRequest),
    history: page
      ? {
          status: 'complete',
          filteredCount: page.filteredCount,
          firstIndex: page.filteredCount - page.events.length,
          events: page.events,
        }
      : { status: 'unavailable' },
  };
}

export function salvageQueueEventsErrorData(
  error: unknown,
): Record<string, unknown> | null {
  return isRecord(error) &&
    Array.isArray(error.errors) &&
    hasOnlyQueueEventsErrors({ errors: error.errors }) &&
    isRecord(error.data)
    ? error.data
    : null;
}

export function readOpenPrPullRequest(
  data: unknown,
): Record<string, unknown> | null {
  const repository = isRecord(data) ? data.repository : null;
  const pullRequest = isRecord(repository) ? repository.pullRequest : null;
  return isRecord(pullRequest) ? pullRequest : null;
}

export interface OpenPrGraphQlProgress {
  unresolved: number;
  mergeQueue: PrMergeQueueStatus | undefined;
  mergeQueueSnapshot: PrMergeQueueSnapshot | undefined;
  queueHistoryFailed: boolean;
}

export type OpenPrGraphQlPageResult =
  | { done: true; state: OpenPrGraphQlState }
  | { done: false; progress: OpenPrGraphQlProgress; cursor: string | null };

export const initialOpenPrGraphQlProgress = (): OpenPrGraphQlProgress => ({
  unresolved: 0,
  mergeQueue: undefined,
  mergeQueueSnapshot: undefined,
  queueHistoryFailed: false,
});

export const unknownOpenPrGraphQlState = (
  progress: OpenPrGraphQlProgress,
): OpenPrGraphQlState => ({
  ...finishOpenPrGraphQlState(progress, true),
  incomplete: true,
});

export function finishOpenPrGraphQlState(
  progress: OpenPrGraphQlProgress,
  hasMorePages: boolean,
): OpenPrGraphQlState {
  return {
    unresolvedReviewThreadCount: hasMorePages ? undefined : progress.unresolved,
    mergeQueue: progress.mergeQueue,
    mergeQueueSnapshot: progress.mergeQueueSnapshot,
    ...(progress.queueHistoryFailed ? { incomplete: true as const } : {}),
  };
}

export function applyOpenPrGraphQlPage(
  progress: OpenPrGraphQlProgress,
  page: number,
  data: unknown,
  queueEventsFailed: boolean,
  observedAt: string,
): OpenPrGraphQlPageResult {
  const pullRequest = readOpenPrPullRequest(data);
  let next = progress;
  if (page === 0 && pullRequest) {
    next = {
      ...next,
      queueHistoryFailed: queueEventsFailed,
      mergeQueue: toMergeQueueStatus(pullRequest, observedAt),
      mergeQueueSnapshot: toMergeQueueSnapshot(pullRequest, queueEventsFailed),
    };
  }
  const threads = pullRequest?.reviewThreads;
  if (
    !isRecord(threads) ||
    !Array.isArray(threads.nodes) ||
    threads.nodes.length > REVIEW_THREADS_PAGE_SIZE ||
    !isRecord(threads.pageInfo) ||
    typeof threads.pageInfo.hasNextPage !== 'boolean' ||
    !threads.nodes.every(
      (node: unknown) => isRecord(node) && typeof node.isResolved === 'boolean',
    )
  ) {
    return { done: true, state: unknownOpenPrGraphQlState(next) };
  }
  const unresolved = threads.nodes.filter(
    (node: unknown) => isRecord(node) && node.isResolved === false,
  ).length;
  next = { ...next, unresolved: next.unresolved + unresolved };
  if (!threads.pageInfo.hasNextPage) {
    return { done: true, state: finishOpenPrGraphQlState(next, false) };
  }
  const { endCursor } = threads.pageInfo;
  if (typeof endCursor !== 'string' || !VALID_CURSOR.test(endCursor))
    return { done: true, state: unknownOpenPrGraphQlState(next) };
  return { done: false, progress: next, cursor: endCursor };
}

export function reusablePrGraphQlState(
  previous: RepoPrTrackingData,
): OpenPrGraphQlState {
  return {
    unresolvedReviewThreadCount: previous.status?.unresolvedReviewThreadCount,
    mergeQueue: previous.status?.mergeQueue,
    mergeQueueSnapshot: previous.snapshot?.mergeQueue,
  };
}
