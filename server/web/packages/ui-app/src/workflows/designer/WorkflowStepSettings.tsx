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

export type WorkflowStepRuleOperator =
  | 'is'
  | 'is-not'
  | 'contains'
  | 'greater-than';

export interface WorkflowStepRule {
  readonly value: string;
  readonly operator: WorkflowStepRuleOperator;
  readonly literal: string;
}

export type WorkflowStepConditionRest =
  | { readonly kind: 'none' }
  | { readonly kind: 'rule'; readonly rule: WorkflowStepRule }
  | { readonly kind: 'text'; readonly text: string };

export interface WorkflowStepConditionModel {
  readonly entries: {
    readonly offered: readonly WorkflowDesignerEntry[];
    readonly selected: readonly WorkflowDesignerEntry[] | null;
  } | null;
  readonly rest: WorkflowStepConditionRest;
  readonly restText: string;
  readonly locked?: boolean;
}

export interface WorkflowStepSettingsProps {
  readonly name: string;
  readonly onNameChange: (name: string) => void;
  readonly id: string;
  readonly onIdChange: (id: string) => string | null;
  readonly condition: WorkflowStepConditionModel;
  readonly onConditionChange: (next: {
    readonly entries: readonly WorkflowDesignerEntry[] | null;
    readonly rest: WorkflowStepConditionRest;
  }) => string | null;
  readonly timeout: string;
  readonly onTimeoutChange: (value: string) => void;
  readonly continueOnError: boolean;
  readonly onContinueOnErrorChange: (next: boolean) => void;
  readonly job: ReactNode;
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

export const WORKFLOW_COMMIT_ON_BLUR_SELECTOR = '[data-commit-on-blur]';
const WORKFLOW_COMMIT_ON_BLUR_DIRTY_SELECTOR = '[data-commit-on-blur="dirty"]';

export function workflowCommitOnBlurFieldFocused(
  view: Window = window,
): boolean {
  const active = view.document.activeElement;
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

export function revealPendingWorkflowFields(): void {
  for (const listener of revealPendingWorkflowFieldListeners) listener();
}

const parkedWorkflowFields = new Map<object, symbol>();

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

export function parkedPendingWorkflowFieldKeys(): readonly object[] {
  return [...parkedWorkflowFields.keys()];
}

export function hasShownPendingWorkflowFields(): boolean {
  return pendingWorkflowFields.size > parkedWorkflowFields.size;
}

export function releaseParkedWorkflowFields(
  keep: (key: object) => boolean,
): void {
  for (const key of [...parkedWorkflowFields.keys()])
    if (!keep(key)) unparkPendingWorkflowField(key);
}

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
  const [idDraft, setIdDraft] = useState(id);
  const [idError, setIdError] = useState<string | null>(null);
  const shownId = useRef(id);
  if (shownId.current !== id) {
    shownId.current = id;
    setIdDraft(id);
    setIdError(null);
  }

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
  const [picking, setPicking] = useState(false);
  const every = selected === null && !picking;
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
  readonly onApply: (rest: WorkflowStepConditionRest) => boolean;
  readonly onDiscard: () => void;
}): JSX.Element {
  const [mode, setMode] = useState<'none' | 'rule' | 'text'>(rest.kind);
  const [rule, setRule] = useState<WorkflowStepRule>(
    rest.kind === 'rule' ? rest.rule : EMPTY_RULE,
  );
  const [literalSet, setLiteralSet] = useState<boolean>(rest.kind === 'rule');
  const [text, setText] = useState(restText);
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

  const writeAsText = (): void => {
    setText(restText);
    setMissing(null);
    setMode('text');
    onDiscard();
  };

  const errorNode =
    error !== null ? (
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
