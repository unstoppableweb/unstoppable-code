import {
  JOB_CYCLE_WARNING,
  JOB_MATRIX_NOTE,
  JOB_UNREADABLE_NOTE,
  numberCards,
  numberGroupJobs,
  PATHS_MISSING_INPUT,
  stepCardNotes,
  UNSUPPORTED_REASON,
  type WorkflowDesignerNode,
  type WorkflowDesignerTriggerCard,
  type WorkflowDesignerUnsupportedReason,
} from './WorkflowDesigner';
import { workflowStepDisplay, WORKFLOW_DESIGNER_ACTIONS } from './step-catalog';
import type {
  WorkflowCardDetail,
  WorkflowDesignerCardLines,
} from './step-card-lines';

export type DesignerOutlineRowKind =
  | 'trigger'
  | 'action'
  | 'step'
  | 'empty-job'
  | 'paths'
  | 'path'
  | 'parallel'
  | 'column'
  | 'unsupported'
  | 'group-job';
export type DesignerOutlineTarget =
  | {
      readonly type: 'step';
      readonly jobId: string;
      readonly stepIndex: number;
    }
  | { readonly type: 'job'; readonly jobId: string }
  | { readonly type: 'trigger' }
  | { readonly type: 'action' };
export interface DesignerOutlineRow {
  /** Stable, non-authored mark, safe for DOM attributes and collapse state. */
  readonly id: string;
  /** Selection key only: never rendered into the DOM. */
  readonly cardKey: string | null;
  /**
   * The stack node's own key, which survives edits that renumber `id`
   * (removing an earlier path or group). Collapse state is stored under it;
   * never rendered into the DOM.
   */
  readonly stateKey: string;
  readonly depth: number;
  readonly parentId: string | null;
  readonly kind: DesignerOutlineRowKind;
  readonly label: string;
  readonly typeLabel: string;
  readonly number: number | null;
  readonly detail?: WorkflowCardDetail;
  readonly warning?: string;
  /** "Only from …" when the step runs for some entries only, as on its card. */
  readonly entryNote?: string;
  /** Its card's "Only if" conditions (authored), job's first, as on Tree. */
  readonly conditions?: readonly string[];
  /** A group job's prerequisites by name (authored), as Tree's "After …". */
  readonly after?: readonly string[];
  /** A group job's other notes, as on its Tree header (matrix, unreadable). */
  readonly notes?: readonly string[];
  readonly target: DesignerOutlineTarget | null;
  readonly hasChildren: boolean;
  readonly unsupportedReason?: WorkflowDesignerUnsupportedReason;
}

/** Where focus should land when a view (re)mounts or the panel closes. A new object is a new request. */
export interface DesignerFocusRequest {
  /** The card key to focus first: the origin step (`step:<job>:<i>`), or a job (`job:<job>`). */
  readonly key: string;
  /** The job to fall back to when `key`'s row or card is gone or hidden. */
  readonly jobId?: string;
}

/** The ancestor rows of the row whose cardKey is `cardKey`, outermost first, excluding the row itself; empty if not found. */
export function designerOutlineTrail(
  rows: readonly DesignerOutlineRow[],
  cardKey: string,
): readonly DesignerOutlineRow[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const trail: DesignerOutlineRow[] = [];
  let parentId = rows.find((row) => row.cardKey === cardKey)?.parentId;
  while (parentId !== null && parentId !== undefined) {
    const parent = byId.get(parentId);
    if (!parent) break;
    trail.push(parent);
    parentId = parent.parentId;
  }
  return trail.reverse();
}

/** Pure pre-order projection of the canvas model; never interprets dependencies. */
export function designerOutlineRows(
  stack: { readonly nodes: readonly WorkflowDesignerNode[] },
  options?: {
    readonly trigger?: WorkflowDesignerTriggerCard;
    readonly cardLines?: ReadonlyMap<string, WorkflowDesignerCardLines>;
  },
): readonly DesignerOutlineRow[] {
  const numbers = numberCards(stack.nodes);
  const jobMarks = numberGroupJobs(stack.nodes);
  const rows: DesignerOutlineRow[] = [];
  let group = 0;
  let readOnlyJob = 0;
  const trigger = options?.trigger;
  if (trigger)
    rows.push({
      id: 'trigger',
      cardKey: null,
      stateKey: 'trigger',
      depth: 0,
      parentId: null,
      kind: 'trigger',
      label: trigger.title,
      typeLabel: 'Trigger',
      number: null,
      ...(trigger.detail !== undefined
        ? { detail: { text: trigger.detail, mono: false } }
        : {}),
      target: { type: 'trigger' },
      hasChildren: false,
    });
  function visit(
    nodes: readonly WorkflowDesignerNode[],
    depth: number,
    parentId: string | null,
  ): void {
    for (const node of nodes) {
      const base = { depth, parentId };
      if (
        node.kind === 'step' ||
        node.kind === 'empty-job' ||
        node.kind === 'action'
      ) {
        const number = numbers.get(node.key) ?? null;
        const display = node.kind === 'step' ? workflowStepDisplay(node) : null;
        const lines = options?.cardLines?.get(node.key);
        const fallback =
          node.kind === 'action' && node.detail !== undefined
            ? { text: node.detail, mono: false }
            : display?.actionId !== undefined
              ? { text: display.actionId, mono: true }
              : undefined;
        const detail = lines?.detail ?? fallback;
        const notes =
          node.kind === 'step'
            ? stepCardNotes(node, trigger?.stepEntries, trigger?.stepFilters)
            : undefined;
        const entryNote = notes?.entryNote;
        // An empty job's card shows its job's condition too.
        const conditions =
          node.kind === 'empty-job'
            ? node.jobCondition
              ? [node.jobCondition]
              : undefined
            : notes?.conditions.map((condition) => condition.text);
        rows.push({
          ...base,
          id: `card-${String(number)}`,
          cardKey: node.key,
          stateKey: node.key,
          kind: node.kind,
          number,
          label:
            node.kind === 'step'
              ? (display?.title ?? 'Step')
              : node.kind === 'action'
                ? node.title
                : node.name,
          typeLabel:
            node.kind === 'step'
              ? (display?.task ?? 'Step')
              : node.kind === 'action'
                ? WORKFLOW_DESIGNER_ACTIONS[node.action].label
                : 'Empty job',
          ...(detail !== undefined ? { detail } : {}),
          ...(lines?.warning !== undefined ? { warning: lines.warning } : {}),
          ...(entryNote !== undefined ? { entryNote } : {}),
          ...(conditions !== undefined && conditions.length > 0
            ? { conditions }
            : {}),
          target:
            node.kind === 'step'
              ? { type: 'step', jobId: node.jobId, stepIndex: node.stepIndex }
              : node.kind === 'empty-job'
                ? { type: 'job', jobId: node.jobId }
                : { type: 'action' },
          hasChildren: false,
        });
        continue;
      }
      const mark = ++group;
      const id = `${node.kind}-${String(mark)}`;
      if (node.kind === 'unsupported') {
        const jobs = node.layers.flat();
        rows.push({
          ...base,
          id,
          cardKey: null,
          stateKey: node.key,
          kind: 'unsupported',
          label:
            node.jobNames.length === 1
              ? (node.jobNames[0] ?? 'Job group')
              : `${String(node.jobNames.length)} jobs`,
          typeLabel: 'Job group',
          number: null,
          target: null,
          detail: { text: UNSUPPORTED_REASON[node.reason], mono: false },
          unsupportedReason: node.reason,
          ...(node.reason === 'invalid' ||
          node.reason === 'size' ||
          jobs.some((job) => !job.editable)
            ? { warning: UNSUPPORTED_REASON[node.reason] }
            : {}),
          hasChildren: jobs.length > 0,
        });
        for (const job of jobs) {
          // Uneditable jobs have no canvas settings mark: use a separate namespace.
          const jobId =
            jobMarks.get(`job:${job.jobId}`) ??
            `readonly-job-${String(++readOnlyJob)}`;
          rows.push({
            id: jobId,
            cardKey: `job:${job.jobId}`,
            stateKey: `job:${job.jobId}`,
            depth: depth + 1,
            parentId: id,
            kind: 'group-job',
            label: job.name,
            typeLabel: 'Job',
            number: null,
            target: job.editable ? { type: 'job', jobId: job.jobId } : null,
            ...(job.after.length > 0 ? { after: job.after } : {}),
            ...(job.condition !== undefined
              ? { conditions: [job.condition] }
              : {}),
            ...(job.cycle ? { warning: JOB_CYCLE_WARNING } : {}),
            ...(job.matrix || !job.editable
              ? {
                  notes: [
                    ...(job.matrix ? [JOB_MATRIX_NOTE] : []),
                    ...(!job.editable ? [JOB_UNREADABLE_NOTE] : []),
                  ],
                }
              : {}),
            hasChildren: job.nodes.length > 0,
          });
          visit(job.nodes, depth + 2, jobId);
        }
      } else {
        const children = node.kind === 'parallel' ? node.columns : node.paths;
        const label = node.kind === 'parallel' ? 'Run together' : 'Paths';
        rows.push({
          ...base,
          id,
          cardKey: null,
          stateKey: node.key,
          kind: node.kind,
          label,
          typeLabel: label,
          number: null,
          target: null,
          // The same words as the canvas's split warning.
          ...(node.kind === 'paths' && node.missingInput
            ? { warning: PATHS_MISSING_INPUT }
            : {}),
          hasChildren: children.length > 0,
        });
        children.forEach((child, index) => {
          const kind = node.kind === 'parallel' ? 'column' : 'path';
          const childId = `${kind}-${String(mark)}-${String(index + 1)}`;
          rows.push({
            id: childId,
            cardKey: null,
            stateKey: child.key,
            depth: depth + 1,
            parentId: id,
            kind,
            label: child.label,
            typeLabel: kind === 'column' ? 'Column' : 'Path',
            number: null,
            target: null,
            hasChildren: child.nodes.length > 0,
          });
          visit(child.nodes, depth + 2, childId);
        });
      }
    }
  }
  visit(stack.nodes, 0, null);
  return rows;
}
