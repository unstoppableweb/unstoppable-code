'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  Button,
  ChoiceField,
  Disclosure,
  FieldError,
  FormField,
  Heading,
  Select,
  Stack,
  TextArea,
  TextInput,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { CloseIcon, PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_DESIGNER_ENTRY_LABELS,
  type WorkflowDesignerEntry,
} from './WorkflowTriggerPanel';

/** The comparisons the rule builder offers (CAN-7836). */
export type WorkflowStepRuleOperator =
  | 'is'
  | 'is-not'
  | 'contains'
  | 'greater-than';

/** `[value] [operator] [literal]`, as the host reads it from the condition. */
export interface WorkflowStepRule {
  readonly value: string;
  readonly operator: WorkflowStepRuleOperator;
  readonly literal: string;
}

/** What a step's condition holds besides an entry filter. */
export type WorkflowStepConditionRest =
  | { readonly kind: 'none' }
  | { readonly kind: 'rule'; readonly rule: WorkflowStepRule }
  | { readonly kind: 'text'; readonly text: string };

/** A step's condition as Settings shows it. */
export interface WorkflowStepConditionModel {
  /**
   * The entries the step runs from: null in `selected` for every way the
   * workflow starts. The whole field is null where Settings doesn't offer
   * entry filters (one entry, or another workflow can start it).
   */
  readonly entries: {
    readonly offered: readonly WorkflowDesignerEntry[];
    readonly selected: readonly WorkflowDesignerEntry[] | null;
  } | null;
  readonly rest: WorkflowStepConditionRest;
  /** The rest as condition text, to edit as text. Authored. */
  readonly restText: string;
  /**
   * The condition checks how the workflow started in a way Settings
   * doesn't write: shown as written, and edited in YAML (CAN-7836).
   */
  readonly locked?: boolean;
}

export interface WorkflowStepSettingsProps {
  readonly name: string;
  readonly onNameChange: (name: string) => void;
  readonly id: string;
  /** Applies a new step ID, returning why it was refused, or null. */
  readonly onIdChange: (id: string) => string | null;
  readonly condition: WorkflowStepConditionModel;
  /** Applies a new condition, returning why it was refused, or null. */
  readonly onConditionChange: (next: {
    readonly entries: readonly WorkflowDesignerEntry[] | null;
    readonly rest: WorkflowStepConditionRest;
  }) => string | null;
  /** Minutes, or `''` for none. */
  readonly timeout: string;
  readonly onTimeoutChange: (value: string) => void;
  readonly continueOnError: boolean;
  readonly onContinueOnErrorChange: (next: boolean) => void;
  /** The owning job's retries and iterations, as the host edits them. */
  readonly job: ReactNode;
  /** Environment and the other settings, under a disclosure. */
  readonly more?: ReactNode;
  readonly readonly?: boolean;
}

const OPERATORS: readonly {
  readonly value: WorkflowStepRuleOperator;
  readonly label: string;
}[] = [
  { value: 'is', label: 'is' },
  { value: 'is-not', label: 'is not' },
  { value: 'contains', label: 'contains' },
  { value: 'greater-than', label: 'is greater than' },
];

/**
 * Marks a field that applies what it shows when it loses focus. A host that
 * saves from a shortcut moves focus out of it first, so the save includes it
 * (CAN-7836).
 */
export const WORKFLOW_COMMIT_ON_BLUR_SELECTOR = '[data-commit-on-blur]';
const WORKFLOW_COMMIT_ON_BLUR_DIRTY_SELECTOR = '[data-commit-on-blur="dirty"]';

/**
 * Whether a commit-on-blur field currently holds uncommitted text and has
 * focus. While it does, undo and redo belong to the field itself; once clean,
 * undo and redo return to workflow history.
 */
export function workflowCommitOnBlurFieldFocused(
  view: Window = window,
): boolean {
  const active = view.document.activeElement;
  // So does a field in a draft not yet applied (a prompt or schema typed
  // in Setup): native undo keeps its text.
  return (
    active instanceof HTMLElement &&
    (active.matches(WORKFLOW_COMMIT_ON_BLUR_DIRTY_SELECTOR) ||
      active.closest('[data-workflow-field-unsaved]') !== null)
  );
}

const pendingWorkflowFields = new Set<symbol>();
const pendingWorkflowFieldListeners = new Set<() => void>();
const revealPendingWorkflowFieldListeners = new Set<() => void>();

function notifyPendingWorkflowFields(): void {
  for (const listener of pendingWorkflowFieldListeners) listener();
}

export function subscribeRevealPendingWorkflowFields(
  listener: () => void,
): () => void {
  revealPendingWorkflowFieldListeners.add(listener);
  return (): void => {
    revealPendingWorkflowFieldListeners.delete(listener);
  };
}

/** Asks mounted details panels to reveal the tab holding a blocking pending field. */
export function revealPendingWorkflowFields(): void {
  for (const listener of revealPendingWorkflowFieldListeners) listener();
}

/** Pending drafts left on a card no longer shown, by the step they're for. */
const parkedWorkflowFields = new Map<object, symbol>();

/**
 * Keeps a draft left on a card that is no longer shown (a prompt or schema
 * typed in Setup) counted as pending under `key`, the step it belongs to:
 * a save waits for it, and leaving the editor asks first. It stays until
 * the card shows the draft again, or the host releases it.
 */
export function parkPendingWorkflowField(key: object): void {
  if (parkedWorkflowFields.has(key)) return;
  const token = Symbol('parked-workflow-field');
  parkedWorkflowFields.set(key, token);
  pendingWorkflowFields.add(token);
  notifyPendingWorkflowFields();
}

export function unparkPendingWorkflowField(key: object): void {
  const token = parkedWorkflowFields.get(key);
  if (token === undefined) return;
  parkedWorkflowFields.delete(key);
  if (pendingWorkflowFields.delete(token)) notifyPendingWorkflowFields();
}

/** The steps that hold a parked draft, oldest first. */
export function parkedPendingWorkflowFieldKeys(): readonly object[] {
  return [...parkedWorkflowFields.keys()];
}

/** Whether a pending field is shown now, not only parked. */
export function hasShownPendingWorkflowFields(): boolean {
  return pendingWorkflowFields.size > parkedWorkflowFields.size;
}

/**
 * Releases each parked draft whose step `keep` doesn't name: one the
 * workflow no longer has (an edit, removal or undo replaced it), or all of
 * them when the editor closes.
 */
export function releaseParkedWorkflowFields(
  keep: (key: object) => boolean,
): void {
  for (const key of [...parkedWorkflowFields.keys()])
    if (!keep(key)) unparkPendingWorkflowField(key);
}

/**
 * Whether any mounted commit-on-blur workflow field holds uncommitted text
 * that has not reached the draft yet (CAN-7836).
 */
export function hasPendingWorkflowFieldEdits(): boolean {
  return pendingWorkflowFields.size > 0;
}

export function subscribePendingWorkflowFieldEdits(
  listener: () => void,
): () => void {
  pendingWorkflowFieldListeners.add(listener);
  return (): void => {
    pendingWorkflowFieldListeners.delete(listener);
  };
}

export function useHasPendingWorkflowFieldEdits(): boolean {
  return useSyncExternalStore(
    subscribePendingWorkflowFieldEdits,
    hasPendingWorkflowFieldEdits,
    (): boolean => false,
  );
}

/**
 * Marks a commit-on-blur field as holding uncommitted edits while `dirty` is
 * true, so unsaved-changes guards and window-close prompts know before blur.
 */
export function usePendingWorkflowField(dirty: boolean): void {
  const tokenRef = useRef<symbol | null>(null);
  useEffect((): (() => void) | undefined => {
    if (!dirty) return undefined;
    const token = tokenRef.current ?? Symbol('pending-workflow-field');
    tokenRef.current = token;
    pendingWorkflowFields.add(token);
    notifyPendingWorkflowFields();
    return (): void => {
      if (pendingWorkflowFields.delete(token)) notifyPendingWorkflowFields();
    };
  }, [dirty]);
}

/**
 * Moves focus out of a field that applies what it shows when it loses focus,
 * so its edit reaches the draft, and resolves once that edit has rendered.
 * Every save that a key or command starts calls it first. Returns the field,
 * to give focus back to, or null when no such field had focus.
 */
export async function commitFocusedWorkflowField(
  view: Window = window,
): Promise<HTMLElement | null> {
  const active = view.document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    !active.matches(WORKFLOW_COMMIT_ON_BLUR_SELECTOR)
  )
    return null;
  active.blur();
  await new Promise<void>((resolve) => {
    view.setTimeout(resolve, 0);
  });
  return active;
}

const EMPTY_RULE: WorkflowStepRule = {
  value: '',
  operator: 'is',
  literal: '',
};

/**
 * A step's Settings tab (CAN-7836 phase 02): its name and ID, "Run only if"
 * as a rule or text, the entries it runs from, its timeout and continue on
 * error, and the owning job's retries and iterations. Every field calls the
 * host, which applies it to the draft or says why it can't.
 */
export function WorkflowStepSettings({
  name,
  onNameChange,
  id,
  onIdChange,
  condition,
  onConditionChange,
  timeout,
  onTimeoutChange,
  continueOnError,
  onContinueOnErrorChange,
  job,
  more,
  readonly = false,
}: WorkflowStepSettingsProps): JSX.Element {
  // The ID applies as it is typed, like today's panel; refused text goes
  // back to the step's ID when the field loses focus.
  const [idDraft, setIdDraft] = useState(id);
  const [idError, setIdError] = useState<string | null>(null);
  const shownId = useRef(id);
  if (shownId.current !== id) {
    shownId.current = id;
    setIdDraft(id);
    setIdError(null);
  }

  // A refusal shows beside the field that asked for the change, and each
  // field keeps its own: a rule still shown unapplied keeps saying why
  // whatever happens to the entries, and the other way round.
  const [entriesError, setEntriesError] = useState<string | null>(null);
  const [restError, setRestError] = useState<string | null>(null);

  const entries = condition.entries;
  const restLabel = entries ? 'Also only if' : 'Run only if';

  return (
    <Stack gap="section" data-testid="workflow-step-settings">
      <FormField label="Name">
        {(control) => (
          <TextInput
            {...control}
            value={name}
            placeholder="Name this step"
            disabled={readonly}
            data-testid="workflow-step-settings-name"
            onChange={(event): void => onNameChange(event.target.value)}
          />
        )}
      </FormField>
      <FormField
        label="Step ID"
        description="Later steps use this ID to read the step’s outputs. You can’t change it while another step uses it."
        error={
          idError === null ? undefined : (
            // It can quote another step's authored name: never recorded.
            <span className={REPLAY_BLOCK_CLASS}>{idError}</span>
          )
        }
      >
        {(control) => (
          <TextInput
            {...control}
            mono
            value={idDraft}
            placeholder="step_id"
            disabled={readonly}
            data-testid="workflow-step-settings-id"
            onChange={(event): void => {
              const value = event.target.value;
              setIdDraft(value);
              const refused = value.trim() === id ? null : onIdChange(value);
              setIdError(
                refused === null
                  ? null
                  : `${refused} The step keeps ${id ? `the ID “${id}”` : 'no ID'}.`,
              );
            }}
            onBlur={(): void => {
              if (idError === null) return;
              setIdDraft(id);
              setIdError(null);
            }}
          />
        )}
      </FormField>

      {condition.locked === true ? (
        <FormField
          label="Run only if"
          description="This condition checks how the workflow starts in a way Settings can’t change. Edit it in YAML."
        >
          {(control) => (
            <TextArea
              {...control}
              mono
              rows={3}
              value={condition.restText}
              disabled
              data-testid="workflow-step-settings-condition-locked"
            />
          )}
        </FormField>
      ) : null}
      {condition.locked !== true && entries ? (
        <EntryChoice
          offered={entries.offered}
          selected={entries.selected}
          disabled={readonly}
          error={entriesError}
          onChange={(selected): void => {
            const refused = onConditionChange({
              entries: selected,
              rest: condition.rest,
            });
            setEntriesError(refused);
          }}
        />
      ) : null}

      {condition.locked === true ? null : (
        <ConditionField
          label={restLabel}
          rest={condition.rest}
          restText={condition.restText}
          error={restError}
          disabled={readonly}
          onApply={(rest): boolean => {
            const refused = onConditionChange({
              entries: entries?.selected ?? null,
              rest,
            });
            setRestError(refused);
            return refused === null;
          }}
          onDiscard={(): void => setRestError(null)}
        />
      )}

      <div className="grid grid-cols-2 items-end gap-3">
        <FormField label="Timeout">
          {(control) => (
            <TextInput
              {...control}
              type="number"
              min="0"
              value={timeout}
              placeholder="None"
              trailing="minutes"
              disabled={readonly}
              data-testid="workflow-step-settings-timeout"
              onChange={(event): void => onTimeoutChange(event.target.value)}
            />
          )}
        </FormField>
        <div className="flex h-9 items-center justify-between gap-3 text-s fg-primary">
          Continue on error
          <ToggleSwitch
            checked={continueOnError}
            label="Continue on error"
            disabled={readonly}
            dataTestId="workflow-step-settings-continue"
            onChange={onContinueOnErrorChange}
          />
        </div>
      </div>

      <Stack gap="inline">
        <Heading level={3} variant="label">
          Job
        </Heading>
        <span className="text-xs text-pretty fg-tertiary">
          Retries and iterations apply to every step in this job.
        </span>
        {job}
      </Stack>

      {more ? (
        <Disclosure label="Environment and more">{more}</Disclosure>
      ) : null}
    </Stack>
  );
}

function EntryChoice({
  offered,
  selected,
  error,
  disabled,
  onChange,
}: {
  readonly offered: readonly WorkflowDesignerEntry[];
  readonly selected: readonly WorkflowDesignerEntry[] | null;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly onChange: (next: readonly WorkflowDesignerEntry[] | null) => void;
}): JSX.Element {
  // "Only some of them" opens the list with nothing chosen yet, so any one
  // entry can be picked first. Until one is, the step still runs every way.
  const [picking, setPicking] = useState(false);
  const every = selected === null && !picking;
  // Each Settings panel's choice is its own radio group.
  const group = `workflow-step-entries-${useId()}`;
  const chosen = selected ?? [];
  const errorId = useId();
  const choose = (next: readonly WorkflowDesignerEntry[] | null): void => {
    setPicking(false);
    onChange(next);
  };
  return (
    <Stack gap="inline" data-testid="workflow-step-settings-entries">
      <Heading level={3} variant="label">
        Runs when started from
      </Heading>
      <ChoiceField
        kind="radio"
        name={group}
        label="Every way it starts"
        checked={every}
        disabled={disabled}
        onChange={(): void => {
          if (selected === null) setPicking(false);
          else choose(null);
        }}
      />
      <ChoiceField
        kind="radio"
        name={group}
        label="Only some of them"
        checked={!every}
        disabled={disabled}
        onChange={(): void => setPicking(true)}
      />
      {every ? null : (
        <div className="flex flex-col gap-1 pl-6">
          {offered.map((entry) => (
            <ChoiceField
              key={entry}
              label={WORKFLOW_DESIGNER_ENTRY_LABELS[entry]}
              checked={chosen.includes(entry)}
              disabled={disabled}
              data-testid={`workflow-step-settings-entry-${entry}`}
              onChange={(event): void => {
                const next = event.target.checked
                  ? [...chosen, entry]
                  : chosen.filter((other) => other !== entry);
                // None left, or all of them, means every way it starts.
                choose(
                  next.length === 0 || next.length === offered.length
                    ? null
                    : next,
                );
              }}
            />
          ))}
          {selected === null ? (
            <span className="text-xs text-pretty fg-tertiary">
              Choose at least one. Until then, it runs every way it starts.
            </span>
          ) : null}
        </div>
      )}
      {error !== null ? (
        <FieldError id={errorId} data-testid="workflow-step-settings-error">
          {/* It can quote a step's name: never recorded. */}
          <span className={REPLAY_BLOCK_CLASS}>{error}</span>
        </FieldError>
      ) : null}
    </Stack>
  );
}

function ConditionField({
  label,
  rest,
  restText,
  error,
  disabled,
  onApply,
  onDiscard,
}: {
  readonly label: string;
  readonly rest: WorkflowStepConditionRest;
  readonly restText: string;
  readonly error: string | null;
  readonly disabled: boolean;
  /** Applies a condition; false when the host refused it. */
  readonly onApply: (rest: WorkflowStepConditionRest) => boolean;
  /** The field set aside a draft it didn't apply: its refusal goes too. */
  readonly onDiscard: () => void;
}): JSX.Element {
  const [mode, setMode] = useState<'none' | 'rule' | 'text'>(rest.kind);
  const [rule, setRule] = useState<WorkflowStepRule>(
    rest.kind === 'rule' ? rest.rule : EMPTY_RULE,
  );
  const [literalSet, setLiteralSet] = useState<boolean>(rest.kind === 'rule');
  const [text, setText] = useState(restText);
  // A condition changed elsewhere (undo, YAML, the assistant) starts the
  // field again; one this field just applied keeps what the person typed.
  const shownText = useRef(restText);
  if (shownText.current !== restText) {
    shownText.current = restText;
    const applied =
      (mode === 'rule' &&
        rest.kind === 'rule' &&
        rest.rule.value === rule.value &&
        rest.rule.operator === rule.operator &&
        rest.rule.literal === rule.literal) ||
      (mode === 'text' && text === restText);
    if (!applied) {
      setMode(rest.kind);
      setRule(rest.kind === 'rule' ? rest.rule : EMPTY_RULE);
      setLiteralSet(rest.kind === 'rule');
      setText(restText);
    }
  }
  const errorId = useId();
  const baseRule = rest.kind === 'rule' ? rest.rule : EMPTY_RULE;
  const pendingEdit =
    !disabled &&
    ((mode === 'text' && text !== restText) ||
      (mode === 'rule' &&
        (rule.value !== baseRule.value ||
          rule.literal !== baseRule.literal ||
          (rest.kind === 'rule' && rule.operator !== baseRule.operator))));
  usePendingWorkflowField(pendingEdit);

  // Typing changes only the field. What it shows applies when the field
  // loses focus or on Enter (a save made with the shortcut moves focus out
  // first), so a half-typed condition never reaches the draft. A refused
  // one stays in the field beside its refusal, and the step keeps the
  // condition it had.
  const commit = (
    next: WorkflowStepConditionRest,
    unchanged: boolean,
  ): void => {
    if (unchanged) onDiscard();
    else onApply(next);
  };
  const commitText = (): void => {
    const trimmed = text.trim();
    if (trimmed === '' && restText === '') {
      setText('');
      onDiscard();
      return;
    }
    commit(
      trimmed === '' ? { kind: 'none' } : { kind: 'text', text },
      text === restText,
    );
  };
  // A rule with no value applies nothing: the step keeps its condition,
  // and the field says so.
  // A rule applies only once it's whole: a value to check and something to
  // compare it with. Until then the step keeps its condition, and the field
  // says what's missing.
  const [missing, setMissing] = useState<'value' | 'literal' | null>(null);
  const commitRule = (next: WorkflowStepRule): void => {
    const unchanged =
      rest.kind === 'rule' &&
      rest.rule.value === next.value &&
      rest.rule.operator === next.operator &&
      rest.rule.literal === next.literal;
    const gap =
      next.value.trim() === ''
        ? 'value'
        : next.literal === '' && !literalSet && !unchanged
          ? 'literal'
          : null;
    setMissing(gap);
    if (gap !== null) {
      onDiscard();
      return;
    }
    commit({ kind: 'rule', rule: next }, unchanged);
  };
  const onEnter =
    (apply: () => void) =>
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.key !== 'Enter' || event.shiftKey) return;
      event.preventDefault();
      apply();
    };

  // Text starts from the condition as stored, never an older draft. A rule
  // shown but refused isn't stored: it's set aside, with its refusal.
  const writeAsText = (): void => {
    setText(restText);
    setMissing(null);
    setMode('text');
    onDiscard();
  };

  const errorNode =
    error !== null ? (
      // It can quote a step's ID or a job's: never recorded.
      <span className={REPLAY_BLOCK_CLASS}>{error}</span>
    ) : missing === null ? undefined : (
      `${missing === 'value' ? 'Enter a value to check' : 'Enter what to compare it with'}${rest.kind === 'none' ? '.' : ', or remove the condition. Until then, the step keeps the condition it has.'}`
    );

  if (mode === 'none')
    return (
      <Stack gap="inline">
        <Heading level={3} variant="label">
          {label}
        </Heading>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="compact"
            disabled={disabled}
            data-testid="workflow-step-settings-add-condition"
            onClick={(): void => {
              setRule(EMPTY_RULE);
              setLiteralSet(false);
              setMissing(null);
              setMode('rule');
            }}
          >
            <PlusIcon size="sm" aria-hidden="true" />
            Add a condition
          </Button>
          <Button
            variant="ghost"
            size="compact"
            disabled={disabled}
            onClick={writeAsText}
          >
            Write it as text
          </Button>
        </div>
        {errorNode ? (
          <FieldError id={errorId} data-testid="workflow-step-settings-error">
            {errorNode}
          </FieldError>
        ) : null}
      </Stack>
    );

  if (mode === 'text')
    return (
      <FormField
        label={label}
        description="The step runs only when this expression is true. If the rule builder can’t show it, it stays as written."
        error={errorNode}
      >
        {(control) => (
          <TextArea
            {...control}
            mono
            rows={3}
            value={text}
            disabled={disabled}
            data-testid="workflow-step-settings-condition-text"
            data-commit-on-blur={text !== restText ? 'dirty' : ''}
            onChange={(event): void => setText(event.target.value)}
            onBlur={commitText}
            onKeyDown={onEnter(commitText)}
          />
        )}
      </FormField>
    );

  return (
    <Stack gap="inline" data-testid="workflow-step-settings-rule">
      <Heading level={3} variant="label">
        {label}
      </Heading>
      <div className="flex items-center gap-2">
        <TextInput
          aria-label="Value to check"
          mono
          className="min-w-0 flex-1"
          value={rule.value}
          placeholder="inputs.name"
          disabled={disabled}
          data-testid="workflow-step-settings-rule-value"
          data-commit-on-blur={
            rule.value !== (rest.kind === 'rule' ? rest.rule.value : '')
              ? 'dirty'
              : ''
          }
          onChange={(event): void =>
            setRule({ ...rule, value: event.target.value })
          }
          onBlur={(): void => commitRule(rule)}
          onKeyDown={onEnter((): void => commitRule(rule))}
        />
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          aria-label="Remove the condition"
          disabled={disabled}
          data-testid="workflow-step-settings-rule-remove"
          onClick={(): void => {
            if (onApply({ kind: 'none' })) {
              setRule(EMPTY_RULE);
              setLiteralSet(false);
              setMissing(null);
              setMode('none');
            }
          }}
        >
          <CloseIcon size="sm" aria-hidden="true" />
        </Button>
      </div>
      <div className="grid grid-cols-[9rem_1fr] gap-2">
        <Select
          aria-label="Comparison"
          value={rule.operator}
          disabled={disabled}
          options={OPERATORS}
          data-testid="workflow-step-settings-rule-operator"
          onValueChange={(value): void => {
            const operator = OPERATORS.find((option) => option.value === value);
            if (!operator) return;
            // A choice is a whole edit: it applies at once.
            const next = { ...rule, operator: operator.value };
            setRule(next);
            commitRule(next);
          }}
        />
        <TextInput
          aria-label="Compared with"
          value={rule.literal}
          placeholder={rule.operator === 'greater-than' ? '0' : 'Value'}
          disabled={disabled}
          data-testid="workflow-step-settings-rule-literal"
          data-commit-on-blur={
            rule.literal !== (rest.kind === 'rule' ? rest.rule.literal : '')
              ? 'dirty'
              : ''
          }
          onChange={(event): void => {
            const value = event.target.value;
            setLiteralSet(
              value !== '' ||
                (rest.kind === 'rule' && rest.rule.literal === ''),
            );
            setRule({ ...rule, literal: value });
          }}
          onBlur={(): void => commitRule(rule)}
          onKeyDown={onEnter((): void => commitRule(rule))}
        />
      </div>
      {errorNode ? (
        <FieldError id={errorId} data-testid="workflow-step-settings-error">
          {errorNode}
        </FieldError>
      ) : null}
      <div>
        <Button
          variant="ghost"
          size="compact"
          disabled={disabled}
          onClick={writeAsText}
        >
          Write it as text
        </Button>
      </div>
    </Stack>
  );
}
