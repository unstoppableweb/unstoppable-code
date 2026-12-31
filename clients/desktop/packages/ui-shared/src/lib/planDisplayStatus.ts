export type PlanDisplayStatusKind =
  | 'pending'
  | 'approved'
  | 'dismissed'
  | 'implementing'
  | 'implemented'
  | 'unknown';

export type PlanExecutionOutcome =
  | 'active'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface PlanExecutionEvidence {
  readonly kind: 'pipeline' | 'chat';
  readonly id: string;
  readonly outcome: PlanExecutionOutcome;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly revisionNumber?: number;
}

export interface PlanDisplayStatusInput {
  readonly reviewStatus: string | undefined;
  readonly currentRevisionNumber?: number;
  readonly currentRevisionCreatedAt?: string;
  readonly evidence?: readonly PlanExecutionEvidence[];
}

export interface PlanDisplayStatus {
  readonly kind: PlanDisplayStatusKind;
  readonly label: string;
  readonly selected?: PlanExecutionEvidence;
  readonly latestUnsuccessful?: PlanExecutionEvidence;
  readonly executeEmphasis: 'primary' | 'secondary';
  readonly primaryAction: 'execute' | 'open';
}

const STORED_LABELS = {
  pending: 'Pending',
  approved: 'Approved',
  dismissed: 'Dismissed',
} as const;

const EXECUTION_LABELS = {
  implementing: {
    chat: 'Implementing in chat',
    pipeline: 'Implementing in workflow',
  },
  implemented: {
    chat: 'Finished in chat',
    pipeline: 'Implemented in workflow',
  },
} as const;

const OUTCOME_PRIORITY: Record<PlanExecutionOutcome, number> = {
  active: 0,
  succeeded: 1,
  cancelled: 2,
  failed: 3,
};

function sentenceCase(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

function timeOf(value: string | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function compareAttempts(
  left: { evidence: PlanExecutionEvidence; time: number },
  right: { evidence: PlanExecutionEvidence; time: number },
): number {
  if (left.time !== right.time) return right.time - left.time;
  const leftKey = `${left.evidence.kind}:${left.evidence.id}`;
  const rightKey = `${right.evidence.kind}:${right.evidence.id}`;
  if (leftKey === rightKey) return 0;
  return leftKey < rightKey ? 1 : -1;
}

function relevantAttempts(
  input: PlanDisplayStatusInput,
): PlanExecutionEvidence[] {
  const revisionTime = timeOf(input.currentRevisionCreatedAt);
  const byId = new Map<
    string,
    { evidence: PlanExecutionEvidence; time: number }
  >();
  for (const evidence of input.evidence ?? []) {
    if (
      evidence.revisionNumber !== undefined &&
      input.currentRevisionNumber !== undefined &&
      evidence.revisionNumber !== input.currentRevisionNumber
    ) {
      continue;
    }
    const time = timeOf(evidence.startedAt);
    if (time === null) continue;
    if (
      input.currentRevisionNumber !== undefined &&
      revisionTime === null &&
      evidence.revisionNumber !== input.currentRevisionNumber
    )
      continue;
    if (revisionTime !== null && time < revisionTime) continue;
    const key = `${evidence.kind}:${evidence.id}`;
    const existing = byId.get(key);
    if (
      !existing ||
      time > existing.time ||
      (time === existing.time &&
        OUTCOME_PRIORITY[evidence.outcome] >
          OUTCOME_PRIORITY[existing.evidence.outcome])
    ) {
      byId.set(key, { evidence, time });
    }
  }
  return [...byId.values()]
    .sort(compareAttempts)
    .map((entry) => entry.evidence);
}

export function resolvePlanDisplayStatus(
  input: PlanDisplayStatusInput,
): PlanDisplayStatus {
  const review = input.reviewStatus;
  if (review === 'pending') {
    return {
      kind: 'pending',
      label: STORED_LABELS.pending,
      executeEmphasis: 'primary',
      primaryAction: 'execute',
    };
  }
  if (review === 'dismissed') {
    return {
      kind: 'dismissed',
      label: STORED_LABELS.dismissed,
      executeEmphasis: 'secondary',
      primaryAction: 'execute',
    };
  }
  if (review !== 'approved') {
    return {
      kind: 'unknown',
      label: review ? sentenceCase(review) : '',
      executeEmphasis: 'primary',
      primaryAction: 'execute',
    };
  }

  const attempts = relevantAttempts(input);
  const latest = attempts[0];
  const latestUnsuccessful =
    latest && (latest.outcome === 'failed' || latest.outcome === 'cancelled')
      ? latest
      : undefined;
  const active = attempts.find((attempt) => attempt.outcome === 'active');
  if (active) {
    return {
      kind: 'implementing',
      label: EXECUTION_LABELS.implementing[active.kind],
      selected: active,
      ...(latestUnsuccessful ? { latestUnsuccessful } : {}),
      executeEmphasis: 'secondary',
      primaryAction: 'open',
    };
  }
  const succeeded = attempts.find((attempt) => attempt.outcome === 'succeeded');
  if (succeeded) {
    return {
      kind: 'implemented',
      label: EXECUTION_LABELS.implemented[succeeded.kind],
      selected: succeeded,
      ...(latestUnsuccessful ? { latestUnsuccessful } : {}),
      executeEmphasis: 'secondary',
      primaryAction: 'open',
    };
  }
  return {
    kind: 'approved',
    label: STORED_LABELS.approved,
    ...(latestUnsuccessful ? { latestUnsuccessful } : {}),
    executeEmphasis: 'secondary',
    primaryAction: 'execute',
  };
}
