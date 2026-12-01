import { useCallback, useEffect, useState, type JSX } from 'react';
import type {
  CanopyApi,
  PlanDetectionPreferences,
  PlanDetectionRule,
  PlanDetectionRuleKind,
} from '@canopy/desktop-shared/types';
import {
  Button,
  FormField,
  DialogModal,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsMultiSelect,
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  getGlobalInheritedRows,
  loadPlanDetectionTabState,
  makeRuleId,
  type PlanDetectionTabState,
} from './planDetectionTabState';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsPageMessage,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';

const TEST_ID_PREFIX = 'settings-plan-detection';

const RULE_KIND_LABELS: Record<PlanDetectionRuleKind, string> = {
  include: 'Include',
  exclude: 'Exclude',
};

const RULE_KIND_OPTIONS: readonly SettingsSelectOption<PlanDetectionRuleKind>[] =
  [
    { value: 'include', label: 'Include' },
    { value: 'exclude', label: 'Exclude' },
  ];

function isPlanDetectionRuleKind(
  value: string,
): value is PlanDetectionRuleKind {
  return value === 'include' || value === 'exclude';
}

/** The rule's kind and its glob, as one quiet line under the rule's name. */
function RulePattern({ rule }: { rule: PlanDetectionRule }): JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0">{RULE_KIND_LABELS[rule.kind]}</span>
      <span aria-hidden="true">·</span>
      <code className="truncate font-mono">{rule.pattern}</code>
    </span>
  );
}

interface NewRuleDialogProps {
  onAdd: (rule: Omit<PlanDetectionRule, 'id'>) => void;
  onClose: () => void;
}

/**
 * The dialog Add rule opens: whether the rule includes or excludes, the
 * glob, and an optional name. Nothing joins the list until Add rule.
 */
function NewRuleDialog({ onAdd, onClose }: NewRuleDialogProps): JSX.Element {
  const [kind, setKind] = useState<PlanDetectionRuleKind>('include');
  const [label, setLabel] = useState('');
  const [pattern, setPattern] = useState('');
  const [error, setError] = useState<string | null>(null);
  const kindId = `${TEST_ID_PREFIX}-kind-field`;
  const patternId = `${TEST_ID_PREFIX}-pattern-field`;
  const labelId = `${TEST_ID_PREFIX}-label-field`;

  const handleAdd = (): void => {
    const trimmedPattern = pattern.trim();
    if (!trimmedPattern) {
      setError('Pattern is required.');
      return;
    }
    onAdd({
      label: label.trim() || trimmedPattern,
      kind,
      pattern: trimmedPattern,
      enabled: true,
    });
  };

  return (
    <DialogModal
      title="Add rule"
      maxWidth="md"
      onClose={onClose}
      dataTestId={`${TEST_ID_PREFIX}-new-rule`}
      footer={
        <>
          <Button
            size="compact"
            onClick={onClose}
            data-testid={`${TEST_ID_PREFIX}-cancel`}
          >
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            onClick={handleAdd}
            data-testid={`${TEST_ID_PREFIX}-add`}
          >
            Add rule
          </Button>
        </>
      }
    >
      <FormField
        label="Type"
        id={kindId}
        description="Include or exclude files whose path matches the pattern."
      >
        <SettingsSelect
          id={kindId}
          options={RULE_KIND_OPTIONS}
          value={kind}
          onValueChange={(next): void => {
            if (isPlanDetectionRuleKind(next)) setKind(next);
          }}
          data-testid={`${TEST_ID_PREFIX}-kind`}
        />
      </FormField>
      <FormField
        label="Pattern"
        id={patternId}
        description="A glob, such as docs/plans/*.md."
        error={
          error === null ? undefined : (
            <span data-testid={`${TEST_ID_PREFIX}-error`}>{error}</span>
          )
        }
      >
        <SettingsTextField
          mono
          id={patternId}
          type="text"
          width="full"
          autoFocus
          value={pattern}
          onChange={(event): void => {
            setPattern(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(event): void => {
            if (event.key === 'Enter') {
              event.preventDefault();
              handleAdd();
            }
          }}
          placeholder="docs/plans/*.md"
          aria-invalid={error !== null}
          aria-describedby={error === null ? undefined : `${patternId}-error`}
          data-testid={`${TEST_ID_PREFIX}-pattern`}
        />
      </FormField>
      <FormField
        label="Name"
        id={labelId}
        description="Optional. The pattern is used when it is empty."
      >
        <SettingsTextField
          id={labelId}
          type="text"
          width="full"
          value={label}
          onChange={(event): void => setLabel(event.target.value)}
          onKeyDown={(event): void => {
            if (event.key === 'Enter') {
              event.preventDefault();
              handleAdd();
            }
          }}
          data-testid={`${TEST_ID_PREFIX}-label`}
        />
      </FormField>
    </DialogModal>
  );
}

/**
 * Settings › Files › Plan files: which files are tracked as plans. The
 * built-in rules are one quiet multi dropdown; your own rules list under it
 * with Add rule. Projects can add rules of their own in their settings.
 */
export function PlanFilesSection(): JSX.Element {
  const [state, setState] = useState<PlanDetectionTabState>({
    status: 'loading',
  });
  const [adding, setAdding] = useState(false);

  useEffect((): (() => void) => {
    let cancelled = false;
    const api: CanopyApi = window.api;
    void loadPlanDetectionTabState(api).then((next) => {
      if (cancelled) return;
      // Settings runs this again when the page is shown again: a read that
      // fails then keeps the rules the host gave before.
      setState((held) =>
        next.status === 'error' && held.status === 'ready' ? held : next,
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const persist = useCallback(
    async (next: PlanDetectionPreferences): Promise<void> => {
      setState({ status: 'ready', planDetection: next });
      await window.api
        .savePreferences({ planDetection: next })
        .catch((error: unknown) => {
          // Persistence failure leaves the optimistic UI in place for this
          // session; non-fatal.
          reportClientAppError(error);
        });
    },
    [],
  );

  const body = ((): JSX.Element => {
    if (state.status === 'error') {
      return (
        <SettingsPageMessage>
          Unable to load plan detection settings.
        </SettingsPageMessage>
      );
    }
    if (state.status !== 'ready' || !state.planDetection) {
      return <SettingsLoading rows={2} />;
    }
    const prefs = state.planDetection;
    const builtInRows = getGlobalInheritedRows(prefs);
    return (
      <SettingsGroup>
        <SettingsRow
          label="Built-in rules"
          description="Files named plan.md, and the specs folder."
          control={
            <SettingsMultiSelect
              aria-label="Built-in plan rules"
              data-testid={`${TEST_ID_PREFIX}-builtins`}
              options={builtInRows.map(({ rule }) => ({
                value: rule.id,
                label: rule.label,
                testId: `${TEST_ID_PREFIX}-inherited-${rule.id}`,
              }))}
              values={builtInRows
                .filter(({ disabled }) => !disabled)
                .map(({ rule }) => rule.id)}
              onValuesChange={(enabledIds): void => {
                const enabled = new Set(enabledIds);
                void persist({
                  ...prefs,
                  disabledBuiltinRuleIds: builtInRows
                    .map(({ rule }) => rule.id)
                    .filter((id) => !enabled.has(id)),
                });
              }}
            />
          }
        />
        {prefs.customRules.map((rule) => (
          <SettingsListItemRow
            key={rule.id}
            label={rule.label}
            description={<RulePattern rule={rule} />}
            dataTestId={`${TEST_ID_PREFIX}-custom-${rule.id}`}
            onRemove={(): void => {
              void persist({
                ...prefs,
                customRules: prefs.customRules.filter((r) => r.id !== rule.id),
              });
            }}
            removeLabel={`Remove ${rule.label}`}
          />
        ))}
        <SettingsAddRow
          label="Add rule"
          aria-haspopup="dialog"
          onClick={(): void => setAdding(true)}
          data-testid={`${TEST_ID_PREFIX}-add-rule`}
        />
        {adding ? (
          <NewRuleDialog
            onClose={(): void => setAdding(false)}
            onAdd={(rule): void => {
              const next: PlanDetectionRule = { ...rule, id: makeRuleId() };
              setAdding(false);
              void persist({
                ...prefs,
                customRules: [...prefs.customRules, next],
              });
            }}
          />
        ) : null}
      </SettingsGroup>
    );
  })();

  return (
    <SettingsSection
      title="Plan files"
      description="Which files are tracked as plans."
      dataTestId="settings-tab-plan-detection"
    >
      {body}
    </SettingsSection>
  );
}
