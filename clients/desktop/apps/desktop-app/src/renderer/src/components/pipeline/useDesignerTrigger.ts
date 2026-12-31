import { useCallback, useEffect, useMemo, useState } from 'react';
import { BRAND } from '@canopy/brand/current';
import {
  projectWorkflowTrigger,
  readWorkflowAsksFor,
  runContextRoots,
  setManualEntries,
  setWorkflowAsksFor,
  type WorkflowManualEntry,
} from '@canopy/pipeline-interop/workflow-designer-trigger';
import {
  WORKFLOW_DESIGNER_ENTRY_LABELS,
  workflowTriggerRefusalMessage,
  type WorkflowDesignerStepFilter,
  type WorkflowDesignerTriggerCard,
  type TriggerAsksForModel,
  type TriggerAsksForTarget,
  type WorkflowTriggerPanelProps,
} from '@canopy/ui-app/workflows';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { UsePipelineEditorReturn } from '../../hooks/usePipelineEditor';
import type { DesignerTriggerHost } from './PipelineEditorBody';
import { resolvePipelineModelAliasLenient } from '@canopy/pipeline-interop/normalize-pipeline';

const ROOTS = runContextRoots(BRAND.internalName);

export interface DesignerTrigger {
  readonly open: boolean;
  readonly close: () => void;
  readonly card: WorkflowDesignerTriggerCard | undefined;
  readonly panel: WorkflowTriggerPanelProps | undefined;
  readonly asksFor:
    | {
        readonly model: TriggerAsksForModel;
        readonly onChange: (
          target: TriggerAsksForTarget,
          inputs: Readonly<Record<string, unknown>> | undefined,
        ) => void;
        readonly readonly: boolean;
        readonly resolveModelChoice: (choice: string) => string | null;
      }
    | undefined;
}

type ScheduleKind = 'schedule' | 'once';

const MODEL_ALIAS = /^\$[a-z][a-z0-9-]*$/;

function resolveModelChoice(choice: string): string | null {
  const model = resolvePipelineModelAliasLenient(choice);
  return model === choice && MODEL_ALIAS.test(choice) ? null : model;
}

export function useDesignerTrigger(
  editor: UsePipelineEditorReturn,
  host: DesignerTriggerHost | undefined,
  onOpen: () => void,
): DesignerTrigger {
  const { pipeline, readonly, replaceEntirePipeline, isDirty, pipelineInfo } =
    editor;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    readonly kind: ScheduleKind;
    readonly before: PipelineInfo | null;
  } | null>(null);
  const trigger = useMemo(
    () => (pipeline ? projectWorkflowTrigger(pipeline, ROOTS) : null),
    [pipeline],
  );
  const schedules = host?.schedules ?? [];
  const runsByHand = trigger?.entries.includes('run') ?? false;
  const saved = pipelineInfo !== null && !isDirty;

  const onAddSchedule = host?.onAddSchedule;
  const queueAfterSave = host?.onQueueScheduleAfterSave;
  const isQueuedScheduleAwaitingNavigation =
    host?.isQueuedScheduleAwaitingNavigation;
  useEffect(() => {
    if (
      pending === null ||
      !saved ||
      pipelineInfo === pending.before ||
      isQueuedScheduleAwaitingNavigation?.()
    )
      return;
    queueAfterSave?.(null);
    setPending(null);
  }, [
    isQueuedScheduleAwaitingNavigation,
    pending,
    pipelineInfo,
    queueAfterSave,
    saved,
  ]);

  const selectionType = editor.selection.type;
  useEffect(() => {
    if (selectionType !== 'none') setOpen(false);
  }, [selectionType]);

  const toggleEntry = useCallback(
    (entry: WorkflowManualEntry, next: boolean): void => {
      if (!pipeline || !trigger) return;
      const entries = next
        ? [...trigger.entries, entry]
        : trigger.entries.filter((other) => other !== entry);
      const result = setManualEntries(pipeline, entries, {
        scheduled: schedules.length > 0 || pending !== null,
        hooked: host?.startedByHooks === true,
        startersKnown: host?.startersKnown ?? true,
        expressionRoots: ROOTS,
      });
      if (!result.ok) {
        setError(workflowTriggerRefusalMessage(result.refusal));
        return;
      }
      setError(null);
      if (result.pipeline !== pipeline) replaceEntirePipeline(result.pipeline);
    },
    [
      host?.startedByHooks,
      host?.startersKnown,
      pending,
      pipeline,
      replaceEntirePipeline,
      schedules.length,
      trigger,
    ],
  );

  const addSchedule = useCallback(
    (kind: ScheduleKind): void => {
      if (!onAddSchedule) return;
      if (host?.addsInPlace === true || saved) {
        onAddSchedule(kind);
        return;
      }
      if (!queueAfterSave) return;
      queueAfterSave(kind);
      setPending({ kind, before: pipelineInfo });
    },
    [host?.addsInPlace, onAddSchedule, pipelineInfo, queueAfterSave, saved],
  );

  const select = useCallback((): void => {
    onOpen();
    setOpen(true);
  }, [onOpen]);
  const close = useCallback((): void => {
    setOpen(false);
    setError(null);
  }, []);

  if (!trigger || !pipeline)
    return {
      open: false,
      close,
      card: undefined,
      panel: undefined,
      asksFor: undefined,
    };

  const entryTitle = [
    ...trigger.entries.map((entry) => WORKFLOW_DESIGNER_ENTRY_LABELS[entry]),
    ...(trigger.fromWorkflow ? ['Another workflow'] : []),
  ].join(' · ');
  const title =
    pending !== null
      ? pending.kind === 'once'
        ? 'Once, after you save'
        : 'On a schedule, after you save'
      : pipelineInfo === null
        ? 'Choose a trigger'
        : entryTitle;
  const stepFilters = new Map<string, WorkflowDesignerStepFilter>();
  for (const set of trigger.entrySets) {
    if (set.stepIndex === undefined) continue;
    stepFilters.set(`step:${set.jobId}:${String(set.stepIndex)}`, {
      entries: set.entries,
      ...(set.rest !== undefined ? { rest: set.rest } : {}),
    });
  }
  const card: WorkflowDesignerTriggerCard = {
    title,
    ...(schedules.length > 0
      ? {
          detail:
            schedules.length === 1
              ? '1 schedule'
              : `${String(schedules.length)} schedules`,
        }
      : {}),
    selected: open,
    onSelect: select,
    onDismiss: close,
    stepEntries: trigger.stepEntries,
    stepFilters,
  };
  const blockedReason = !runsByHand
    ? 'Turn on Run first: schedules start the workflow as a run.'
    : host?.addBlockedReason;
  const panel: WorkflowTriggerPanelProps = {
    entries: trigger.entries,
    ...(readonly ? {} : { onToggleEntry: toggleEntry }),
    ...(error !== null ? { entryError: error } : {}),
    fromWorkflow: trigger.fromWorkflow,
    schedules,
    ...(host ? { onEditSchedule: host.onEditSchedule } : {}),
    ...(!readonly && onAddSchedule ? { onAddSchedule: addSchedule } : {}),
    ...(blockedReason !== undefined
      ? { addScheduleBlockedReason: blockedReason }
      : {}),
    ...(pending !== null
      ? {
          scheduleNotice: 'Your schedule opens after you save the workflow.',
          onCancelPendingSchedule: () => {
            queueAfterSave?.(null);
            setPending(null);
          },
        }
      : {}),
    ...(host?.editingSchedule ? { editingSchedule: host.editingSchedule } : {}),
  };
  const asks = readWorkflowAsksFor(pipeline);
  const asksFor = {
    model:
      asks.kind === 'held'
        ? {
            kind: 'held' as const,
            reason:
              'Run asks for inputs listed at the top of this workflow’s YAML. To change them here, move them under on.dispatch.inputs in YAML.',
          }
        : asks,
    readonly,
    resolveModelChoice,
    onChange: (
      target: TriggerAsksForTarget,
      inputs: Readonly<Record<string, unknown>> | undefined,
    ): void => {
      const next = setWorkflowAsksFor(pipeline, target, inputs);
      if (next !== pipeline) replaceEntirePipeline(next);
    },
  };
  return { open, close, card, panel, asksFor };
}
