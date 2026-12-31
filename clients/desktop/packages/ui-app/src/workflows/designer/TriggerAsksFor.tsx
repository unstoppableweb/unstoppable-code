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

/**
 * What a workflow's manual entries ask for, as the host reads `on:`: one
 * list while every entry asks the same thing, a list per entry once they
 * differ, or held when the inputs live elsewhere (top-level `inputs`).
 */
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

/** Every enabled entry, or one of them. */
export type TriggerAsksForTarget = 'all' | WorkflowDesignerEntry;

export interface TriggerAsksForProps {
  readonly model: TriggerAsksForModel;
  /** Writes the inputs `target` asks for (`undefined` asks for none). */
  readonly onChange: (
    target: TriggerAsksForTarget,
    inputs: Readonly<Record<string, unknown>> | undefined,
  ) => void;
  /** Kept per workflow: rows that can't be written yet survive a card switch. */
  readonly draftKey?: object;
  readonly readonly?: boolean;
  /** Opens the workflow's YAML, where held inputs are changed. */
  readonly onEditInYaml?: () => void;
  /** Reads a `model` input's choices as the workflow does (aliases). */
  readonly resolveModelChoice?: ModelChoiceResolver;
}

/**
 * The drafts typed over a list `model` still has, as it has it now: one
 * whose list changed under it (undo, another editor) or went is dropped,
 * never written back. The same object when none is, `null` when none is
 * left.
 */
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
  // The shared list's draft once the entries' lists differ (another entry
  // turned on): it stays with each entry whose list it was typed over, so
  // toggling an entry never drops what was typed.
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

/**
 * Drops the trigger's Asks for drafts whose list changed while its panel
 * was closed (undo), and the save they held once none is left.
 */
export function dropStaleTriggerAsksForDrafts(
  draftKey: object,
  model: TriggerAsksForModel,
): void {
  pruneSetupDraft(draftKey, 'triggerInputRows', (kept) =>
    liveTriggerInputDrafts(kept, model),
  );
}

/** Where each entry asks, and what later steps get. */
const OFFERED: Readonly<Record<WorkflowDesignerEntry, string>> = {
  run: 'Asked when someone runs it; a schedule fills them in.',
  'approved-plan': 'Asked when a plan is approved.',
  'new-task': 'Asked when a new task begins.',
};

const LATER_STEPS = 'Later steps read each one as ${{ inputs.<name> }}.';

/**
 * Manual's Asks for (CAN-7836 phase 07): the inputs a person gives when
 * they start the workflow. One list while every entry asks the same thing,
 * written to each entry alike; "Ask differently for each" gives every entry
 * its own. Rows that can't be written yet wait with the reason and hold a
 * save.
 */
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
  // Dropped for good once their list changed, so redo can't bring them back.
  const stale = stored !== null && drafts !== stored;
  useEffect(() => {
    if (stale) setDrafts(drafts);
  }, [stale, drafts, setDrafts]);
  const [splitChosen, setSplit] = useState(false);
  // An entry's own draft, kept across a card switch, keeps its list shown.
  const entryDraft =
    model.kind === 'shared' &&
    drafts !== null &&
    model.entries.some((entry) =>
      Object.prototype.hasOwnProperty.call(drafts, entry),
    );
  const split = splitChosen || entryDraft;
  // Rows as last typed, shown while they still write the stored list, so
  // `1.` or a choice's new line isn't read back away mid-typing.
  const [rowView, setRowView] = useState<
    Readonly<Record<string, readonly TriggerInputRow[]>>
  >({});
  type ShownList = {
    readonly target: TriggerAsksForTarget;
    readonly inputs: Readonly<Record<string, unknown>> | undefined;
    readonly entries: readonly WorkflowDesignerEntry[];
  };
  // A list is shown while it has a draft, whatever the entries now are:
  // an entry's own once it's the only one left, or the shared one once
  // the entries' lists differ.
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
  // Only a draft for a list still shown holds a save.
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
                  // Editing one entry's list keeps the lists apart for as
                  // long as Setup is open, even once this edit makes them
                  // equal: the next keystroke stays in this entry's list.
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
          // A shared list's rows that can't be written yet are fixed first.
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
