import type {
  CodeGraphBuildDiagnosticDetail,
  SessionDiagnosticRecord,
} from '../observability/service';

const FIRST_GRAPH_REQUEST_LIMIT = 256;
const MAX_DIAGNOSTIC_DURATION_MS = 24 * 60 * 60 * 1000;
const firstGraphRequests = new Map<string, number>();

export function noteCodeGraphFirstRequest(
  key: string,
  requestedAt: number,
): void {
  if (firstGraphRequests.has(key)) return;
  if (firstGraphRequests.size >= FIRST_GRAPH_REQUEST_LIMIT) {
    const oldest = firstGraphRequests.keys().next();
    if (!oldest.done) firstGraphRequests.delete(oldest.value);
  }
  firstGraphRequests.set(key, requestedAt);
}

export function codeGraphFirstRequestedAt(key: string): number | undefined {
  return firstGraphRequests.get(key);
}

export function clearCodeGraphFirstRequest(key: string): void {
  firstGraphRequests.delete(key);
}

function boundedDuration(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.round(value * 10) / 10, MAX_DIAGNOSTIC_DURATION_MS);
}

function safeAttemptId(value: string | undefined): string | undefined {
  if (
    value === undefined ||
    value.length === 0 ||
    value.length > 64 ||
    !/^[a-zA-Z0-9_-]+$/.test(value)
  ) {
    return undefined;
  }
  return value;
}

export function recordCodeGraphBuildDiagnostic(input: {
  projectId: string;
  worktreeId: string;
  detail: CodeGraphBuildDiagnosticDetail;
}): void {
  const safeAttempt = safeAttemptId(input.detail.attemptId);
  const safeQueueWait =
    input.detail.queueWaitMs === undefined
      ? undefined
      : boundedDuration(input.detail.queueWaitMs);
  const { attemptId, queueWaitMs, ...detail } = input.detail;
  void attemptId;
  void queueWaitMs;
  const record: SessionDiagnosticRecord = {
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'code_graph_build',
    sessionKey:
      input.worktreeId === ''
        ? `${input.projectId}/`
        : `${input.projectId}/${input.worktreeId}/`,
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: '',
    providerType: 'unknown',
    codeGraphBuild: {
      ...detail,
      ...(safeAttempt === undefined ? {} : { attemptId: safeAttempt }),
      ...(safeQueueWait === undefined ? {} : { queueWaitMs: safeQueueWait }),
    },
  };
  void import('../observability')
    .then(({ peekObservabilityService }) =>
      peekObservabilityService()?.recordSessionDiagnostic(record),
    )
    .catch(() => undefined);
}
