import {
  describeStepCounts,
  type StepCount,
  type StepKind,
  type PlanWriteStatus,
} from './step-words';

/**
 * The clean chat look groups a turn's work between two replies into one
 * line. Hosts flatten their transcript into units (a message, or a piece of
 * one) and say what each unit is:
 *
 * - `step`: agent work that folds into the run (a tool call, failed ones
 *   included, a thought, a helper agent, a question still being asked);
 * - `silent`: draws nothing (an empty thinking shell, a blank text block),
 *   so it joins whatever run it sits in without splitting it;
 * - `break`: something the person reads or acts on (a reply, an answered
 *   question, a plan, a visual, an app notice), which ends the run.
 *
 * Every run of steps becomes one segment, however short, so a turn reads
 * "reply, one line of work, reply" rather than a list of rows.
 */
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

/**
 * Codex also stores tool calls in system messages. Once results are paired,
 * a Claude model-change notice also looks like a call. Keep that notice
 * visible between runs. Each host still checks for interactive rows.
 */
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
      /** Stable while the run grows: the key of its first unit. */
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

/** One step of a run, as its line counts it. */
export interface CleanRunStep {
  readonly kind: StepKind;
  readonly failed?: boolean;
  /** No result has arrived; never claim a successful plan write. */
  readonly pending?: boolean;
  /** Stopped by an approval rule or the person before it ran. */
  readonly blocked?: boolean;
  /**
   * Cut off without a result (a restart, say). Exclusive with `failed`: an
   * interrupted step counts here, never as an error.
   */
  readonly interrupted?: boolean;
}

/**
 * A finished run's line: what it did, counted, kinds in the order they
 * first appear ("Ran 4 commands, read 2 files"), and how many steps failed,
 * were blocked or were interrupted, each step counted once. Thinking only shows when the run did nothing else
 * ("Thought").
 */
export function describeCleanRun(steps: readonly CleanRunStep[]): {
  label: string;
  failed: number;
  blocked: number;
  interrupted: number;
  /** A finished run of thoughts has no calls to group. */
  thoughtsOnly: boolean;
  /** The kind the line leads with: the first one its words name. */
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
  // The one phrase table the turn header's words use too.
  const sentence = describeStepCounts(
    Array.from(
      counts,
      ([kind, count]): StepCount =>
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
