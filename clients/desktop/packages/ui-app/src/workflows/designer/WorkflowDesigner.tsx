'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  Button,
  ControlButton,
  DetailMoreMenu,
  Disclosure,
  Divider,
  EmptyState,
  Notice,
  Surface,
  Tooltip,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  ChevronDownMediumIcon,
  ChevronTopMediumIcon,
  PipelineIcon,
  PlayIcon,
  PlusIcon,
  SplitIcon,
  TrashIcon,
  WarningIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_DESIGNER_ACTIONS,
  workflowStepDisplay,
  type WorkflowDesignerActionKind,
  type WorkflowStepChoice,
} from './step-catalog';
import { WorkflowStepPicker } from './WorkflowStepPicker';
import type { WorkflowDesignerEntry } from './WorkflowTriggerPanel';
import type { WorkflowDesignerCardLines } from './step-card-lines';
import type { DesignerFocusRequest } from './designer-outline';
import { useBotsOn } from '../use-bots-on';

export interface WorkflowDesignerStepCard {
  readonly kind: 'step';
  readonly key: string;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly id?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly script: boolean;
  readonly condition?: string;
  readonly jobCondition?: string;
  readonly split?: true;
}

export interface WorkflowDesignerEmptyJob {
  readonly kind: 'empty-job';
  readonly key: string;
  readonly jobId: string;
  readonly name: string;
  readonly jobCondition?: string;
}

export interface WorkflowDesignerColumn {
  readonly key: string;
  readonly label: string;
  readonly jobIds: readonly string[];
  readonly nodes: readonly WorkflowDesignerNode[];
}

export interface WorkflowDesignerParallel {
  readonly kind: 'parallel';
  readonly key: string;
  readonly columns: readonly WorkflowDesignerColumn[];
}

export interface WorkflowDesignerPath {
  readonly key: string;
  readonly label: string;
  readonly jobId: string;
  readonly nodes: readonly WorkflowDesignerNode[];
}

export interface WorkflowDesignerPaths {
  readonly kind: 'paths';
  readonly key: string;
  readonly jobId: string;
  readonly routerStepIndex: number;
  readonly paths: readonly WorkflowDesignerPath[];
  readonly missingInput: boolean;
}

export type WorkflowDesignerUnsupportedReason =
  | 'matrix'
  | 'condition'
  | 'graph'
  | 'invalid'
  | 'size';

export interface WorkflowDesignerGroupJob {
  readonly jobId: string;
  readonly editable: boolean;
  readonly name: string;
  readonly after: readonly string[];
  readonly condition?: string;
  readonly cycle?: true;
  readonly matrix?: true;
  readonly unreadableSteps?: true;
  readonly nodes: readonly (
    | WorkflowDesignerStepCard
    | WorkflowDesignerEmptyJob
  )[];
}

export interface WorkflowDesignerUnsupported {
  readonly kind: 'unsupported';
  readonly key: string;
  readonly jobIds: readonly string[];
  readonly jobNames: readonly string[];
  readonly reason: WorkflowDesignerUnsupportedReason;
  readonly layers: readonly (readonly WorkflowDesignerGroupJob[])[];
}

export interface WorkflowDesignerAction {
  readonly kind: 'action';
  readonly key: string;
  readonly action: WorkflowDesignerActionKind;
  readonly title: string;
  readonly detail?: string;
  readonly selected: boolean;
  readonly onSelect?: () => void;
  readonly link?: {
    readonly label: string;
    readonly onOpen: () => void;
  };
  readonly addBlockedReason?: string;
}

export type WorkflowDesignerNode =
  | WorkflowDesignerAction
  | WorkflowDesignerStepCard
  | WorkflowDesignerEmptyJob
  | WorkflowDesignerParallel
  | WorkflowDesignerPaths
  | WorkflowDesignerUnsupported;

export type WorkflowDesignerSelection =
  | { readonly type: 'none' }
  | { readonly type: 'job'; readonly jobId: string }
  | {
      readonly type: 'step';
      readonly jobId: string;
      readonly stepIndex: number;
    };

export interface WorkflowDesignerTriggerCard {
  readonly title: string;
  readonly detail?: string;
  readonly selected: boolean;
  readonly onSelect?: () => void;
  readonly onDismiss: () => void;
  readonly stepEntries: ReadonlyMap<string, WorkflowDesignerEntry>;
  readonly stepFilters?: ReadonlyMap<string, WorkflowDesignerStepFilter>;
}

export interface WorkflowDesignerStepFilter {
  readonly entries: readonly WorkflowDesignerEntry[];
  readonly rest?: string;
}

export interface WorkflowDesignerProps {
  readonly stack: { readonly nodes: readonly WorkflowDesignerNode[] };
  readonly selection: WorkflowDesignerSelection;
  readonly focusRequest?: DesignerFocusRequest | null;
  readonly onSelectStep?: (jobId: string, stepIndex: number) => void;
  readonly onSelectJob?: (jobId: string) => void;
  readonly onClearSelection: () => void;
  readonly onEditInYaml?: () => void;
  readonly editing?: WorkflowDesignerEditing;
  readonly notice?: {
    readonly message: string;
    readonly onDismiss: () => void;
  };
  readonly trigger?: WorkflowDesignerTriggerCard;
  readonly cardLines?: ReadonlyMap<string, WorkflowDesignerCardLines>;
}

export interface WorkflowDesignerEditing {
  readonly onInsertStep: (
    jobId: string,
    index: number,
    choice: WorkflowStepChoice,
  ) => void;
  readonly onRemoveStep: (jobId: string, stepIndex: number) => void;
  readonly onMoveStep: (jobId: string, from: number, to: number) => void;
  readonly onAddFirstStep: (choice: WorkflowStepChoice) => void;
  readonly splittableJobs?: ReadonlySet<string>;
  readonly onAddPath: (jobId: string) => void;
  readonly onRemovePath: (jobId: string, pathJobId: string) => void;
  readonly onRemoveSplit: (jobId: string, keepPathJobId?: string) => void;
}

export const UNSUPPORTED_REASON: Readonly<
  Record<WorkflowDesignerUnsupportedReason, string>
> = {
  matrix: 'Runs once for each matrix combination.',
  condition: 'Runs only when its condition is met.',
  graph: 'Each job runs once the jobs it waits for have finished.',
  invalid: 'Has a dependency or action the Designer can’t read.',
  size: 'Has too many jobs for the Designer to show.',
};

const BROKEN: ReadonlySet<WorkflowDesignerUnsupportedReason> = new Set([
  'invalid',
  'size',
]);

const COLLAPSE_GROUP_AFTER = 3;

const CARD_SELECTOR = '[data-workflow-card]';
const CARD_MENU_SELECTOR = '[data-testid="workflow-designer-card-more"]';
const TRIGGER_CARD = 'trigger';

function cardKeyOf(selection: WorkflowDesignerSelection): string | null {
  if (selection.type === 'step')
    return `step:${selection.jobId}:${String(selection.stepIndex)}`;
  if (selection.type === 'job') return `job:${selection.jobId}`;
  return null;
}

function containsKey(
  nodes: readonly WorkflowDesignerNode[],
  key: string | null,
): boolean {
  return nodes.some((node) =>
    node.kind === 'parallel'
      ? node.columns.some((column) => containsKey(column.nodes, key))
      : node.kind === 'paths'
        ? node.paths.some((path) => containsKey(path.nodes, key))
        : node.kind === 'unsupported'
          ? node.layers.some((layer) =>
              layer.some(
                (job) =>
                  `job:${job.jobId}` === key || containsKey(job.nodes, key),
              ),
            )
          : node.key === key ||
            (node.kind === 'step' && `job:${node.jobId}` === key),
  );
}

export function numberCards(
  nodes: readonly WorkflowDesignerNode[],
  numbers: Map<string, number> = new Map(),
): Map<string, number> {
  for (const node of nodes) {
    if (
      node.kind === 'step' ||
      node.kind === 'empty-job' ||
      node.kind === 'action'
    ) {
      numbers.set(node.key, numbers.size + 1);
    } else if (node.kind === 'parallel') {
      for (const column of node.columns) numberCards(column.nodes, numbers);
    } else if (node.kind === 'paths') {
      for (const path of node.paths) numberCards(path.nodes, numbers);
    } else if (node.kind === 'unsupported') {
      for (const layer of node.layers)
        for (const job of layer) numberCards(job.nodes, numbers);
    }
  }
  return numbers;
}

export function numberGroupJobs(
  nodes: readonly WorkflowDesignerNode[],
  marks: Map<string, string> = new Map(),
): Map<string, string> {
  for (const node of nodes) {
    if (node.kind === 'unsupported') {
      for (const layer of node.layers)
        for (const job of layer)
          if (job.editable)
            marks.set(`job:${job.jobId}`, `job-${String(marks.size + 1)}`);
    } else if (node.kind === 'parallel') {
      for (const column of node.columns) numberGroupJobs(column.nodes, marks);
    }
  }
  return marks;
}

function countJobSteps(
  nodes: readonly WorkflowDesignerNode[],
  counts: Map<string, number> = new Map(),
): Map<string, number> {
  for (const node of nodes) {
    if (node.kind === 'step')
      counts.set(
        node.jobId,
        Math.max(counts.get(node.jobId) ?? 0, node.stepIndex + 1),
      );
    else if (node.kind === 'parallel')
      for (const column of node.columns) countJobSteps(column.nodes, counts);
    else if (node.kind === 'paths')
      for (const path of node.paths) countJobSteps(path.nodes, counts);
    else if (node.kind === 'unsupported')
      for (const layer of node.layers)
        for (const job of layer) countJobSteps(job.nodes, counts);
  }
  return counts;
}

function InsertStepButton({
  label,
  onChoose,
  offerSplit = false,
}: {
  readonly label: string;
  readonly onChoose: (choice: WorkflowStepChoice) => void;
  readonly offerSplit?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <span ref={anchorRef} className="inline-flex">
      <Tooltip label="Add a step">
        <Button
          ref={triggerRef}
          variant="ghost"
          size="compact"
          iconOnly
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          data-testid="workflow-designer-insert"
          onClick={() => setOpen((current) => !current)}
        >
          <PlusIcon size="sm" aria-hidden="true" />
        </Button>
      </Tooltip>
      <WorkflowStepPicker
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        open={open}
        onOpenChange={setOpen}
        onChoose={onChoose}
        offerSplit={offerSplit}
      />
    </span>
  );
}

function Connector(): JSX.Element {
  return (
    <span aria-hidden="true" className="flex h-4 shrink-0 justify-center">
      <Divider orientation="vertical" />
    </span>
  );
}

export interface CardCondition {
  readonly source: 'job' | 'step';
  readonly text: string;
}

export const JOB_CYCLE_WARNING = 'Its needs lead back to it, so it never runs.';
export const JOB_MATRIX_NOTE = 'Runs once for each matrix combination';
export const JOB_UNREADABLE_NOTE =
  'Its steps can’t be read here. Fix them in YAML.';

export function stepCardNotes(
  node: WorkflowDesignerStepCard,
  stepEntries: ReadonlyMap<string, WorkflowDesignerEntry> | undefined,
  stepFilters: ReadonlyMap<string, WorkflowDesignerStepFilter> | undefined,
): {
  readonly conditions: readonly CardCondition[];
  readonly entryNote?: string;
} {
  const conditions: CardCondition[] = [];
  if (node.jobCondition !== undefined)
    conditions.push({ source: 'job', text: node.jobCondition });
  const entry = stepEntries?.get(node.key);
  const filter = stepFilters?.get(node.key);
  const entryNote =
    entry !== undefined
      ? formatEntryNote([entry])
      : filter !== undefined
        ? formatEntryNote(filter.entries)
        : undefined;
  if (node.condition !== undefined) {
    if (entry === undefined && filter === undefined)
      conditions.push({ source: 'step', text: node.condition });
    else if (filter?.rest !== undefined)
      conditions.push({ source: 'step', text: filter.rest });
  }
  return entryNote === undefined ? { conditions } : { conditions, entryNote };
}

export function ConditionLine({
  text,
  wrap = false,
}: {
  readonly text: string;
  readonly wrap?: boolean;
}): JSX.Element {
  return (
    <span
      className={`text-xs fg-tertiary ${wrap ? 'whitespace-pre-wrap break-words' : 'truncate'}`}
    >
      Only if <code className={`font-mono ${REPLAY_BLOCK_CLASS}`}>{text}</code>
    </span>
  );
}

function StackCard({
  number,
  task,
  title,
  detail,
  detailFont = 'mono',
  conditions,
  entryNote,
  warning,
  icon,
  selected,
  onSelect,
}: {
  readonly number: number;
  readonly task: string;
  readonly title: string;
  readonly detail?: string;
  readonly warning?: string;
  readonly detailFont?: 'mono' | 'sans';
  readonly conditions: readonly CardCondition[];
  readonly entryNote?: string;
  readonly icon: ReactNode;
  readonly selected: boolean;
  readonly onSelect?: () => void;
}): JSX.Element {
  return (
    <ControlButton
      presentation="capability-trigger"
      appearance={{ layout: 'inline', selected }}
      aria-current={selected ? 'true' : undefined}
      data-workflow-card={String(number)}
      data-testid="workflow-designer-card"
      disabled={onSelect === undefined}
      {...(onSelect ? { onClick: onSelect } : {})}
    >
      <Surface as="span" variant="workflow-icon">
        {icon}
      </Surface>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-xs fg-tertiary">
          {number}. {task}
        </span>
        <span
          className={`truncate text-s font-medium fg-primary ${REPLAY_BLOCK_CLASS}`}
        >
          {title}
        </span>
        {detail ? (
          <span
            className={`truncate text-xs fg-secondary ${detailFont === 'mono' ? 'font-mono ' : ''}${REPLAY_BLOCK_CLASS}`}
          >
            {detail}
          </span>
        ) : null}
        {conditions.map((condition) => (
          <ConditionLine key={condition.source} text={condition.text} />
        ))}
        {entryNote !== undefined ? (
          <span className="truncate text-xs fg-tertiary">{entryNote}</span>
        ) : null}
        {warning !== undefined ? (
          <span
            className="inline-flex min-w-0 items-center gap-1 text-xs fg-warning"
            data-testid="workflow-designer-card-warning"
          >
            <WarningIcon size="sm" aria-hidden="true" className="shrink-0" />
            <span className={`truncate ${REPLAY_BLOCK_CLASS}`}>{warning}</span>
          </span>
        ) : null}
      </span>
    </ControlButton>
  );
}

function TriggerCard({
  trigger,
}: {
  readonly trigger: WorkflowDesignerTriggerCard;
}): JSX.Element {
  return (
    <ControlButton
      presentation="capability-trigger"
      appearance={{ layout: 'inline', selected: trigger.selected }}
      aria-current={trigger.selected ? 'true' : undefined}
      data-workflow-card={TRIGGER_CARD}
      data-testid="workflow-designer-trigger"
      disabled={trigger.onSelect === undefined}
      {...(trigger.onSelect ? { onClick: trigger.onSelect } : {})}
    >
      <Surface as="span" variant="workflow-icon">
        <PlayIcon size="sm" aria-hidden="true" />
      </Surface>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-xs fg-tertiary">Trigger</span>
        <span className="truncate text-s font-medium fg-primary">
          {trigger.title}
        </span>
        {trigger.detail ? (
          <span className="truncate text-xs fg-secondary">
            {trigger.detail}
          </span>
        ) : null}
      </span>
    </ControlButton>
  );
}

function BlockedInsert({ reason }: { readonly reason: string }): JSX.Element {
  const reasonId = useId();
  return (
    <span className="flex flex-col items-center gap-1">
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        disabled
        aria-label="Add a step"
        aria-describedby={reasonId}
        data-testid="workflow-designer-insert-blocked"
      >
        <PlusIcon size="sm" aria-hidden="true" />
      </Button>
      <span
        id={reasonId}
        className="w-64 max-w-full text-center text-xs fg-tertiary"
        data-testid="workflow-designer-insert-blocked-reason"
      >
        {reason}
      </span>
    </span>
  );
}

function ActionCard({
  node,
  number,
}: {
  readonly node: WorkflowDesignerAction;
  readonly number: number;
}): JSX.Element {
  const known = WORKFLOW_DESIGNER_ACTIONS[node.action];
  const Icon = known.icon;
  return (
    <span className="flex w-full flex-col items-start gap-1">
      <StackCard
        number={number}
        task={known.label}
        title={node.title}
        {...(node.detail !== undefined ? { detail: node.detail } : {})}
        detailFont="sans"
        conditions={[]}
        icon={<Icon size="sm" aria-hidden="true" />}
        selected={node.selected}
        {...(node.onSelect ? { onSelect: node.onSelect } : {})}
      />
      {node.link ? (
        <Button
          variant="ghost"
          size="compact"
          data-testid="workflow-designer-action-link"
          onClick={node.link.onOpen}
        >
          {node.link.label}
        </Button>
      ) : null}
    </span>
  );
}

function GroupJobColumn({
  job,
  context,
}: {
  readonly job: WorkflowDesignerGroupJob;
  readonly context: RenderContext;
}): JSX.Element {
  const onSelectJob = job.editable ? context.onSelectJob : undefined;
  const selected = context.selectedKey === `job:${job.jobId}`;
  const columnContext: RenderContext = job.editable
    ? { ...context, nested: true }
    : {
        nested: true,
        botsOn: context.botsOn,
        numbers: context.numbers,
        jobMarks: context.jobMarks,
        selectedKey: context.selectedKey,
        onClearSelection: context.onClearSelection,
        jobSteps: context.jobSteps,
        root: context.root,
        stepEntries: context.stepEntries,
        stepFilters: context.stepFilters,
        cardLines: context.cardLines,
      };
  return (
    <div
      className="flex w-64 min-w-0 max-w-full flex-col items-center"
      data-testid="workflow-designer-group-job"
    >
      <span className="flex w-full flex-col gap-0.5 px-1 pb-1">
        {onSelectJob ? (
          <ControlButton
            presentation="capability-trigger"
            appearance={{ layout: 'inline', selected }}
            aria-current={selected ? 'true' : undefined}
            data-workflow-card={context.jobMarks.get(`job:${job.jobId}`)}
            data-testid="workflow-designer-group-job-settings"
            onClick={() => onSelectJob(job.jobId)}
          >
            <span
              className={`truncate text-xs font-medium fg-secondary ${REPLAY_BLOCK_CLASS}`}
            >
              {job.name}
            </span>
          </ControlButton>
        ) : (
          <span
            className={`truncate text-xs font-medium fg-secondary ${REPLAY_BLOCK_CLASS}`}
          >
            {job.name}
          </span>
        )}
        {job.after.length > 0 ? (
          <span
            className={`break-words text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
          >
            After {job.after.join(', ')}
          </span>
        ) : null}
        {job.condition !== undefined ? (
          <ConditionLine text={job.condition} wrap />
        ) : null}
        {job.cycle ? (
          <span className="text-xs fg-attention">{JOB_CYCLE_WARNING}</span>
        ) : null}
        {job.matrix ? (
          <span className="text-xs fg-tertiary">{JOB_MATRIX_NOTE}</span>
        ) : null}
        {!job.editable ? (
          <span className="text-xs fg-tertiary">{JOB_UNREADABLE_NOTE}</span>
        ) : null}
      </span>
      <StackNodes nodes={job.nodes} context={columnContext} />
    </div>
  );
}

function UnsupportedGroup({
  node,
  context,
}: {
  readonly node: WorkflowDesignerUnsupported;
  readonly context: RenderContext;
}): JSX.Element {
  const count = node.jobNames.length;
  const shown = node.layers.length > 0;
  const broken =
    BROKEN.has(node.reason) ||
    node.layers.some((layer) => layer.some((job) => !job.editable));
  const Icon = broken ? WarningIcon : PipelineIcon;
  return (
    <Surface
      variant="dashed"
      padding="compact"
      className="w-full"
      data-testid="workflow-designer-unsupported"
    >
      <div className="flex flex-col gap-2">
        <span className="flex items-center gap-2 text-s font-medium fg-primary">
          <Icon size="sm" aria-hidden="true" />
          {count === 1 ? (
            <span className={REPLAY_BLOCK_CLASS}>{node.jobNames[0]}</span>
          ) : (
            `${String(count)} jobs`
          )}
        </span>
        <span className="text-xs fg-secondary">
          {UNSUPPORTED_REASON[node.reason]}
        </span>
        {!shown && count > 1 ? (
          <span
            className={`line-clamp-2 text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
          >
            {node.jobNames.join(', ')}
          </span>
        ) : null}
        {broken && context.onEditInYaml ? (
          <span>
            <Button
              variant="secondary"
              size="compact"
              onClick={context.onEditInYaml}
            >
              Edit in YAML
            </Button>
          </span>
        ) : null}
        {shown ? (
          <div className="flex w-full flex-col items-center pt-2">
            {node.layers.map((layer, index) => (
              <div
                key={layer.map((job) => job.jobId).join(',')}
                className="flex w-full flex-col items-center gap-2"
                data-testid="workflow-designer-group-layer"
              >
                {index > 0 ? <Connector /> : null}
                {layer.length > 1 ? (
                  <span className="flex items-center gap-1.5 text-xs fg-tertiary">
                    <PipelineIcon size="sm" aria-hidden="true" />
                    Run at the same time
                  </span>
                ) : null}
                <div className="flex w-full flex-wrap items-start justify-center gap-4">
                  {layer.map((job) => (
                    <GroupJobColumn
                      key={job.jobId}
                      job={job}
                      context={context}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Surface>
  );
}

const NO_CARD_LINES: ReadonlyMap<string, WorkflowDesignerCardLines> = new Map();

interface RenderContext {
  readonly botsOn: boolean;
  readonly nested: boolean;
  readonly numbers: ReadonlyMap<string, number>;
  readonly jobMarks: ReadonlyMap<string, string>;
  readonly selectedKey: string | null;
  readonly onSelectStep?: (jobId: string, stepIndex: number) => void;
  readonly onSelectJob?: (jobId: string) => void;
  readonly onClearSelection: () => void;
  readonly onEditInYaml?: () => void;
  readonly editing?: WorkflowDesignerEditing;
  readonly jobSteps: ReadonlyMap<string, number>;
  readonly root: readonly WorkflowDesignerNode[];
  readonly stepEntries: ReadonlyMap<string, WorkflowDesignerEntry>;
  readonly stepFilters: ReadonlyMap<string, WorkflowDesignerStepFilter>;
  readonly cardLines: ReadonlyMap<string, WorkflowDesignerCardLines>;
}

export const PATHS_MISSING_INPUT =
  'Choose what the split decides on in its step.';

const ENTRY_NOUN: Readonly<Record<WorkflowDesignerEntry, string>> = {
  run: 'a run',
  'approved-plan': 'an approved plan',
  'new-task': 'a new task',
};

function formatEntryNote(
  entries: readonly WorkflowDesignerEntry[],
): string | undefined {
  const [first, second] = entries;
  if (first === undefined) return undefined;
  if (second === undefined) return `Only from ${ENTRY_NOUN[first]}`;
  return `Only from ${ENTRY_NOUN[first]} or ${ENTRY_NOUN[second]}`;
}

function insertionAfter(
  node: WorkflowDesignerNode,
): { readonly jobId: string; readonly index: number } | null {
  if (node.kind === 'step')
    return { jobId: node.jobId, index: node.stepIndex + 1 };
  if (node.kind === 'empty-job') return { jobId: node.jobId, index: 0 };
  return null;
}

function Columns({
  heading,
  icon,
  columns,
  context,
}: {
  readonly heading: string;
  readonly icon: ReactNode;
  readonly columns: readonly WorkflowDesignerColumn[];
  readonly context: RenderContext;
}): JSX.Element {
  const containsSelected =
    context.selectedKey !== null &&
    columns.some((column) => containsKey(column.nodes, context.selectedKey));
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (containsSelected) setOpen(true);
  }, [containsSelected]);
  const body = (
    <div className="flex items-start gap-4">
      {columns.map((column) => (
        <div
          key={column.key}
          className="flex w-64 min-w-48 shrink flex-col items-center"
          data-testid="workflow-designer-column"
        >
          <span className="w-full truncate px-1 pb-1 text-xs font-medium fg-secondary">
            <span className={REPLAY_BLOCK_CLASS}>{column.label}</span>
          </span>
          <StackNodes
            nodes={column.nodes}
            context={{ ...context, nested: true }}
          />
        </div>
      ))}
    </div>
  );
  return (
    <div className="flex max-w-full flex-col items-center gap-2">
      <span className="flex items-center gap-1.5 text-xs fg-tertiary">
        {icon}
        {heading}
      </span>
      <div className="max-w-full overflow-x-auto focus-rings-inset">
        {columns.length > COLLAPSE_GROUP_AFTER ? (
          <Disclosure
            dataTestId="workflow-designer-group"
            label={`${String(columns.length)} jobs`}
            hint={
              <span className={REPLAY_BLOCK_CLASS}>
                {columns.map((column) => column.label).join(', ')}
              </span>
            }
            open={open || containsSelected}
            onOpenChange={(next) => {
              setOpen(next);
              if (!next && containsSelected) context.onClearSelection();
            }}
          >
            {body}
          </Disclosure>
        ) : (
          body
        )}
      </div>
    </div>
  );
}

function StackNodes({
  nodes,
  context,
}: {
  readonly nodes: readonly WorkflowDesignerNode[];
  readonly context: RenderContext;
}): JSX.Element {
  return (
    <>
      {nodes.map((node, index) => {
        const insertion = context.editing ? insertionAfter(node) : null;
        const number = context.numbers.get(node.key);
        return (
          <div key={node.key} className="flex w-full flex-col items-center">
            {index > 0 ? <Connector /> : null}
            {node.kind === 'parallel' ||
            node.kind === 'paths' ||
            (node.kind === 'unsupported' && node.layers.length > 0) ? (
              <StackNode node={node} context={context} />
            ) : (
              <div className={context.nested ? 'w-full' : 'w-80 max-w-full'}>
                <StackNode node={node} context={context} />
              </div>
            )}
            {node.kind === 'action' && node.addBlockedReason !== undefined ? (
              <>
                <Connector />
                <BlockedInsert reason={node.addBlockedReason} />
              </>
            ) : null}
            {insertion !== null && context.editing && number !== undefined ? (
              <>
                <Connector />
                <InsertStepButton
                  label={`Add a step after step ${String(number)}`}
                  offerSplit={
                    (context.editing.splittableJobs?.has(insertion.jobId) ??
                      false) &&
                    insertion.index ===
                      (context.jobSteps.get(insertion.jobId) ?? 0)
                  }
                  onChoose={(choice) =>
                    context.editing?.onInsertStep(
                      insertion.jobId,
                      insertion.index,
                      choice,
                    )
                  }
                />
              </>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

function findStepCard(
  nodes: readonly WorkflowDesignerNode[],
  key: string,
): WorkflowDesignerStepCard | null {
  for (const node of nodes) {
    if (node.kind === 'step' && node.key === key) return node;
    const inner =
      node.kind === 'parallel'
        ? node.columns.flatMap((column) => column.nodes)
        : node.kind === 'paths'
          ? node.paths.flatMap((path) => path.nodes)
          : node.kind === 'unsupported'
            ? node.layers.flatMap((layer) => layer.flatMap((job) => job.nodes))
            : [];
    const found = findStepCard(inner, key);
    if (found) return found;
  }
  return null;
}

export interface WorkflowDesignerStepHeader {
  readonly number: number;
  readonly task: string;
  readonly title: string;
  readonly icon: ReactNode;
  readonly menuItems: readonly DetailMoreMenuItem[];
}

export function workflowDesignerStepHeader(
  stack: { readonly nodes: readonly WorkflowDesignerNode[] },
  jobId: string,
  stepIndex: number,
  options: {
    readonly editing?: WorkflowDesignerEditing;
    readonly onSelectJob?: (jobId: string) => void;
    readonly botsOn?: boolean;
  } = {},
): WorkflowDesignerStepHeader | null {
  const key = `step:${jobId}:${String(stepIndex)}`;
  const node = findStepCard(stack.nodes, key);
  if (!node) return null;
  const display = workflowStepDisplay(node, options.botsOn === true);
  const Icon = display.icon;
  const items = stepMenuItems(node, {
    jobSteps: countJobSteps(stack.nodes),
    root: stack.nodes,
    ...(options.editing ? { editing: options.editing } : {}),
    ...(options.onSelectJob ? { onSelectJob: options.onSelectJob } : {}),
  });
  return {
    number: numberCards(stack.nodes).get(key) ?? 0,
    task: display.task,
    title: display.title,
    icon: <Icon size="sm" aria-hidden="true" />,
    menuItems: items ?? [],
  };
}

function stepMenuItems(
  node: WorkflowDesignerStepCard,
  context: Pick<RenderContext, 'editing' | 'onSelectJob' | 'jobSteps' | 'root'>,
): DetailMoreMenuItem[] | null {
  const editing = context.editing;
  if (!editing) return null;
  const count = context.jobSteps.get(node.jobId) ?? 0;
  const items: DetailMoreMenuItem[] = [];
  const onSelectJob = context.onSelectJob;
  if (node.stepIndex === 0 && onSelectJob)
    items.push({
      id: 'job-settings',
      label: 'Job settings',
      icon: <PipelineIcon size="sm" aria-hidden="true" />,
      testId: 'workflow-designer-job-settings',
      onSelect: () => onSelectJob(node.jobId),
    });
  if (node.stepIndex > 0)
    items.push({
      id: 'move-up',
      label: 'Move up',
      icon: <ChevronTopMediumIcon size="sm" aria-hidden="true" />,
      testId: 'workflow-designer-move-up',
      onSelect: () =>
        editing.onMoveStep(node.jobId, node.stepIndex, node.stepIndex - 1),
    });
  if (node.stepIndex < count - 1)
    items.push({
      id: 'move-down',
      label: 'Move down',
      icon: <ChevronDownMediumIcon size="sm" aria-hidden="true" />,
      testId: 'workflow-designer-move-down',
      onSelect: () =>
        editing.onMoveStep(node.jobId, node.stepIndex, node.stepIndex + 1),
    });
  if (node.split) items.push(...removeSplitItems(node.jobId, context));
  else
    items.push({
      id: 'remove',
      label: 'Remove step',
      icon: <TrashIcon size="sm" aria-hidden="true" />,
      testId: 'workflow-designer-remove',
      destructive: true,
      onSelect: () => editing.onRemoveStep(node.jobId, node.stepIndex),
    });
  return items;
}

function StackNode({
  node,
  context,
}: {
  readonly node: WorkflowDesignerNode;
  readonly context: RenderContext;
}): JSX.Element {
  switch (node.kind) {
    case 'action':
      return (
        <ActionCard node={node} number={context.numbers.get(node.key) ?? 0} />
      );
    case 'step': {
      const display = workflowStepDisplay(node, context.botsOn);
      const Icon = display.icon;
      const { conditions, entryNote } = stepCardNotes(
        node,
        context.stepEntries,
        context.stepFilters,
      );
      const number = context.numbers.get(node.key) ?? 0;
      const lines = context.cardLines.get(node.key);
      const detail = lines?.detail;
      const card = (
        <StackCard
          number={number}
          task={display.task}
          title={display.title}
          {...(detail !== undefined
            ? { detail: detail.text, detailFont: detail.mono ? 'mono' : 'sans' }
            : display.actionId !== undefined
              ? { detail: display.actionId }
              : {})}
          {...(lines?.warning !== undefined ? { warning: lines.warning } : {})}
          conditions={conditions}
          {...(entryNote !== undefined ? { entryNote } : {})}
          icon={<Icon size="sm" aria-hidden="true" />}
          selected={context.selectedKey === node.key}
          {...(context.onSelectStep
            ? {
                onSelect: (): void =>
                  context.onSelectStep?.(node.jobId, node.stepIndex),
              }
            : {})}
        />
      );
      const items = stepMenuItems(node, context);
      if (items === null) return card;
      return (
        <div className="flex w-full items-center gap-1">
          <div className="min-w-0 flex-1">{card}</div>
          <DetailMoreMenu
            name={`step ${String(number)}`}
            items={items}
            variant="ghost"
            placement="bottom-right"
            triggerTestId="workflow-designer-card-more"
            menuTestId="workflow-designer-card-menu"
          />
        </div>
      );
    }
    case 'empty-job':
      return (
        <StackCard
          number={context.numbers.get(node.key) ?? 0}
          task="Job"
          title={node.name}
          detail="No steps yet"
          conditions={
            node.jobCondition
              ? [{ source: 'job', text: node.jobCondition }]
              : []
          }
          icon={<PipelineIcon size="sm" aria-hidden="true" />}
          selected={context.selectedKey === node.key}
          {...(context.onSelectJob
            ? { onSelect: (): void => context.onSelectJob?.(node.jobId) }
            : {})}
        />
      );
    case 'parallel':
      return (
        <Columns
          heading="Run at the same time"
          icon={<PipelineIcon size="sm" aria-hidden="true" />}
          columns={node.columns}
          context={context}
        />
      );
    case 'paths':
      return <PathsGroup node={node} context={context} />;
    case 'unsupported':
      return <UnsupportedGroup node={node} context={context} />;
  }
}

function splitOf(
  jobId: string,
  nodes: readonly WorkflowDesignerNode[],
): WorkflowDesignerPaths | undefined {
  for (const node of nodes) {
    if (node.kind === 'paths' && node.jobId === jobId) return node;
    if (node.kind === 'parallel')
      for (const column of node.columns) {
        const found = splitOf(jobId, column.nodes);
        if (found) return found;
      }
  }
  return undefined;
}

function deletedCount(paths: readonly WorkflowDesignerPath[]): string {
  const steps = paths.reduce(
    (total, path) =>
      total + path.nodes.filter((node) => node.kind === 'step').length,
    0,
  );
  const pathCount = `${String(paths.length)} ${paths.length === 1 ? 'path' : 'paths'}`;
  if (steps === 0)
    return `${String(paths.length)} empty ${paths.length === 1 ? 'path' : 'paths'}`;
  return `${pathCount} with ${String(steps)} ${steps === 1 ? 'step' : 'steps'}`;
}

function removeSplitItems(
  jobId: string,
  context: Pick<RenderContext, 'editing' | 'root'>,
): DetailMoreMenuItem[] {
  const editing = context.editing;
  const split = splitOf(jobId, context.root);
  if (!editing || !split) return [];
  return [
    {
      id: 'remove-split',
      label: `Delete the split and ${deletedCount(split.paths)}`,
      icon: <TrashIcon size="sm" aria-hidden="true" />,
      testId: 'workflow-designer-remove-split',
      destructive: true,
      onSelect: () => editing.onRemoveSplit(jobId),
    },
    ...split.paths.map((path, index): DetailMoreMenuItem => ({
      id: `remove-split-keep-${String(index)}`,
      label: `Keep path ${String(index + 1)}, delete the split and ${deletedCount(
        split.paths.filter((other) => other !== path),
      )}`,
      icon: <SplitIcon size="sm" aria-hidden="true" />,
      testId: 'workflow-designer-remove-split-keep',
      onSelect: () => editing.onRemoveSplit(jobId, path.jobId),
    })),
  ];
}

function PathsGroup({
  node,
  context,
}: {
  readonly node: WorkflowDesignerPaths;
  readonly context: RenderContext;
}): JSX.Element {
  const editing = context.editing;
  const canRemove = node.paths.length > 2;
  return (
    <div
      className="flex max-w-full flex-col items-center gap-2"
      data-testid="workflow-designer-paths"
    >
      <span className="flex items-center gap-1.5 text-xs fg-tertiary">
        <SplitIcon size="sm" aria-hidden="true" />
        Split into paths
      </span>
      {node.missingInput ? (
        <span
          className="flex items-center gap-1.5 text-xs fg-attention"
          data-testid="workflow-designer-paths-missing-input"
        >
          <WarningIcon size="sm" aria-hidden="true" />
          {PATHS_MISSING_INPUT}
        </span>
      ) : null}
      <div className="flex max-w-full items-start gap-4 overflow-x-auto focus-rings-inset">
        {node.paths.map((path, index) => (
          <div
            key={path.key}
            className="flex w-64 min-w-48 shrink flex-col items-center"
            data-testid="workflow-designer-path"
          >
            <span className="flex w-full items-center gap-1 px-1 pb-1">
              <span className="min-w-0 flex-1 truncate text-xs font-medium fg-secondary">
                <span className={REPLAY_BLOCK_CLASS}>{path.label}</span>
              </span>
              {editing && canRemove ? (
                <DetailMoreMenu
                  name={`path ${String(index + 1)}`}
                  items={[
                    {
                      id: 'remove-path',
                      label: 'Remove path',
                      icon: <TrashIcon size="sm" aria-hidden="true" />,
                      testId: 'workflow-designer-remove-path',
                      destructive: true,
                      onSelect: () =>
                        editing.onRemovePath(node.jobId, path.jobId),
                    },
                  ]}
                  variant="ghost"
                  placement="bottom-right"
                  triggerTestId="workflow-designer-path-more"
                  menuTestId="workflow-designer-path-menu"
                />
              ) : null}
            </span>
            <StackNodes
              nodes={path.nodes}
              context={{ ...context, nested: true }}
            />
          </div>
        ))}
        {editing ? (
          <span className="shrink-0 pt-6">
            <Button
              variant="secondary"
              size="compact"
              data-testid="workflow-designer-add-path"
              onClick={() => editing.onAddPath(node.jobId)}
            >
              <PlusIcon size="sm" aria-hidden="true" />
              Add path
            </Button>
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function WorkflowDesignerNotice({
  notice,
}: {
  readonly notice: NonNullable<WorkflowDesignerProps['notice']>;
}): JSX.Element {
  return (
    <Notice
      intent="attention"
      role="status"
      onDismiss={notice.onDismiss}
      dismissTestId="workflow-designer-notice-dismiss"
      data-testid="workflow-designer-notice"
    >
      <span className={REPLAY_BLOCK_CLASS}>{notice.message}</span>
    </Notice>
  );
}

export function WorkflowDesigner({
  stack,
  selection,
  focusRequest,
  onSelectStep,
  onSelectJob,
  onClearSelection,
  onEditInYaml,
  editing,
  notice,
  trigger,
  cardLines,
}: WorkflowDesignerProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const selectedKey = cardKeyOf(selection);
  const lastSelectedKey = useRef<string | null>(selectedKey);
  const numbers = useMemo(() => numberCards(stack.nodes), [stack.nodes]);
  const jobMarks = useMemo(() => numberGroupJobs(stack.nodes), [stack.nodes]);
  const jobSteps = useMemo(() => countJobSteps(stack.nodes), [stack.nodes]);

  useEffect(() => {
    const previous = lastSelectedKey.current;
    lastSelectedKey.current = selectedKey;
    if (selectedKey !== null || previous === null) return;
    const active = document.activeElement;
    const onMenu =
      active !== null &&
      containerRef.current?.contains(active) === true &&
      active.matches(CARD_MENU_SELECTOR);
    if (active !== null && active !== document.body && !onMenu) return;
    const number =
      numbers.get(previous) ??
      (previous.startsWith('job:')
        ? numbers.get(`step:${previous.slice(4)}:0`)
        : undefined);
    const mark =
      jobMarks.get(previous) ??
      (number === undefined ? undefined : String(number));
    const card =
      mark === undefined
        ? undefined
        : Array.from(
            containerRef.current?.querySelectorAll<HTMLElement>(
              CARD_SELECTOR,
            ) ?? [],
          ).find((element) => element.dataset['workflowCard'] === mark);
    (card ?? containerRef.current)?.focus();
  }, [selectedKey, numbers, jobMarks]);

  const previousRequest = useRef<DesignerFocusRequest | null | undefined>(
    undefined,
  );
  useEffect(() => {
    if (previousRequest.current === focusRequest) return;
    previousRequest.current = focusRequest;
    if (!focusRequest) return;
    const cards = Array.from(
      containerRef.current?.querySelectorAll<HTMLElement>(CARD_SELECTOR) ?? [],
    ).filter(
      (card) =>
        !card.matches(':disabled') && !card.closest('[hidden], [inert]'),
    );
    function cardFor(key: string): HTMLElement | undefined {
      const number = numbers.get(key);
      const mark =
        jobMarks.get(key) ??
        (number === undefined ? undefined : String(number));
      return mark === undefined
        ? undefined
        : cards.find((card) => card.dataset['workflowCard'] === mark);
    }
    let target = cardFor(focusRequest.key);
    if (!target && focusRequest.jobId !== undefined) {
      const jobId = focusRequest.jobId;
      const jobKey = `job:${jobId}`;
      target = jobMarks.has(jobKey) ? cardFor(jobKey) : undefined;
      if (!target) {
        const prefix = `step:${jobId}:`;
        const keys = Array.from(numbers.keys())
          .filter((key) => key.startsWith(prefix))
          .sort(
            (a, b) =>
              Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)),
          );
        for (const key of keys) {
          target = cardFor(key);
          if (target) break;
        }
      }
    }
    (target ?? containerRef.current)?.focus();
  }, [focusRequest, numbers, jobMarks]);

  const triggerSelected = trigger?.selected ?? false;
  const triggerWasSelected = useRef(triggerSelected);
  useEffect(() => {
    const was = triggerWasSelected.current;
    triggerWasSelected.current = triggerSelected;
    if (triggerSelected || !was) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    containerRef.current
      ?.querySelector<HTMLElement>(`[data-workflow-card="${TRIGGER_CARD}"]`)
      ?.focus();
  }, [triggerSelected]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape' && trigger?.selected === true) {
        event.preventDefault();
        trigger.onDismiss();
        return;
      }
      if (event.key === 'Escape' && selectedKey !== null) {
        event.preventDefault();
        onClearSelection();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const cards = Array.from(
        containerRef.current?.querySelectorAll<HTMLElement>(CARD_SELECTOR) ??
          [],
      ).filter((card) => !card.hasAttribute('disabled'));
      const current = cards.findIndex(
        (card) => card === document.activeElement,
      );
      if (current < 0) return;
      const next = cards[current + (event.key === 'ArrowDown' ? 1 : -1)];
      if (!next) return;
      event.preventDefault();
      next.focus();
    },
    [onClearSelection, selectedKey, trigger],
  );

  const noticeBlock = notice ? (
    <div className="w-80 max-w-full pb-4">
      <WorkflowDesignerNotice notice={notice} />
    </div>
  ) : null;

  const botsOn = useBotsOn();
  const triggerBlock = trigger ? (
    <>
      <div className="w-80 max-w-full">
        <TriggerCard trigger={trigger} />
      </div>
      {stack.nodes.length > 0 ? <Connector /> : null}
    </>
  ) : null;

  const context: RenderContext = {
    nested: false,
    botsOn,
    numbers,
    jobMarks,
    selectedKey,
    ...(onSelectStep ? { onSelectStep } : {}),
    ...(onSelectJob ? { onSelectJob } : {}),
    onClearSelection,
    ...(onEditInYaml ? { onEditInYaml } : {}),
    jobSteps,
    root: stack.nodes,
    stepEntries: trigger?.stepEntries ?? new Map(),
    stepFilters: trigger?.stepFilters ?? new Map(),
    cardLines: cardLines ?? NO_CARD_LINES,
    ...(editing ? { editing } : {}),
  };

  return (
    <div
      ref={containerRef}
      className="flex min-h-full w-full justify-center px-4 py-6"
      data-testid="workflow-designer"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className="flex w-full flex-col items-center">
        {noticeBlock}
        {triggerBlock}
        {stack.nodes.length > 0 ? (
          <StackNodes nodes={stack.nodes} context={context} />
        ) : editing ? (
          <EmptyState
            title="No steps yet"
            subtitle="Add the first step to start the workflow."
            action={<AddFirstStepButton onChoose={editing.onAddFirstStep} />}
          />
        ) : (
          <EmptyState
            title="No steps yet"
            subtitle="Add a job in YAML or with the assistant to start."
          />
        )}
      </div>
    </div>
  );
}

export function AddFirstStepButton({
  onChoose,
  dataTestId = 'workflow-designer-add-first',
}: {
  readonly onChoose: (choice: WorkflowStepChoice) => void;
  readonly dataTestId?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <span ref={anchorRef} className="inline-flex">
      <Button
        ref={triggerRef}
        variant="primary"
        size="compact"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={dataTestId}
        onClick={() => setOpen((current) => !current)}
      >
        Add the first step
      </Button>
      <WorkflowStepPicker
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        open={open}
        onOpenChange={setOpen}
        onChoose={onChoose}
      />
    </span>
  );
}

export { EmptyState };
