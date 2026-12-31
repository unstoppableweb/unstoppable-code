import { useCallback, useMemo, useState, type JSX } from 'react';
import type { BranchDisplayMapping } from '@canopy/desktop-shared/types';
import {
  applyBranchDisplayMapping,
  isValidRegex,
} from '@canopy/desktop-shared/lib/branch-display-mapping';
import {
  Button,
  DialogModal,
  FieldError,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsMultiSelect,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  ToggleSwitch,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import {
  CloseIcon,
  ForwardIcon,
  PencilIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';

interface BranchDisplayMappingsProps {
  mappings: BranchDisplayMapping[];
  onSave: (mappings: BranchDisplayMapping[]) => void;
  /**
   * The stored rules could not be read, so `mappings` are not the person's.
   * Every change saves the whole list: the section then takes none, and its
   * first row says so.
   */
  loadFailure?: SettingsRowFailure | null;
}

/** A rule saved without a name takes this one. */
const DEFAULT_RULE_LABEL = 'Custom rule';

function generateId(): string {
  return `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Inline example adder
// ---------------------------------------------------------------------------

interface ExampleInputProps {
  onAdd: (value: string) => void;
}

function ExampleInput({ onAdd }: ExampleInputProps): JSX.Element {
  const [value, setValue] = useState('');

  const submit = useCallback((): void => {
    const trimmed = value.trim();
    if (!trimmed) return;
    onAdd(trimmed);
    setValue('');
  }, [value, onAdd]);

  return (
    <div className="flex items-center gap-2">
      <SettingsTextField
        mono
        type="text"
        width="wide"
        value={value}
        onChange={(e: React.ChangeEvent<HTMLInputElement>): void =>
          setValue(e.target.value)
        }
        onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>): void => {
          if (e.key === 'Enter') submit();
        }}
        placeholder="Add example branch…"
        aria-label="Example branch"
      />
      <Button
        size="compact"
        variant="secondary"
        onClick={submit}
        disabled={!value.trim()}
      >
        Add
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One custom rule
// ---------------------------------------------------------------------------

interface CustomRuleRowProps {
  mapping: BranchDisplayMapping;
  onChange: (updated: BranchDisplayMapping) => void;
  onEdit: () => void;
  onDelete: () => void;
}

/** The rule's matcher and result, as one quiet line under its name. */
function RuleSummary({
  mapping,
}: {
  mapping: BranchDisplayMapping;
}): JSX.Element {
  if (mapping.matcher === '') return <>No matcher yet.</>;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="truncate font-mono">{mapping.matcher}</code>
      <ForwardIcon size="sm" aria-hidden className="shrink-0" />
      <span className="sr-only">becomes</span>
      <code className="shrink-0 font-mono">{mapping.result}</code>
    </span>
  );
}

/**
 * One custom rule in the list: its name and pattern, its switch, an edit
 * button that opens the rule in a dialog, and remove.
 */
function CustomRuleRow({
  mapping,
  onChange,
  onEdit,
  onDelete,
}: CustomRuleRowProps): JSX.Element {
  const switchId = `branch-display-mapping-switch-${mapping.id}`;
  return (
    <SettingsListItemRow
      label={mapping.label}
      description={<RuleSummary mapping={mapping} />}
      htmlFor={switchId}
      dataTestId={`settings-git-display-rule-${mapping.id}`}
      control={
        <>
          <Button
            size="compact"
            variant="ghost"
            iconOnly
            onClick={onEdit}
            aria-haspopup="dialog"
            aria-label={`Edit ${mapping.label}`}
            data-testid={`settings-git-display-rule-${mapping.id}-edit`}
          >
            <PencilIcon size="sm" />
          </Button>
          <ToggleSwitch
            id={switchId}
            checked={mapping.enabled}
            label={`Use ${mapping.label}`}
            onChange={(next): void => onChange({ ...mapping, enabled: next })}
          />
        </>
      }
      onRemove={onDelete}
      removeLabel={`Remove ${mapping.label}`}
    />
  );
}

// ---------------------------------------------------------------------------
// The rule dialog
// ---------------------------------------------------------------------------

/** The rule a dialog edits: a new one, or one already in the list. */
interface EditedRule {
  readonly mapping: BranchDisplayMapping;
  readonly isNew: boolean;
}

interface RuleDialogProps {
  edited: EditedRule;
  onSave: (mapping: BranchDisplayMapping) => void;
  onClose: () => void;
}

/**
 * A custom rule's name, matcher, result, options and examples, in a dialog.
 * It edits a draft: nothing reaches the list until Add rule or Save, and
 * Cancel leaves the list as it was. The examples preview the draft as it is
 * typed. A rule needs a matcher that is a valid regular expression.
 */
function RuleDialog({ edited, onSave, onClose }: RuleDialogProps): JSX.Element {
  const [mapping, setMapping] = useState(edited.mapping);
  const regexValid = mapping.matcher === '' || isValidRegex(mapping.matcher);
  const idPrefix = `branch-mapping-${mapping.id}`;
  const nameId = `${idPrefix}-name`;
  const matcherId = `${idPrefix}-matcher`;
  const matcherErrorId = `${matcherId}-error`;
  const resultId = `${idPrefix}-result`;
  const replaceHyphensId = `${idPrefix}-replace-hyphens`;
  const capitalizeId = `${idPrefix}-capitalize`;

  const previews = useMemo((): Array<{
    input: string;
    output: string | null;
  }> => {
    if (!mapping.matcher || !regexValid) return [];
    return mapping.examples.map((ex) => ({
      input: ex,
      output: applyBranchDisplayMapping(ex, mapping),
    }));
  }, [mapping, regexValid]);

  return (
    <DialogModal
      title={edited.isNew ? 'Add rule' : 'Edit rule'}
      maxWidth="xl"
      onClose={onClose}
      dataTestId="settings-git-display-rule-dialog"
      footer={
        <>
          <Button size="compact" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            disabled={mapping.matcher.trim() === '' || !regexValid}
            onClick={(): void => {
              onSave({
                ...mapping,
                label: mapping.label.trim() || DEFAULT_RULE_LABEL,
              });
              onClose();
            }}
            data-testid="settings-git-display-rule-save"
          >
            {edited.isNew ? 'Add rule' : 'Save'}
          </Button>
        </>
      }
    >
      <SettingsGroup surface="plain">
        <SettingsRow
          label="Name"
          htmlFor={nameId}
          control={
            <SettingsTextField
              id={nameId}
              type="text"
              width="wide"
              value={mapping.label}
              onChange={(e: React.ChangeEvent<HTMLInputElement>): void =>
                setMapping({ ...mapping, label: e.target.value })
              }
              placeholder="Rule name"
            />
          }
        />
        <SettingsRow
          label="Matcher"
          htmlFor={matcherId}
          description="Regular expression matched against the branch name."
          control={
            <SettingsTextField
              mono
              id={matcherId}
              type="text"
              width="wide"
              value={mapping.matcher}
              onChange={(e: React.ChangeEvent<HTMLInputElement>): void =>
                setMapping({ ...mapping, matcher: e.target.value })
              }
              aria-invalid={!regexValid}
              aria-describedby={regexValid ? undefined : matcherErrorId}
              placeholder="^(?:[^\/]+\/)+(.+)$"
            />
          }
        >
          {!regexValid && (
            <FieldError id={matcherErrorId}>Invalid regex pattern</FieldError>
          )}
        </SettingsRow>
        <SettingsRow
          label="Result"
          htmlFor={resultId}
          description="Use $1, $2 for the matcher's capture groups."
          control={
            <SettingsTextField
              mono
              id={resultId}
              type="text"
              width="wide"
              value={mapping.result}
              onChange={(e: React.ChangeEvent<HTMLInputElement>): void =>
                setMapping({ ...mapping, result: e.target.value })
              }
              placeholder="$1"
            />
          }
        />
        <SettingsRow
          label="Replace hyphens"
          htmlFor={replaceHyphensId}
          control={
            <ToggleSwitch
              id={replaceHyphensId}
              checked={mapping.settings.replaceHyphens}
              label="Replace hyphens"
              onChange={(next): void =>
                setMapping({
                  ...mapping,
                  settings: { ...mapping.settings, replaceHyphens: next },
                })
              }
            />
          }
        />
        <SettingsRow
          label="Capitalize"
          htmlFor={capitalizeId}
          control={
            <ToggleSwitch
              id={capitalizeId}
              checked={mapping.settings.capitalize}
              label="Capitalize"
              onChange={(next): void =>
                setMapping({
                  ...mapping,
                  settings: { ...mapping.settings, capitalize: next },
                })
              }
            />
          }
        />
        <SettingsRow
          label="Examples"
          description="Preview how branch names display."
        >
          {previews.length > 0 && (
            <div className="flex flex-col gap-1">
              {previews.map((p, i) => (
                <div
                  key={`${mapping.id}-ex-${String(i)}`}
                  className="flex items-center gap-1.5 text-xs"
                >
                  <Button
                    size="compact"
                    variant="ghost"
                    iconOnly
                    onClick={(): void =>
                      setMapping({
                        ...mapping,
                        examples: mapping.examples.filter(
                          (_, idx) => idx !== i,
                        ),
                      })
                    }
                    aria-label="Remove example"
                  >
                    <CloseIcon size="sm" />
                  </Button>
                  <span className="flex min-w-0 items-center gap-1 fg-tertiary">
                    <span className="truncate">
                      {p.input}
                      {p.output === null && ' (no match)'}
                    </span>
                    {p.output !== null && (
                      <>
                        <ForwardIcon
                          size="sm"
                          aria-hidden
                          className="shrink-0"
                        />
                        <span className="sr-only">becomes</span>
                        <span className="truncate font-medium fg-primary">
                          {p.output}
                        </span>
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
          <ExampleInput
            onAdd={(value: string): void =>
              setMapping({
                ...mapping,
                examples: [...mapping.examples, value],
              })
            }
          />
        </SettingsRow>
      </SettingsGroup>
    </DialogModal>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

/**
 * Branch display names: the built-in rules as one quiet multi dropdown, then
 * the custom rules as a list with Add rule. A rule is added and edited in a
 * dialog; the list shows one row a rule.
 *
 * Order: the stored list keeps its order. Switching a built-in rule on or
 * off, and editing a custom rule, change the rule in place; a new rule goes
 * to the end, after the built-in rules, as it always has. So rules match in
 * the stored order, built-in rules first unless an earlier version of this
 * page dragged a custom rule above them.
 */
export function BranchDisplayMappings({
  mappings,
  onSave,
  loadFailure = null,
}: BranchDisplayMappingsProps): JSX.Element {
  const [localMappings, setLocalMappings] =
    useState<BranchDisplayMapping[]>(mappings);
  // Settings keeps this page while another is shown, and reads the rules
  // again when it comes back: a list the page read replaces the copy here. A
  // change made here comes back as the same list, which changes nothing.
  const [adopted, setAdopted] = useState(mappings);
  if (adopted !== mappings) {
    setAdopted(mappings);
    setLocalMappings(mappings);
  }
  const [edited, setEdited] = useState<EditedRule | null>(null);

  const builtins = useMemo(
    () => localMappings.filter((m) => m.builtin),
    [localMappings],
  );
  const customs = useMemo(
    () => localMappings.filter((m) => !m.builtin),
    [localMappings],
  );

  const update = useCallback(
    (next: BranchDisplayMapping[]): void => {
      setLocalMappings(next);
      onSave(next);
    },
    [onSave],
  );

  const handleChange = useCallback(
    (updated: BranchDisplayMapping): void => {
      update(localMappings.map((m) => (m.id === updated.id ? updated : m)));
    },
    [localMappings, update],
  );

  const handleDelete = useCallback(
    (id: string): void => {
      update(localMappings.filter((m) => m.id !== id));
    },
    [localMappings, update],
  );

  const handleBuiltinsChange = useCallback(
    (enabledIds: readonly string[]): void => {
      const enabled = new Set(enabledIds);
      update(
        localMappings.map((m) =>
          m.builtin ? { ...m, enabled: enabled.has(m.id) } : m,
        ),
      );
    },
    [localMappings, update],
  );

  // A new rule is a draft in the dialog: it joins the list, at the end, only
  // once it is saved there.
  const handleAdd = useCallback((): void => {
    setEdited({
      isNew: true,
      mapping: {
        id: generateId(),
        label: DEFAULT_RULE_LABEL,
        matcher: '',
        result: '$1',
        settings: { replaceHyphens: true, capitalize: true },
        enabled: true,
        builtin: false,
        examples: [],
        readonlyExampleCount: 0,
      },
    });
  }, []);

  const handleSave = useCallback(
    (saved: BranchDisplayMapping): void => {
      update(
        localMappings.some((m) => m.id === saved.id)
          ? localMappings.map((m) => (m.id === saved.id ? saved : m))
          : [...localMappings, saved],
      );
    },
    [localMappings, update],
  );

  return (
    <SettingsSection
      title="Branch display names"
      description="Turn branch names into readable names in the sidebar. The first matching rule wins."
      dataTestId="settings-git-display-names-section"
    >
      <SettingsGroup>
        <SettingsRow
          label="Built-in rules"
          description={
            loadFailure === null ? (
              'Strip prefixes, dates and ticket numbers.'
            ) : (
              <SettingsRowFailureText failure={loadFailure} />
            )
          }
          control={
            <>
              {loadFailure === null ? null : (
                <SettingsRowFailureActions failure={loadFailure} />
              )}
              <SettingsMultiSelect
                aria-label="Built-in rules"
                data-testid="settings-git-display-names"
                options={builtins.map((m) => ({
                  value: m.id,
                  label: m.label,
                  testId: `settings-git-display-builtin-${m.id}`,
                }))}
                values={builtins.filter((m) => m.enabled).map((m) => m.id)}
                disabled={loadFailure !== null}
                onValuesChange={handleBuiltinsChange}
              />
            </>
          }
        />
        {loadFailure === null
          ? customs.map((mapping) => (
              <CustomRuleRow
                key={mapping.id}
                mapping={mapping}
                onChange={handleChange}
                onEdit={() => setEdited({ mapping, isNew: false })}
                onDelete={() => handleDelete(mapping.id)}
              />
            ))
          : null}
        <SettingsAddRow
          label="Add rule"
          onClick={handleAdd}
          disabled={loadFailure !== null}
          aria-haspopup="dialog"
          data-testid="settings-git-display-add"
        />
      </SettingsGroup>
      {edited === null ? null : (
        <RuleDialog
          // A dialog holds one rule's draft.
          key={edited.mapping.id}
          edited={edited}
          onSave={handleSave}
          onClose={() => setEdited(null)}
        />
      )}
    </SettingsSection>
  );
}
