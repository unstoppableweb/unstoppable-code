'use client';

import { useEffect, useId, useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  Disclosure,
  Divider,
  FormField,
  Select,
  Slider,
  Stack,
  TextArea,
  TextInput,
} from '@canopy/ui-shared/components';
import { CloseIcon, PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  readRequestInputRows,
  REQUEST_INPUT_REFUSALS,
  requestInputRowProblems,
  writeRequestInputRows,
  type RequestInputRow,
} from './request-input-setup';
import {
  ownInput,
  readWorkflowInputs,
  removeWorkflowInput,
  setWorkflowInputValue,
  undeclaredWorkflowInputs,
  workflowInputProblem,
  workflowInputShown,
  workflowInputText,
  workflowInputsNeedJson,
  writeWorkflowInputs,
  type WorkflowInputSpec,
  type WorkflowInputValue,
} from './run-workflow-setup';
import { RequestInputRows } from './RequestInputRows';
import { WorkflowInputFields } from './WorkflowInputFields';
import {
  actionSetupFieldProblem,
  actionSetupRecordProblem,
  readActionSetupRecord,
  readActionSetupValue,
  setActionSetupField,
  writeActionSetupRecord,
  type ActionSetupEdit,
  type ActionSetupField,
  type ActionSetupOption,
  type ActionSetupSpec,
} from './action-setup';
import {
  sameWorkflowStepInputs,
  setWorkflowStepInput,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from './ask-an-agent-setup';
import { useParkedSetupDrafts, useSetupDraft } from './AskAnAgentSetup';
import { usePendingWorkflowField } from './WorkflowStepSettings';

type Rows = readonly (readonly [string, string])[];

export interface ActionSetupProps {
  readonly spec: ActionSetupSpec;
  readonly inputs: WorkflowStepInputs;
  readonly onInputsChange: (
    next: Record<string, WorkflowStepInputValue>,
  ) => void;
  /** The host's model picker (a model ID, or `undefined` for the default). */
  readonly renderModelPicker: (props: {
    readonly model: string | undefined;
    readonly select: (model: string | undefined) => void;
    readonly defaultLabel: string;
    readonly disabled: boolean;
  }) => ReactNode;
  /** Whether a model runs on Claude, as the host knows it. */
  readonly runsOnClaude?: (model: string) => boolean | undefined;
  /**
   * Inputs More inputs edits for now: the ones a field couldn't show when
   * Setup opened. Their fields stay read-only until it opens again.
   */
  readonly heldInputs?: ReadonlySet<string>;
  /** The step, as it is now: drafts are kept for it across a card switch. */
  readonly draftKey?: object;
  /**
   * The key/value editor for every input this layout doesn't edit. It
   * writes through `apply`, which refuses inputs the action can't run
   * together (returning why) and writes drafts that fit once it's applied.
   */
  readonly moreInputs: (
    apply: (next: Record<string, WorkflowStepInputValue>) => string | null,
  ) => ReactNode;
  readonly moreInputsCount: number;
  /**
   * Whether the action takes Ask for input's fields as rows write them, as
   * the host's own check reads them: a refused write stays a draft.
   */
  readonly confirmInputRows?: (fields: unknown) => boolean;
  /** The host's own section after the fields (where a workflow runs). */
  readonly extra?: ReactNode;
  readonly action?: ReactNode;
  readonly readonly?: boolean;
}

export const ACTION_SETUP_CLAUDE_ONLY =
  'This action runs only Claude models. Pick a Claude model, or the default.';

/** What a field shows for an input it can't show as it is. */
function HeldValue({ text }: { readonly text: string }): JSX.Element {
  return (
    <span className="text-xs text-pretty fg-tertiary">
      {text.trim() === '' ? (
        'Set to an empty value, which only More inputs can change.'
      ) : (
        <>
          Set to {/* Authored: never recorded. */}
          <span className={REPLAY_BLOCK_CLASS}>{text}</span>, which only More
          inputs can change.
        </>
      )}
    </span>
  );
}

function errorNode(error: string | null | undefined): ReactNode {
  return error === null || error === undefined ? undefined : (
    <span className={REPLAY_BLOCK_CLASS}>{error}</span>
  );
}

/**
 * Setup for an action whose inputs are plain values (CAN-7836 phase 05):
 * one field per input its spec names, each writing only that input, then
 * More inputs for every other input. Text its action would refuse stays a
 * draft, with the reason, and holds a save until it's fixed or dropped.
 */
export function ActionSetup({
  spec,
  inputs,
  onInputsChange,
  renderModelPicker,
  runsOnClaude,
  heldInputs,
  draftKey,
  moreInputs,
  moreInputsCount,
  confirmInputRows,
  extra,
  action,
  readonly = false,
}: ActionSetupProps): JSX.Element {
  const idBase = useId();
  const [formDrafts, setFormDrafts] = useSetupDraft(draftKey, 'formDrafts');
  const [recordDrafts, setRecordDrafts] = useSetupDraft(
    draftKey,
    'recordDrafts',
  );
  const [inputRowDrafts, setInputRowDrafts] = useSetupDraft(
    draftKey,
    'inputRowDrafts',
  );
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [rowView, setRowView] = useState<Readonly<Record<string, Rows>>>({});
  // A number typed in another spelling of the value it wrote (`2.50`),
  // shown as typed while the input still holds that value.
  const [numberText, setNumberText] = useState<
    Readonly<Record<string, string>>
  >({});
  // Fields typing a workflow reference instead of picking one.
  const [customRef, setCustomRef] = useState<Readonly<Record<string, true>>>(
    {},
  );
  const [inputRowView, setInputRowView] = useState<
    Readonly<Record<string, readonly RequestInputRow[]>>
  >({});
  // Inputs sent to the JSON box for a carriage return stay there while the
  // card is open and the same workflow is chosen, so deleting the last one
  // doesn't swap the box being typed in for fields.
  const [jsonKept, setJsonKept] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const workflowKey = spec.fields.find(
    (candidate) => candidate.kind === 'workflow',
  )?.key;
  const chosenWorkflow =
    workflowKey === undefined ? '' : String(inputs[workflowKey] ?? '');
  const needsJson = (key: string): boolean => {
    const raw = inputs[key];
    return typeof raw === 'string' && workflowInputsNeedJson(raw);
  };
  // A JSON draft keeps its box shown too, after a card switch as well, so
  // it holds Save where it can be finished.
  const inputsAsJson = (key: string): boolean =>
    needsJson(key) ||
    ownInput(jsonKept, key) === chosenWorkflow ||
    formDrafts?.[draftKeyOf(key)] !== undefined;
  const sentToJson = spec.fields
    .filter(
      (candidate) =>
        candidate.kind === 'workflow-inputs' && needsJson(candidate.key),
    )
    .map((candidate) => candidate.key);
  const sentToJsonKey = JSON.stringify(sentToJson);
  useEffect(() => {
    const keys: unknown = JSON.parse(sentToJsonKey);
    if (!Array.isArray(keys) || keys.length === 0) return;
    setJsonKept((current) => {
      const entries = Object.entries(current);
      let changed = false;
      for (const key of keys) {
        if (
          typeof key !== 'string' ||
          ownInput(current, key) === chosenWorkflow
        )
          continue;
        entries.push([key, chosenWorkflow]);
        changed = true;
      }
      return changed ? Object.fromEntries(entries) : current;
    });
  }, [sentToJsonKey, chosenWorkflow]);
  // Drafts are kept by `<action>/<input>`: one typed for another action
  // (Uses changed since) has no field here, so it's dropped.
  const draftKeyOf = (key: string): string => `${spec.action}/${key}`;
  // A field More inputs now edits (an expression, or a value it can't
  // show) has no draft here either: nothing would show it.
  const heldKeys = new Set(
    spec.fields
      .filter(
        (field) =>
          readActionSetupValue(field, inputs, heldInputs).kind === 'held',
      )
      .map((field) => draftKeyOf(field.key)),
  );
  // A workflow input's draft (`<action>/inputs:<name>`) belongs to its
  // field while the chosen workflow declares that input (or its inputs are
  // still loading): otherwise nothing shows it, so it holds no save.
  const ownDraft = (key: string): boolean => {
    const colon = key.indexOf(':');
    const fieldKey = colon < 0 ? key : key.slice(0, colon);
    if (!fieldKey.startsWith(`${spec.action}/`) || heldKeys.has(fieldKey))
      return false;
    const owner = spec.fields.find(
      (candidate) => draftKeyOf(candidate.key) === fieldKey,
    );
    // The inputs as JSON are shown while no declared inputs are, while
    // they hold text their fields can't keep, or while the box has a draft.
    const asJson = owner?.kind === 'workflow-inputs' && inputsAsJson(owner.key);
    if (colon < 0)
      return (
        owner?.kind !== 'workflow-inputs' ||
        asJson ||
        owner.declared === undefined ||
        owner.declared.kind === 'none' ||
        owner.declared.kind === 'error' ||
        owner.declared.kind === 'loading'
      );
    const name = key.slice(colon + 1);
    if (owner?.kind !== 'workflow-inputs' || asJson) return false;
    const declared = owner.declared;
    return (
      declared?.kind === 'loading' ||
      (declared?.kind === 'ready' &&
        declared.inputs.some((input) => input.name === name))
    );
  };
  // A draft for the chosen workflow's inputs is kept while that workflow
  // stays chosen, shown or not (its read failed, or it now loads again):
  // only choosing another workflow drops it (see `write`). Hidden, it holds
  // no save.
  const keepDraft = (key: string): boolean => {
    if (ownDraft(key)) return true;
    const colon = key.indexOf(':');
    const fieldKey = colon < 0 ? key : key.slice(0, colon);
    if (!fieldKey.startsWith(`${spec.action}/`) || heldKeys.has(fieldKey))
      return false;
    return spec.fields.some(
      (candidate) =>
        candidate.kind === 'workflow-inputs' &&
        draftKeyOf(candidate.key) === fieldKey,
    );
  };
  useEffect(() => {
    const foreign = (
      drafts: Readonly<Record<string, unknown>> | null,
    ): boolean =>
      drafts !== null && Object.keys(drafts).some((key) => !keepDraft(key));
    if (formDrafts !== null && foreign(formDrafts))
      setFormDrafts(prune(formDrafts, keepDraft));
    if (recordDrafts !== null && foreign(recordDrafts))
      setRecordDrafts(prune(recordDrafts, keepDraft));
    if (inputRowDrafts !== null && foreign(inputRowDrafts))
      setInputRowDrafts(prune(inputRowDrafts, keepDraft));
  });
  useParkedSetupDrafts(
    draftKey,
    (drafts) =>
      Object.keys(drafts.formDrafts ?? {}).some(ownDraft) ||
      Object.keys(drafts.recordDrafts ?? {}).some(ownDraft) ||
      Object.keys(drafts.inputRowDrafts ?? {}).some(ownDraft),
  );
  const pending =
    Object.keys(formDrafts ?? {}).some(ownDraft) ||
    Object.keys(recordDrafts ?? {}).some(ownDraft) ||
    Object.keys(inputRowDrafts ?? {}).some(ownDraft);
  usePendingWorkflowField(pending);

  const setError = (key: string, error: string | null): void =>
    setErrors((current) => {
      const next = { ...current };
      if (error === null) delete next[key];
      else next[key] = error;
      return next;
    });
  const setFormDraft = (key: string, text: string | null): void => {
    const next = { ...formDrafts };
    if (text === null) delete next[draftKeyOf(key)];
    else next[draftKeyOf(key)] = text;
    setFormDrafts(Object.keys(next).length > 0 ? next : null);
  };
  const setRecordDraft = (key: string, rows: Rows | null): void => {
    const next = { ...recordDrafts };
    if (rows === null) delete next[draftKeyOf(key)];
    else next[draftKeyOf(key)] = rows;
    setRecordDrafts(Object.keys(next).length > 0 ? next : null);
  };
  const setInputRowDraft = (
    key: string,
    rows: readonly RequestInputRow[] | null,
  ): void => {
    const next = { ...inputRowDrafts };
    if (rows === null) delete next[draftKeyOf(key)];
    else next[draftKeyOf(key)] = rows;
    setInputRowDrafts(Object.keys(next).length > 0 ? next : null);
  };
  // Inputs the action can't run together: refused when an edit brings that
  // about, not for a step that already had it.
  const introducedConflict = (next: WorkflowStepInputs): string | null => {
    const conflict = spec.conflict?.(next) ?? null;
    return conflict !== null && spec.conflict?.(inputs) === null
      ? conflict
      : null;
  };
  // Writes `next`, with every other draft that now fits: one refused only
  // because of other inputs (a body while the method was GET) is written
  // once an edit, here or in More inputs, makes it fit.
  const write = (next: WorkflowStepInputs, key?: string): void => {
    let written = next;
    const settled: string[] = [];
    for (const other of spec.fields) {
      const text = formDrafts?.[draftKeyOf(other.key)];
      if (other.key === key || text === undefined || readonly) continue;
      if (!ownDraft(draftKeyOf(other.key))) continue;
      const retried = setActionSetupField(other, written, text);
      if (!retried.ok || (spec.conflict?.(retried.inputs) ?? null) !== null)
        continue;
      written = retried.inputs;
      settled.push(other.key);
    }
    // The edited field's draft is written now, with any that settled.
    const done = key === undefined ? settled : [key, ...settled];
    // Another workflow chosen: inputs typed for the last one are dropped.
    const workflowChanged = spec.fields.some(
      (field) =>
        field.kind === 'workflow' && written[field.key] !== inputs[field.key],
    );
    const inputsFields = new Set(
      spec.fields
        .filter((field) => field.kind === 'workflow-inputs')
        .map((field) => draftKeyOf(field.key)),
    );
    const dropped = workflowChanged
      ? Object.keys(formDrafts ?? {}).filter(
          (draft) => draft.includes(':') || inputsFields.has(draft),
        )
      : [];
    if (
      dropped.length > 0 ||
      done.some((other) => formDrafts?.[draftKeyOf(other)] !== undefined)
    ) {
      const remaining = { ...formDrafts };
      for (const other of done) delete remaining[draftKeyOf(other)];
      for (const draft of dropped) delete remaining[draft];
      setFormDrafts(Object.keys(remaining).length > 0 ? remaining : null);
    }
    // Their reasons go with them.
    if (workflowChanged)
      setErrors((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([name]) =>
              !name.includes(':') && !inputsFields.has(draftKeyOf(name)),
          ),
        ),
      );
    if (settled.length > 0)
      setErrors((current) => {
        const cleared = { ...current };
        for (const other of settled) delete cleared[other];
        return cleared;
      });
    if (!sameWorkflowStepInputs(written, inputs)) onInputsChange(written);
  };
  // An edit that changes nothing writes nothing, so the draft stays clean.
  const commit = (edit: ActionSetupEdit, key: string): boolean => {
    if (!edit.ok) {
      setError(key, edit.reason);
      return false;
    }
    const conflict = introducedConflict(edit.inputs);
    if (conflict !== null) {
      setError(key, conflict);
      return false;
    }
    setError(key, null);
    write(edit.inputs, key);
    return true;
  };
  const applyMoreInputs = (
    next: Record<string, WorkflowStepInputValue>,
  ): string | null => {
    const conflict = introducedConflict(next);
    if (conflict !== null) return conflict;
    write(next);
    return null;
  };
  // What a field shows with no draft: typing back to it drops the draft.
  const shownWithoutDraft = (field: ActionSetupField): string => {
    const raw = inputs[field.key];
    if (
      (field.kind === 'text' || field.kind === 'textarea') &&
      field.unsetLabel !== undefined &&
      raw !== undefined
    )
      return String(raw);
    const value = readActionSetupValue(field, inputs, heldInputs);
    return value.kind === 'value' ? value.text : '';
  };
  // Text is written as it's typed while the action takes it; otherwise it
  // waits here with the reason. Text typed back to what the field showed
  // is no draft: it's dropped, so clearing a refused body leaves it unset.
  const typeInto = (field: ActionSetupField, text: string): void => {
    if (commit(setActionSetupField(field, inputs, text), field.key)) return;
    if (text === shownWithoutDraft(field)) {
      setFormDraft(field.key, null);
      setError(field.key, null);
      return;
    }
    setFormDraft(field.key, text);
  };

  // Why a draft the field itself would take is still refused: the inputs
  // its action can't run together.
  const draftConflict = (
    field: ActionSetupField,
    text: string,
  ): string | null => {
    const attempt = setActionSetupField(field, inputs, text);
    return attempt.ok ? (spec.conflict?.(attempt.inputs) ?? null) : null;
  };

  const notes = spec.notes?.(inputs) ?? [];

  const renderField = (field: ActionSetupField): ReactNode => {
    const value = readActionSetupValue(field, inputs, heldInputs);
    // A draft brought back after a card switch shows its reason again.
    const draftRows = recordDrafts?.[draftKeyOf(field.key)];
    const draftText = formDrafts?.[draftKeyOf(field.key)];
    const error =
      errors[field.key] ??
      (draftRows !== undefined
        ? actionSetupRecordProblem(
            draftRows,
            field.kind === 'record' ? field.checkRow : undefined,
          )
        : draftText !== undefined
          ? (actionSetupFieldProblem(field, draftText) ??
            draftConflict(field, draftText))
          : null);
    if (value.kind === 'held')
      return (
        <FormField
          key={field.key}
          label={field.label}
          description={field.description}
        >
          {() => <HeldValue text={value.text} />}
        </FormField>
      );
    const stored = value.kind === 'value' ? value.text : '';
    const draft = draftText;
    const testId = `action-setup-${field.key}`;
    switch (field.kind) {
      case 'text':
      case 'textarea':
      case 'integer': {
        // A field that keeps a blank value shows it, unset or not.
        const raw = inputs[field.key];
        const shown =
          draft ??
          (field.kind !== 'integer' &&
          field.unsetLabel !== undefined &&
          raw !== undefined
            ? String(raw)
            : stored);
        const unsaved = draft !== undefined ? '' : undefined;
        // Offered for a draft too, so a refused one (a body under GET) can
        // always be dropped as its reason says.
        const unset =
          field.kind !== 'integer' &&
          field.unsetLabel !== undefined &&
          (raw !== undefined || draft !== undefined) ? (
            <Button
              className="self-start"
              variant="ghost"
              size="compact"
              disabled={readonly}
              data-testid={`${testId}-unset`}
              onClick={(): void => {
                setFormDraft(field.key, null);
                setError(field.key, null);
                void commit(
                  setActionSetupField(field, inputs, undefined),
                  field.key,
                );
              }}
            >
              {field.unsetLabel}
            </Button>
          ) : null;
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={field.description}
            error={errorNode(error)}
          >
            {(control) => (
              <Stack gap="inline">
                {field.kind === 'textarea' ? (
                  <TextArea
                    {...control}
                    rows={4}
                    mono={field.mono === true}
                    value={shown}
                    placeholder={field.placeholder}
                    disabled={readonly}
                    data-testid={testId}
                    data-workflow-field-unsaved={unsaved}
                    onChange={(event): void =>
                      typeInto(field, event.target.value)
                    }
                  />
                ) : (
                  <TextInput
                    {...control}
                    mono={field.kind === 'integer' || field.mono === true}
                    inputMode={field.kind === 'integer' ? 'numeric' : undefined}
                    value={shown}
                    placeholder={field.placeholder}
                    disabled={readonly}
                    data-testid={testId}
                    data-workflow-field-unsaved={unsaved}
                    onChange={(event): void =>
                      typeInto(field, event.target.value)
                    }
                  />
                )}
                {unset}
              </Stack>
            )}
          </FormField>
        );
      }
      case 'select':
      case 'thinking': {
        const options =
          field.kind === 'select'
            ? field.options
            : field.levels.map((level) => ({ value: level, label: level }));
        const current =
          field.kind === 'select' && field.normalize !== undefined && stored
            ? field.normalize(stored)
            : stored;
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={field.description}
            error={errorNode(error)}
          >
            {(control) => (
              <Select
                {...control}
                value={current === '' ? DEFAULT_CHOICE : current}
                disabled={readonly}
                data-testid={testId}
                options={[
                  { value: DEFAULT_CHOICE, label: field.defaultLabel },
                  ...options,
                ]}
                onValueChange={(next): void => {
                  // A value read as one of the choices (`post`) stays as
                  // written until another is chosen.
                  if (next === current) return;
                  void commit(
                    setActionSetupField(
                      field,
                      inputs,
                      next === DEFAULT_CHOICE ? undefined : next,
                    ),
                    field.key,
                  );
                }}
              />
            )}
          </FormField>
        );
      }
      case 'slider': {
        const number = stored === '' ? field.defaultValue : Number(stored);
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={
              stored === ''
                ? `${String(number)}${field.unit ?? ''}, the default.`
                : `${String(number)}${field.unit ?? ''}`
            }
            error={errorNode(error)}
          >
            {() => (
              <Slider
                label={field.label}
                value={number - field.min}
                stops={field.max - field.min + 1}
                valueText={String(number)}
                disabled={readonly}
                dataTestId={testId}
                onChange={(stop): void => {
                  const next = String(field.min + stop);
                  if (next === stored) return;
                  void commit(
                    setActionSetupField(field, inputs, next),
                    field.key,
                  );
                }}
              />
            )}
          </FormField>
        );
      }
      case 'record': {
        // Rows as last shown while they still write the stored record: the
        // record's own key order puts names like `2fa` first, which would
        // move a row under the cursor.
        const shownRows = rowView[field.key];
        const rows: Rows =
          draftRows ??
          (shownRows !== undefined &&
          writeActionSetupRecord(shownRows) ===
            (stored === '' ? undefined : stored)
            ? shownRows
            : stored === ''
              ? []
              : (readActionSetupRecord(stored) ?? []));
        const writeRows = (next: Rows): void => {
          const problem = actionSetupRecordProblem(next, field.checkRow);
          if (problem !== null) {
            setError(field.key, problem);
            setRecordDraft(field.key, next);
            return;
          }
          setRecordDraft(field.key, null);
          setError(field.key, null);
          setRowView((current) => ({ ...current, [field.key]: next }));
          const nextInputs = setWorkflowStepInput(
            inputs,
            field.key,
            writeActionSetupRecord(next),
          );
          if (!sameWorkflowStepInputs(nextInputs, inputs))
            onInputsChange(nextInputs);
        };
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={field.description}
            error={errorNode(error)}
          >
            {() => (
              <Stack
                gap="inline"
                data-testid={testId}
                data-workflow-field-unsaved={
                  draftRows !== undefined ? '' : undefined
                }
              >
                {rows.map(([name, text], index) => (
                  <div
                    // Rows have no identity but their place.
                    key={String(index)}
                    className="flex items-center gap-2"
                  >
                    <TextInput
                      mono
                      aria-label={`${field.nameLabel} ${String(index + 1)}`}
                      className="min-w-0 flex-1"
                      value={name}
                      disabled={readonly}
                      onChange={(event): void =>
                        writeRows(
                          rows.map((row, at) =>
                            at === index ? [event.target.value, row[1]] : row,
                          ),
                        )
                      }
                    />
                    <TextInput
                      mono
                      aria-label={`${field.valueLabel} ${String(index + 1)}`}
                      className="min-w-0 flex-1"
                      value={text}
                      disabled={readonly}
                      onChange={(event): void =>
                        writeRows(
                          rows.map((row, at) =>
                            at === index ? [row[0], event.target.value] : row,
                          ),
                        )
                      }
                    />
                    <Button
                      variant="ghost"
                      size="compact"
                      aria-label={`Remove ${field.nameLabel.toLowerCase()} ${String(index + 1)}`}
                      disabled={readonly}
                      onClick={(): void =>
                        writeRows(rows.filter((_, at) => at !== index))
                      }
                    >
                      <CloseIcon size="sm" aria-hidden="true" />
                    </Button>
                  </div>
                ))}
                <Button
                  className="self-start"
                  variant="ghost"
                  size="compact"
                  disabled={readonly}
                  data-testid={`${testId}-add`}
                  onClick={(): void => writeRows([...rows, ['', '']])}
                >
                  <PlusIcon size="sm" aria-hidden="true" />
                  Add {field.nameLabel.toLowerCase()}
                </Button>
              </Stack>
            )}
          </FormField>
        );
      }
      case 'input-rows': {
        const draftInputRows = inputRowDrafts?.[draftKeyOf(field.key)];
        // Rows as last shown while they still write the stored fields, so
        // a type switched and back keeps its choices.
        const shownRows = inputRowView[field.key];
        const rows =
          draftInputRows ??
          (shownRows !== undefined &&
          writeRequestInputRows(shownRows) ===
            (stored === '' ? undefined : stored)
            ? shownRows
            : stored === ''
              ? []
              : (readRequestInputRows(stored) ?? []));
        const writeRows = (next: readonly RequestInputRow[]): void => {
          if (
            requestInputRowProblems(next).some((problem) => problem !== null)
          ) {
            setError(field.key, null);
            setInputRowDraft(field.key, next);
            return;
          }
          const written = writeRequestInputRows(next);
          // Written by this layout, so it reads back as JSON.
          const parsed: unknown =
            written === undefined ? undefined : JSON.parse(written);
          if (written !== undefined && confirmInputRows?.(parsed) === false) {
            setError(field.key, REQUEST_INPUT_REFUSALS.refused);
            setInputRowDraft(field.key, next);
            return;
          }
          setInputRowDraft(field.key, null);
          setError(field.key, null);
          setInputRowView((current) => ({ ...current, [field.key]: next }));
          const nextInputs = setWorkflowStepInput(inputs, field.key, written);
          if (!sameWorkflowStepInputs(nextInputs, inputs))
            onInputsChange(nextInputs);
        };
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={field.description}
            error={errorNode(errors[field.key])}
          >
            {() => (
              <div
                data-workflow-field-unsaved={
                  draftInputRows !== undefined ? '' : undefined
                }
              >
                <RequestInputRows
                  rows={rows}
                  problems={requestInputRowProblems(rows)}
                  onRowsChange={writeRows}
                  readonly={readonly}
                  testId={testId}
                />
              </div>
            )}
          </FormField>
        );
      }
      case 'workflow': {
        const workflows = field.workflows;
        const loaded = workflows !== undefined && workflows !== 'loading';
        const listed: readonly ActionSetupOption[] =
          workflows !== undefined && workflows !== 'loading' ? workflows : [];
        // The child resolver trims a reference (`pipelineRef?.trim()`), so
        // spaces around one still name its listed workflow; it's kept as
        // typed.
        const ref = stored.trim();
        const at = listed.findIndex((option) => option.value === ref);
        const unlisted = ref !== '' && at < 0;
        // A reference the list doesn't have is typed, like one picked as
        // Another workflow. So is a pending draft: it holds Save, so its
        // field stays shown after a card switch.
        const typing =
          customRef[field.key] === true ||
          draftText !== undefined ||
          (unlisted && field.workflows !== 'loading');
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={
              field.workflows === 'loading'
                ? 'Loading workflows…'
                : field.description
            }
            error={typing ? undefined : errorNode(error)}
          >
            {(control) => (
              <Stack gap="inline">
                <Select
                  {...control}
                  value={
                    typing || (unlisted && !loaded)
                      ? UNLISTED_CHOICE
                      : ref === ''
                        ? DEFAULT_CHOICE
                        : `${WORKFLOW_CHOICE}${String(at)}`
                  }
                  disabled={readonly}
                  data-testid={testId}
                  options={[
                    { value: DEFAULT_CHOICE, label: field.defaultLabel },
                    // Workflow names are authored, and their IDs are never
                    // recorded: they're chosen by their place.
                    ...listed.map((option, index) => ({
                      value: `${WORKFLOW_CHOICE}${String(index)}`,
                      label: option.label,
                      maskInReplay: true,
                    })),
                    { value: UNLISTED_CHOICE, label: 'Another workflow' },
                  ]}
                  onValueChange={(next): void => {
                    if (next === UNLISTED_CHOICE) {
                      setCustomRef((current) => ({
                        ...current,
                        [field.key]: true,
                      }));
                      return;
                    }
                    const chosen = next.startsWith(WORKFLOW_CHOICE)
                      ? listed[Number(next.slice(WORKFLOW_CHOICE.length))]
                      : undefined;
                    if (next !== DEFAULT_CHOICE && chosen === undefined) return;
                    setCustomRef((current) => {
                      const rest = { ...current };
                      delete rest[field.key];
                      return rest;
                    });
                    setFormDraft(field.key, null);
                    if ((chosen?.value ?? '') === ref) {
                      setError(field.key, null);
                      return;
                    }
                    void commit(
                      setActionSetupField(field, inputs, chosen?.value),
                      field.key,
                    );
                  }}
                />
                {typing ? (
                  <FormField
                    label="Reference"
                    description="A saved workflow’s ID, or a workflow file’s path."
                    error={errorNode(error)}
                  >
                    {(reference) => (
                      <TextInput
                        {...reference}
                        mono
                        value={draftText ?? stored}
                        placeholder="deploy.yaml"
                        disabled={readonly}
                        data-testid={`${testId}-reference`}
                        data-workflow-field-unsaved={
                          draftText !== undefined ? '' : undefined
                        }
                        onChange={(event): void => {
                          // Typed into, it stays a reference until another
                          // choice is picked, even emptied.
                          setCustomRef((current) => ({
                            ...current,
                            [field.key]: true,
                          }));
                          typeInto(field, event.target.value);
                        }}
                      />
                    )}
                  </FormField>
                ) : null}
              </Stack>
            )}
          </FormField>
        );
      }
      case 'workflow-inputs': {
        const declared = field.declared ?? { kind: 'none' };
        const values =
          readWorkflowInputs(stored === '' ? undefined : stored) ?? {};
        const subKey = (name: string): string => `${field.key}:${name}`;
        // Built from entries, so an input named `__proto__` is kept as one.
        const draftEntries: [string, string][] = [];
        const problemEntries: [string, string][] = [];
        const inputsDeclared = declared.kind === 'ready' ? declared.inputs : [];
        for (const input of inputsDeclared) {
          const text = formDrafts?.[draftKeyOf(subKey(input.name))];
          if (text !== undefined) draftEntries.push([input.name, text]);
          const problem =
            errors[subKey(input.name)] ??
            (text === undefined ? null : workflowInputProblem(input, text));
          if (problem !== null) problemEntries.push([input.name, problem]);
        }
        const drafts = Object.fromEntries(draftEntries);
        const problems = Object.fromEntries(problemEntries);
        const writeValues = (
          next: Readonly<Record<string, WorkflowInputValue>>,
        ): void => {
          const nextInputs = setWorkflowStepInput(
            inputs,
            field.key,
            writeWorkflowInputs(next),
          );
          if (!sameWorkflowStepInputs(nextInputs, inputs))
            onInputsChange(nextInputs);
        };
        const onType = (input: WorkflowInputSpec, text: string): void => {
          const key = subKey(input.name);
          const next = setWorkflowInputValue(values, input, text);
          if (next === null) {
            if (
              text === workflowInputShown(input, ownInput(values, input.name))
            ) {
              setFormDraft(key, null);
              setError(key, null);
              return;
            }
            setFormDraft(key, text);
            setError(key, workflowInputProblem(input, text));
            return;
          }
          setFormDraft(key, null);
          setError(key, null);
          setNumberText((current) => {
            const rest = { ...current };
            if (input.type === 'number' && text.trim() !== '') rest[key] = text;
            else delete rest[key];
            return rest;
          });
          writeValues(next);
        };
        const undeclared =
          declared.kind === 'ready'
            ? undeclaredWorkflowInputs(values, declared.inputs)
            : [];
        // A carriage return its field can't keep: the JSON box keeps it.
        const crHeld = workflowInputsNeedJson(
          stored === '' ? undefined : stored,
        );
        const status =
          crHeld && declared.kind === 'ready'
            ? 'An input has a carriage return its field can’t keep, so the inputs are written as JSON.'
            : declared.kind === 'none'
              ? 'Choose a workflow to set its inputs by name, or write them as JSON.'
              : declared.kind === 'loading'
                ? 'Loading this workflow’s inputs…'
                : declared.kind === 'error'
                  ? declared.message
                  : declared.inputs.length === 0
                    ? 'This workflow declares no inputs.'
                    : null;
        // With no declared inputs to show, the whole object is edited as
        // JSON, so every input stays editable.
        const asJson =
          inputsAsJson(field.key) ||
          declared.kind === 'none' ||
          declared.kind === 'error';
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={status ?? undefined}
            error={asJson ? errorNode(error) : undefined}
          >
            {(control) =>
              asJson ? (
                <TextArea
                  {...control}
                  mono
                  rows={4}
                  value={draftText ?? stored}
                  placeholder='{"branch": "main"}'
                  disabled={readonly}
                  data-testid={`${testId}-json`}
                  data-workflow-field-unsaved={
                    draftText !== undefined ? '' : undefined
                  }
                  onChange={(event): void =>
                    typeInto(field, event.target.value)
                  }
                />
              ) : (
                <Stack gap="section">
                  <WorkflowInputFields
                    declared={inputsDeclared}
                    values={values}
                    drafts={drafts}
                    typed={Object.fromEntries(
                      inputsDeclared.flatMap((input) => {
                        const text = numberText[subKey(input.name)];
                        return text !== undefined &&
                          Number(text.trim()) === ownInput(values, input.name)
                          ? [[input.name, text]]
                          : [];
                      }),
                    )}
                    problems={problems}
                    onType={onType}
                    onUseDefault={(input): void =>
                      writeValues(removeWorkflowInput(values, input.name))
                    }
                    readonly={readonly}
                    testId={testId}
                  />
                  {undeclared.length > 0 ? (
                    <Stack gap="inline" data-testid={`${testId}-undeclared`}>
                      <span id={`${idBase}-remove`} hidden>
                        Remove input
                      </span>
                      <span className="text-xs text-pretty fg-tertiary">
                        {/* `resolvePipelineInputs` refuses a name the
                            workflow doesn't declare. */}
                        The workflow refuses inputs it doesn’t declare. Remove
                        these:
                      </span>
                      {undeclared.map((name, index) => (
                        <div key={name} className="flex items-center gap-2">
                          <span
                            id={`${idBase}-undeclared-${String(index)}`}
                            className={`min-w-0 flex-1 truncate font-mono text-xs ${REPLAY_BLOCK_CLASS}`}
                          >
                            {name}: {workflowInputText(ownInput(values, name))}
                          </span>
                          <Button
                            variant="ghost"
                            size="compact"
                            // Named by the blocked text beside it: an input's
                            // name is authored, and never recorded.
                            aria-labelledby={`${idBase}-remove ${idBase}-undeclared-${String(index)}`}
                            data-testid={`${testId}-remove-${String(index)}`}
                            disabled={readonly}
                            onClick={(): void =>
                              writeValues(removeWorkflowInput(values, name))
                            }
                          >
                            <CloseIcon size="sm" aria-hidden="true" />
                          </Button>
                        </div>
                      ))}
                    </Stack>
                  ) : null}
                </Stack>
              )
            }
          </FormField>
        );
      }
      case 'model':
        return (
          <FormField
            key={field.key}
            label={field.label}
            description={field.description}
            error={errorNode(error)}
          >
            {() => (
              <div data-testid={testId}>
                {renderModelPicker({
                  model: stored === '' ? undefined : stored,
                  defaultLabel: field.defaultLabel,
                  disabled: readonly,
                  select: (next): void => {
                    if (
                      field.claudeOnly === true &&
                      next !== undefined &&
                      runsOnClaude?.(next) === false
                    ) {
                      setError(field.key, ACTION_SETUP_CLAUDE_ONLY);
                      return;
                    }
                    void commit(
                      setActionSetupField(field, inputs, next),
                      field.key,
                    );
                  },
                })}
              </div>
            )}
          </FormField>
        );
    }
  };

  return (
    <Stack gap="section" data-testid="action-setup">
      {spec.fields.map(renderField)}
      {notes.map((note) => (
        <span key={note} className="text-xs text-pretty fg-tertiary">
          {note}
        </span>
      ))}
      {extra}
      <Divider />
      <div className="flex flex-col gap-1">
        <Disclosure
          label="More inputs"
          hint={
            moreInputsCount === 0
              ? 'None set'
              : `${String(moreInputsCount)} set`
          }
          dataTestId="action-setup-more"
        >
          {moreInputs(applyMoreInputs)}
        </Disclosure>
        {action !== undefined ? (
          <Disclosure label="Action" dataTestId="action-setup-action">
            {action}
          </Disclosure>
        ) : null}
      </div>
    </Stack>
  );
}

const DEFAULT_CHOICE = '__default__';
const WORKFLOW_CHOICE = 'workflow:';
const UNLISTED_CHOICE = '__unlisted__';

/** The entries `keep` names. */
function prune<T>(
  record: Readonly<Record<string, T>>,
  keep: (key: string) => boolean,
): Readonly<Record<string, T>> | null {
  const kept = Object.fromEntries(
    Object.entries(record).filter(([key]) => keep(key)),
  );
  return Object.keys(kept).length > 0 ? kept : null;
}
