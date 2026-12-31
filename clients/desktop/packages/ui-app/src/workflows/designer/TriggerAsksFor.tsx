'use client';

import { useEffect, useState, type JSX } from 'react';
import { Button, Heading, Stack } from '@canopy/ui-shared/components';
import {
  pruneSetupDraft,
  useParkedSetupDrafts,
  useSetupDraft,
} from './AskAnAgentSetup';
import {
  triggerInputsKey,
  type ModelChoiceResolver,
  type TriggerInputRowsDraft,
  readTriggerInputRows,
  triggerInputRowProblems,
  triggerInputRowsWrite,
  writeTriggerInputRows,
  type TriggerInputRow,
} from './trigger-input-setup';
import { TriggerInputRows } from './TriggerInputRows';
import {
  WORKFLOW_DESIGNER_ENTRY_LABELS,
  type WorkflowDesignerEntry,
} from './WorkflowTriggerPanel';
import { usePendingWorkflowField } from './WorkflowStepSettings';

export type TriggerAsksForModel =
  | { readonly kind: 'held'; readonly reason: string }
  | {
      readonly kind: 'shared';
      readonly entries: readonly WorkflowDesignerEntry[];
      readonly inputs: Readonly<Record<string, unknown>> | undefined;
    }
  | {
      readonly kind: 'per-entry';
      readonly lists: readonly {
        readonly entry: WorkflowDesignerEntry;
        readonly inputs: Readonly<Record<string, unknown>> | undefined;
      }[];
    };

export type TriggerAsksForTarget = 'all' | WorkflowDesignerEntry;

export interface TriggerAsksForProps {
  readonly model: TriggerAsksForModel;
  readonly onChange: (
    target: TriggerAsksForTarget,
    inputs: Readonly<Record<string, unknown>> | undefined,
  ) => void;
  readonly draftKey?: object;
  readonly readonly?: boolean;
  readonly onEditInYaml?: () => void;
  readonly resolveModelChoice?: ModelChoiceResolver;
}

export function liveTriggerInputDrafts(
  kept: Readonly<Record<string, TriggerInputRowsDraft>> | null,
  model: TriggerAsksForModel,
): Readonly<Record<string, TriggerInputRowsDraft>> | null {
  if (kept === null) return null;
  const inputsOf = (
    target: string,
  ): {
    readonly inputs: Readonly<Record<string, unknown>> | undefined;
  } | null => {
    if (model.kind === 'held') return null;
    if (model.kind === 'shared')
      return target === 'all' || model.entries.some((entry) => entry === target)
        ? { inputs: model.inputs }
        : null;
    const list = model.lists.find((candidate) => candidate.entry === target);
    return list === undefined ? null : { inputs: list.inputs };
  };
  const all = Object.entries(kept);
  const matches = (target: string, draft: TriggerInputRowsDraft): boolean => {
    const current = inputsOf(target);
    return current !== null && draft.base === triggerInputsKey(current.inputs);
  };
  const entries = all.filter(([target, draft]) => matches(target, draft));
  const shared = kept.all;
  if (
    model.kind === 'per-entry' &&
    Object.prototype.hasOwnProperty.call(kept, 'all') &&
    shared !== undefined
  )
    for (const list of model.lists)
      if (
        !Object.prototype.hasOwnProperty.call(kept, list.entry) &&
        matches(list.entry, shared)
      )
        entries.push([list.entry, shared]);
  if (
    entries.length === all.length &&
    entries.every(([target]) =>
      Object.prototype.hasOwnProperty.call(kept, target),
    ) &&
    all.length > 0
  )
    return kept;
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

export function dropStaleTriggerAsksForDrafts(
  draftKey: object,
  model: TriggerAsksForModel,
): void {
  pruneSetupDraft(draftKey, 'triggerInputRows', (kept) =>
    liveTriggerInputDrafts(kept, model),
  );
}

const OFFERED: Readonly<Record<WorkflowDesignerEntry, string>> = {
  run: 'Asked when someone runs it; a schedule fills them in.',
  'approved-plan': 'Asked when a plan is approved.',
  'new-task': 'Asked when a new task begins.',
};

const LATER_STEPS = 'Later steps read each one as ${{ inputs.<name> }}.';

export function TriggerAsksFor({
  model,
  onChange,
  draftKey,
  readonly = false,
  onEditInYaml,
  resolveModelChoice,
}: TriggerAsksForProps): JSX.Element {
  const [stored, setDrafts] = useSetupDraft(draftKey, 'triggerInputRows');
  const live = (
    kept: Readonly<Record<string, TriggerInputRowsDraft>> | null | undefined,
  ): Readonly<Record<string, TriggerInputRowsDraft>> | null =>
    liveTriggerInputDrafts(kept ?? null, model);
  const drafts = live(stored);
  const stale = stored !== null && drafts !== stored;
  useEffect(() => {
    if (stale) setDrafts(drafts);
  }, [stale, drafts, setDrafts]);
  const [splitChosen, setSplit] = useState(false);
  const entryDraft =
    model.kind === 'shared' &&
    drafts !== null &&
    model.entries.some((entry) =>
      Object.prototype.hasOwnProperty.call(drafts, entry),
    );
  const split = splitChosen || entryDraft;
  const [rowView, setRowView] = useState<
    Readonly<Record<string, readonly TriggerInputRow[]>>
  >({});
  type ShownList = {
    readonly target: TriggerAsksForTarget;
    readonly inputs: Readonly<Record<string, unknown>> | undefined;
    readonly entries: readonly WorkflowDesignerEntry[];
  };
  const perEntry: readonly ShownList[] =
    model.kind === 'held'
      ? []
      : model.kind === 'shared'
        ? model.entries.map((entry) => ({
            target: entry,
            inputs: model.inputs,
            entries: [entry],
          }))
        : model.lists.map((list) => ({
            target: list.entry,
            inputs: list.inputs,
            entries: [list.entry],
          }));
  const lists: readonly ShownList[] =
    model.kind === 'held'
      ? []
      : model.kind === 'shared' &&
          !(split && model.entries.length > 1) &&
          !entryDraft
        ? [{ target: 'all', inputs: model.inputs, entries: model.entries }]
        : [...perEntry];
  const shown = (stored: object | null | undefined): boolean =>
    stored !== null &&
    stored !== undefined &&
    lists.some((list) =>
      Object.prototype.hasOwnProperty.call(stored, list.target),
    );
  useParkedSetupDrafts(draftKey, (kept) => shown(live(kept.triggerInputRows)));
  usePendingWorkflowField(shown(drafts));
  if (model.kind === 'held')
    return (
      <Stack gap="inline" data-testid="workflow-trigger-asks-for">
        <Heading level={4} variant="label">
          Asks for
        </Heading>
        <span className="text-xs text-pretty fg-tertiary">{model.reason}</span>
        {onEditInYaml ? (
          <Button
            className="self-start"
            variant="ghost"
            size="compact"
            data-testid="workflow-trigger-asks-for-edit-yaml"
            onClick={onEditInYaml}
          >
            Edit in YAML
          </Button>
        ) : null}
      </Stack>
    );
  const setDraft = (
    target: TriggerAsksForTarget,
    inputs: Readonly<Record<string, unknown>> | undefined,
    rows: readonly TriggerInputRow[] | null,
  ): void => {
    const rest = Object.entries(drafts ?? {}).filter(([key]) => key !== target);
    if (rows !== null)
      rest.push([target, { rows, base: triggerInputsKey(inputs) }]);
    setDrafts(rest.length > 0 ? Object.fromEntries(rest) : null);
  };
  return (
    <Stack gap="inline" data-testid="workflow-trigger-asks-for">
      <Heading level={4} variant="label">
        Asks for
      </Heading>
      <span className="text-xs text-pretty fg-tertiary">{LATER_STEPS}</span>
      {lists.map((list) => {
        const draft =
          drafts !== null &&
          Object.prototype.hasOwnProperty.call(drafts, list.target)
            ? drafts[list.target]?.rows
            : undefined;
        const viewed = Object.prototype.hasOwnProperty.call(
          rowView,
          list.target,
        )
          ? rowView[list.target]
          : undefined;
        const rows =
          draft ??
          (viewed !== undefined && triggerInputRowsWrite(viewed, list.inputs)
            ? viewed
            : readTriggerInputRows(list.inputs));
        const testId = `workflow-trigger-asks-for-${list.target}`;
        return (
          <Stack key={list.target} gap="inline" data-testid={testId}>
            {list.target === 'all' && list.entries.length > 1 ? (
              <span className="text-xs text-pretty fg-secondary">
                Every entry asks for the same inputs.
              </span>
            ) : null}
            {list.entries.map((entry) => (
              <span key={entry} className="text-xs text-pretty fg-secondary">
                {list.target === 'all' && list.entries.length > 1
                  ? `${WORKFLOW_DESIGNER_ENTRY_LABELS[entry]}: ${OFFERED[entry]}`
                  : list.target === 'all'
                    ? OFFERED[entry]
                    : `${WORKFLOW_DESIGNER_ENTRY_LABELS[entry]}. ${OFFERED[entry]}`}
              </span>
            ))}
            {rows === null ? (
              <span className="text-xs text-pretty fg-tertiary">
                Set in a form these fields can’t show. Edit it in YAML.
              </span>
            ) : (
              <TriggerInputRows
                rows={rows}
                problems={triggerInputRowProblems(rows, resolveModelChoice)}
                readonly={readonly}
                testId={`${testId}-rows`}
                {...(resolveModelChoice !== undefined
                  ? { resolveModel: resolveModelChoice }
                  : {})}
                onRowsChange={(next): void => {
                  if (list.target !== 'all' && !splitChosen) setSplit(true);
                  if (
                    triggerInputRowProblems(next, resolveModelChoice).some(
                      (problem) => problem !== null,
                    )
                  ) {
                    setDraft(list.target, list.inputs, next);
                    return;
                  }
                  setDraft(list.target, list.inputs, null);
                  setRowView((current) => ({
                    ...current,
                    [list.target]: next,
                  }));
                  onChange(list.target, writeTriggerInputRows(next));
                }}
              />
            )}
          </Stack>
        );
      })}
      {model.kind === 'shared' &&
      model.entries.length > 1 &&
      !split &&
      !readonly ? (
        <Button
          className="self-start"
          variant="ghost"
          size="compact"
          data-testid="workflow-trigger-ask-differently"
          disabled={
            drafts !== null &&
            Object.prototype.hasOwnProperty.call(drafts, 'all')
          }
          onClick={(): void => setSplit(true)}
        >
          Ask differently for each
        </Button>
      ) : null}
    </Stack>
  );
}
