import {
  describeStepCounts,
  type StepCount,
  type StepKind,
  type PlanWriteStatus,
} from './step-words';

export type CleanUnitRole = 'step' | 'silent' | 'break';

type StepMessagePart =
  | { readonly type: string; readonly toolName?: string }
  | { readonly kind: string; readonly data?: unknown };

function stepToolName(part: StepMessagePart): string | undefined {
  if ('type' in part) return part.toolName;
  const { data } = part;
  if (typeof data !== 'object' || data === null) return undefined;
  if ('toolName' in data && typeof data.toolName === 'string')
    return data.toolName;
  return 'name' in data && typeof data.name === 'string'
    ? data.name
    : undefined;
}

export function canGroupStepMessage(
  role: 'assistant' | 'system' | 'user',
  parts: readonly StepMessagePart[],
  text = '',
): boolean {
  if (role === 'assistant') return true;
  return (
    role === 'system' &&
    text.trim() === '' &&
    parts.length > 0 &&
    parts.every(
      (part) =>
        ('type' in part ? part.type : part.kind) === 'tool_use' &&
        stepToolName(part) !== 'ClaudeModelChange',
    )
  );
}

export type CleanRunSegment<T> =
  | { readonly kind: 'item'; readonly item: T }
  | {
      readonly kind: 'run';
      readonly key: string;
      readonly items: readonly T[];
    };

export function groupCleanSteps<T>(
  units: readonly T[],
  roleOf: (unit: T) => CleanUnitRole,
  keyOf: (unit: T) => string,
): CleanRunSegment<T>[] {
  const segments: CleanRunSegment<T>[] = [];
  let run: T[] = [];
  let hasStep = false;
  const flush = (): void => {
    const first = run[0];
    if (first !== undefined && hasStep) {
      segments.push({ kind: 'run', key: keyOf(first), items: run });
    } else {
      for (const item of run) segments.push({ kind: 'item', item });
    }
    run = [];
    hasStep = false;
  };
  for (const unit of units) {
    const role = roleOf(unit);
    if (role === 'break') {
      flush();
      segments.push({ kind: 'item', item: unit });
      continue;
    }
    run.push(unit);
    if (role === 'step') hasStep = true;
  }
  flush();
  return segments;
}

export interface CleanRunStep {
  readonly kind: StepKind;
  readonly failed?: boolean;
  readonly pending?: boolean;
  readonly blocked?: boolean;
  readonly interrupted?: boolean;
}

export function describeCleanRun(steps: readonly CleanRunStep[]): {
  label: string;
  failed: number;
  blocked: number;
  interrupted: number;
  thoughtsOnly: boolean;
  kind: StepKind | undefined;
} {
  const counts = new Map<StepKind | PlanWriteStatus, number>();
  let failed = 0;
  let blocked = 0;
  let interrupted = 0;
  let thoughtsOnly = true;
  for (const step of steps) {
    if (step.kind !== 'thinking') thoughtsOnly = false;
    if (step.blocked === true) {
      blocked += 1;
      continue;
    }
    const key =
      step.kind !== 'plan'
        ? step.kind
        : step.interrupted
          ? 'interrupted'
          : step.failed
            ? 'failed'
            : step.pending
              ? 'pending'
              : step.kind;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (step.interrupted === true) interrupted += 1;
    else if (step.failed === true) failed += 1;
  }
  if (counts.size > 1) counts.delete('thinking');
  const sentence = describeStepCounts(
    Array.from(counts, ([kind, count]): StepCount =>
      kind === 'pending' || kind === 'failed' || kind === 'interrupted'
        ? ['plan', count, kind]
        : [kind, count],
    ),
  );
  const first = counts.keys().next().value;
  return {
    label: sentence === '' && blocked > 0 ? 'No tools ran' : sentence,
    failed,
    blocked,
    interrupted,
    thoughtsOnly,
    kind:
      (first === 'pending' || first === 'failed' || first === 'interrupted'
        ? 'plan'
        : first) ?? steps[0]?.kind,
  };
}
