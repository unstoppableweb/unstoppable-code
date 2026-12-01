import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { type JSX, type ReactNode, useMemo, useState } from 'react';
import type {
  GlobalInstructionHarness,
  GlobalInstructionMode,
  GlobalInstructionsConfig,
  GlobalInstructionsSection,
  GlobalInstructionWorkspaceType,
  ScopedGlobalInstruction,
} from '@canopy/desktop-shared/types';
import {
  AI_GATEWAY_MODELS,
  CLAUDE_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  getExecutionHarnessForModel,
  getModelDisplayName,
} from '@canopy/desktop-shared/types';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { GlobalInstructionOverlapWarning } from '@canopy/execution-engine/lib/global-instructions';
import { computeGlobalInstructionOverlapWarnings } from '@canopy/execution-engine/lib/global-instructions';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  Button,
  ChoiceList,
  ChoiceField,
  FormField,
  DialogModal,
  Notice,
  SettingsButtonRow,
  SettingsListItemRow,
  SettingsRowsValue,
} from '@canopy/ui-shared/components';
import {
  ChevronDown,
  ChevronUp,
  PlusIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  SettingsGroup,
  SettingsSegmentedControl,
  SettingsTextArea,
} from './SettingsLayout';
import { useSettingsRowDialog } from './useSettingsRowDialog';

type SectionKind = 'chats' | 'pipelines';

const MODE_LABELS: Record<GlobalInstructionMode, string> = {
  append: 'Append',
  replace: 'Replace',
};

const HARNESS_OPTIONS: ReadonlyArray<{
  value: GlobalInstructionHarness;
  label: string;
}> = [
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'ollama', label: 'Ollama' },
];

const WORKSPACE_TYPE_OPTIONS: ReadonlyArray<{
  value: GlobalInstructionWorkspaceType;
  label: string;
}> = [
  { value: 'cowork', label: 'Cowork' },
  { value: 'code', label: 'Code' },
  { value: 'app-advisor', label: ORCHESTRATOR_LABEL },
];

function visibleHarnessOptions(): ReadonlyArray<{
  value: GlobalInstructionHarness;
  label: string;
}> {
  return isOllamaSupportedOnPlatform()
    ? HARNESS_OPTIONS
    : HARNESS_OPTIONS.filter((option) => option.value !== 'ollama');
}

function modelGroups(): ReadonlyArray<{
  label: string;
  models: readonly string[];
}> {
  const gatewayModels = Array.from(new Set(AI_GATEWAY_MODELS));
  const gatewayModelIds = new Set(gatewayModels);
  const groups = [
    {
      label: 'Claude',
      models: CLAUDE_MODELS.filter((model) => !gatewayModelIds.has(model)),
    },
    {
      label: 'Codex',
      models: CODEX_MODELS.filter((model) => !gatewayModelIds.has(model)),
    },
    { label: 'AI Credits', models: gatewayModels },
  ];
  if (isOllamaSupportedOnPlatform() && OLLAMA_MODELS.length > 0) {
    groups.push({ label: 'Ollama', models: OLLAMA_MODELS });
  }
  return groups.filter((group) => group.models.length > 0);
}

function modelsByHarness(): Partial<
  Record<GlobalInstructionHarness, readonly string[]>
> {
  const gatewayModels = Array.from(new Set(AI_GATEWAY_MODELS));
  const gatewayClaudeModels: string[] = [];
  const gatewayCodexModels: string[] = [];
  for (const model of gatewayModels) {
    const harness = getExecutionHarnessForModel(model);
    if (harness === 'claude') gatewayClaudeModels.push(model);
    if (harness === 'codex') gatewayCodexModels.push(model);
  }
  return {
    claude: Array.from(new Set([...CLAUDE_MODELS, ...gatewayClaudeModels])),
    codex: Array.from(new Set([...CODEX_MODELS, ...gatewayCodexModels])),
    ollama: OLLAMA_MODELS,
  };
}

function createScopedInstruction(): ScopedGlobalInstruction {
  return {
    id:
      typeof globalThis.crypto !== 'undefined' &&
      typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `instruction-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`,
    text: '',
    mode: 'append',
    harnesses: [],
    models: [],
    workspaceTypes: [],
  };
}

function toggleValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value)
    ? values.filter((candidate) => candidate !== value)
    : [...values, value];
}

const MODE_HINTS: Record<GlobalInstructionMode, string> = {
  append: 'Added after your main instructions when the session matches.',
  replace:
    'Replaces your main instructions when the session matches. The first matching Replace wins.',
};

interface ScopeCheckboxProps {
  checked: boolean;
  label: string;
  testId: string;
  onToggle: () => void;
}

function ScopeCheckbox({
  checked,
  label,
  testId,
  onToggle,
}: ScopeCheckboxProps): JSX.Element {
  return (
    <ChoiceField
      layout="row"
      checked={checked}
      onChange={onToggle}
      data-testid={testId}
      label={label}
    />
  );
}

interface ScopeOptionColumnProps {
  title: string;
  /** Long model lists scroll inside the column instead of stretching it. */
  scrolls?: boolean;
  children: ReactNode;
}

/** One multi-select column of the "Applies to" block: a caption over boxes. */
function ScopeOptionColumn({
  title,
  scrolls = false,
  children,
}: ScopeOptionColumnProps): JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <span aria-hidden="true" className="text-xs fg-tertiary">
        {title}
      </span>
      {/* A long list scrolls inside the box instead of stretching it. */}
      <div
        className={scrolls ? 'flex max-h-32 min-h-0 flex-col' : 'flex flex-col'}
      >
        <ChoiceList aria-label={title}>{children}</ChoiceList>
      </div>
    </div>
  );
}

/** What a scoped instruction narrows to, in words, for its list row. */
function scopeSummary(
  kind: SectionKind,
  item: ScopedGlobalInstruction,
): string {
  const parts: string[] = [];
  for (const option of HARNESS_OPTIONS) {
    if (item.harnesses.includes(option.value)) parts.push(option.label);
  }
  if (item.models.length === 1) {
    parts.push(getModelDisplayName(item.models[0]));
  } else if (item.models.length > 1) {
    parts.push(`${item.models.length} models`);
  }
  for (const option of WORKSPACE_TYPE_OPTIONS) {
    if (item.workspaceTypes.includes(option.value)) {
      parts.push(`${option.label} chats`);
    }
  }
  const scope =
    parts.length > 0
      ? parts.join(', ')
      : kind === 'chats'
        ? 'every chat'
        : 'every workflow run';
  return item.mode === 'append'
    ? `Added for ${scope}`
    : `Replaces the instructions above for ${scope}`;
}

/** The first line with text in it, or undefined when there is none. */
function firstLine(text: string): string | undefined {
  return text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
}

/** The instruction's first line, or a stand-in while it is empty. */
function scopedInstructionTitle(item: ScopedGlobalInstruction): string {
  return firstLine(item.text) ?? 'New instruction';
}

interface ScopedInstructionRowProps {
  kind: SectionKind;
  index: number;
  item: ScopedGlobalInstruction;
  warnings: GlobalInstructionOverlapWarning[];
  onEdit: () => void;
  onDelete: () => void;
}

/**
 * One scoped instruction in its kind's list: its first line over what it
 * applies to, Edit and remove. Edit opens the instruction in a dialog.
 */
function ScopedInstructionRow({
  kind,
  index,
  item,
  warnings,
  onEdit,
  onDelete,
}: ScopedInstructionRowProps): JSX.Element {
  const idPrefix = `global-instructions-${kind}-item-${index}`;
  return (
    <SettingsListItemRow
      label={
        <span className="block truncate">{scopedInstructionTitle(item)}</span>
      }
      description={scopeSummary(kind, item)}
      dataTestId={idPrefix}
      control={
        <Button
          size="compact"
          variant="secondary"
          aria-haspopup="dialog"
          onClick={onEdit}
          data-testid={`${idPrefix}-edit`}
        >
          Edit
        </Button>
      }
      onRemove={onDelete}
      removeLabel={`Remove scoped instruction ${index + 1}`}
      removeTestId={`${idPrefix}-delete`}
    >
      {warnings.length > 0 && (
        <Notice
          intent="attention"
          role="status"
          data-testid={`${idPrefix}-warning`}
        >
          {warnings.map((warning) => (
            <p key={`${warning.winnerId}-${warning.itemId}`}>
              {warning.message}
            </p>
          ))}
        </Notice>
      )}
    </SettingsListItemRow>
  );
}

/** The instruction a dialog edits: a new one, or the one at `index`. */
interface EditedInstruction {
  readonly item: ScopedGlobalInstruction;
  /** Where it sits in the list; a new one starts at the end. */
  readonly index: number;
  readonly isNew: boolean;
}

interface ScopedInstructionDialogProps {
  kind: SectionKind;
  edited: EditedInstruction;
  /** How many instructions the list holds with this one in it. */
  count: number;
  onSave: (item: ScopedGlobalInstruction, index: number) => void;
  onClose: () => void;
}

/**
 * A scoped instruction's text, mode, place in the order and scope, in a
 * dialog. It edits a draft: nothing reaches the list until Save, and Cancel
 * leaves the list as it was. The order matters because the first matching
 * Replace wins.
 */
function ScopedInstructionDialog({
  kind,
  edited,
  count,
  onSave,
  onClose,
}: ScopedInstructionDialogProps): JSX.Element {
  const [item, setItem] = useState(edited.item);
  const [index, setIndex] = useState(edited.index);
  const idPrefix = `global-instructions-${kind}-item-${edited.index}`;
  const confirmLabel = edited.isNew ? 'Add instructions' : 'Save';
  return (
    <DialogModal
      title={edited.isNew ? 'Add instructions' : 'Edit instructions'}
      maxWidth="xl"
      onClose={onClose}
      dataTestId={`${idPrefix}-dialog`}
      footer={
        <>
          <Button size="compact" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            disabled={item.text.trim().length === 0}
            onClick={(): void => {
              onSave(item, index);
              onClose();
            }}
            data-testid={`${idPrefix}-save`}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SettingsSegmentedControl
              label="Mode"
              value={item.mode}
              onChange={(mode): void => setItem({ ...item, mode })}
              options={(
                ['append', 'replace'] satisfies GlobalInstructionMode[]
              ).map((mode) => ({
                value: mode,
                label: MODE_LABELS[mode],
                dataTestId: `${idPrefix}-mode-${mode}`,
              }))}
            />
            {count > 1 ? (
              <div className="flex items-center gap-2">
                <span className="text-xs fg-secondary">
                  {index + 1} of {count}
                </span>
                <Button
                  size="compact"
                  variant="secondary"
                  iconOnly
                  // `aria-disabled` keeps the secondary surface; `disabled`
                  // would paint the shared disabled fill on the first arrow.
                  aria-disabled={index === 0}
                  onClick={(): void => setIndex(Math.max(0, index - 1))}
                  data-testid={`${idPrefix}-move-up`}
                  aria-label="Move up"
                >
                  <ChevronUp size="sm" aria-hidden="true" />
                </Button>
                <Button
                  size="compact"
                  variant="secondary"
                  iconOnly
                  aria-disabled={index === count - 1}
                  onClick={(): void => setIndex(Math.min(count - 1, index + 1))}
                  data-testid={`${idPrefix}-move-down`}
                  aria-label="Move down"
                >
                  <ChevronDown size="sm" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>
          <p className="text-xs text-pretty fg-secondary">
            {MODE_HINTS[item.mode]}
          </p>
        </div>
        <SettingsTextArea
          value={item.text}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>): void =>
            setItem({ ...item, text: e.target.value })
          }
          placeholder="Instructions for the sessions this applies to."
          aria-label="Instructions"
          rows={4}
          data-testid={`${idPrefix}-text`}
        />

        {/* Narrowing scope: one grouped multi-select; the instruction
            applies when the session matches ANY selected option. */}
        <div className="flex flex-col gap-2">
          <p className="text-xs fg-secondary">
            Applies when the session matches any selected option. Leave all
            empty for every session.
          </p>
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            <ScopeOptionColumn title="Harness">
              {visibleHarnessOptions().map((option) => (
                <ScopeCheckbox
                  key={option.value}
                  checked={item.harnesses.includes(option.value)}
                  label={option.label}
                  testId={`${idPrefix}-harness-${option.value}`}
                  onToggle={(): void =>
                    setItem({
                      ...item,
                      harnesses: toggleValue(item.harnesses, option.value),
                    })
                  }
                />
              ))}
            </ScopeOptionColumn>
            {modelGroups().map((group) => (
              <ScopeOptionColumn
                key={group.label}
                title={`${group.label} models`}
                scrolls
              >
                {group.models.map((model) => (
                  <ScopeCheckbox
                    key={model}
                    checked={item.models.includes(model)}
                    label={getModelDisplayName(model)}
                    testId={`${idPrefix}-model-${model}`}
                    onToggle={(): void =>
                      setItem({
                        ...item,
                        models: toggleValue(item.models, model),
                      })
                    }
                  />
                ))}
              </ScopeOptionColumn>
            ))}
            {kind === 'chats' && (
              <ScopeOptionColumn title="Project type">
                {WORKSPACE_TYPE_OPTIONS.map((option) => (
                  <ScopeCheckbox
                    key={option.value}
                    checked={item.workspaceTypes.includes(option.value)}
                    label={option.label}
                    testId={`${idPrefix}-workspace-${option.value}`}
                    onToggle={(): void =>
                      setItem({
                        ...item,
                        workspaceTypes: toggleValue(
                          item.workspaceTypes,
                          option.value,
                        ),
                      })
                    }
                  />
                ))}
              </ScopeOptionColumn>
            )}
          </div>
        </div>
      </div>
    </DialogModal>
  );
}

interface InstructionKindRowProps {
  kind: SectionKind;
  /** The kind's name on its row. */
  label: string;
  /** What the kind's instructions are, while it has none to show. */
  description: string;
  /** The dialog's title. */
  title: string;
  /** Names the text every session of the kind gets, inside the dialog. */
  everyLabel: string;
  placeholder: string;
  /** Names the scoped instructions, inside the dialog: "For some chats". */
  scopedLabel: string;
  /** What a scoped instruction is, under its list. */
  scopedHint: string;
  /** How the row counts the scoped instructions: "2 for some chats". */
  scopedNoun: string;
  section: GlobalInstructionsSection;
  onChange: (section: GlobalInstructionsSection) => void;
}

/**
 * One kind's instructions as one row of the Instructions group: its name
 * over the first line of what every session of the kind gets (or what the
 * instructions are for, while there are none), with how many scoped
 * instructions it has. The row opens a dialog laid out as a dialog's form,
 * not as Settings rows (a Settings row's highlight runs to the edges of a
 * Settings box, and overshoots in a dialog): the text every session gets, a
 * label over its field, then the scoped instructions added only when a
 * session matches, each a row of a box, and the button that adds one. The
 * text saves as it is typed, so the dialog ends with Done; a scoped
 * instruction is added and edited in a dialog of its own.
 */
function InstructionKindRow({
  kind,
  label,
  description,
  title,
  everyLabel,
  placeholder,
  scopedLabel,
  scopedHint,
  scopedNoun,
  section,
  onChange,
}: InstructionKindRowProps): JSX.Element {
  const [edited, setEdited] = useState<EditedInstruction | null>(null);
  const warnings = useMemo(
    () => computeGlobalInstructionOverlapWarnings(section, modelsByHarness()),
    [section],
  );
  const warningsByItemId = useMemo(() => {
    const grouped = new Map<string, GlobalInstructionOverlapWarning[]>();
    for (const warning of warnings) {
      const existing = grouped.get(warning.itemId) ?? [];
      existing.push(warning);
      grouped.set(warning.itemId, existing);
    }
    return grouped;
  }, [warnings]);
  const overallId = `global-instructions-${kind}-overall`;
  const addId = `global-instructions-${kind}-add`;
  const dialog = useSettingsRowDialog([overallId, addId]);

  // The saved instruction takes its place in the order: a new one is put
  // there, and an edited one is moved there from where it was.
  const save = (item: ScopedGlobalInstruction, index: number): void => {
    const others = section.scoped.filter(
      (candidate) => candidate.id !== item.id,
    );
    onChange({
      ...section,
      scoped: [...others.slice(0, index), item, ...others.slice(index)],
    });
  };

  const summary = firstLine(section.overall);
  return (
    <>
      <SettingsButtonRow
        trailing="open"
        aria-haspopup="dialog"
        data-testid={`settings-global-instructions-${kind}`}
        onClick={dialog.show}
        label={label}
        description={
          summary ? (
            <span className="block truncate">{summary}</span>
          ) : (
            description
          )
        }
        meta={
          section.scoped.length > 0 ? (
            <SettingsRowsValue
              numeric
              dataTestId={`settings-global-instructions-${kind}-scoped-count`}
            >
              {section.scoped.length} {scopedNoun}
            </SettingsRowsValue>
          ) : undefined
        }
      />
      {dialog.open ? (
        <DialogModal
          title={title}
          maxWidth="xl"
          onClose={dialog.hide}
          dataTestId={`settings-global-instructions-${kind}-dialog`}
          footer={
            <Button
              size="compact"
              variant="secondary"
              onClick={dialog.hide}
              data-testid={`settings-global-instructions-${kind}-done`}
            >
              Done
            </Button>
          }
        >
          {/* Blocked from session replay from mount: the instruction text
              and the scoped rules. The dialog's title stays recorded. */}
          <div className={`flex flex-col gap-5 ${POSTHOG_REPLAY_BLOCK_CLASS}`}>
            <FormField label={everyLabel} id={overallId}>
              <SettingsTextArea
                id={overallId}
                value={section.overall}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>): void =>
                  onChange({ ...section, overall: e.target.value })
                }
                placeholder={placeholder}
                rows={5}
                data-testid={overallId}
              />
            </FormField>

            <FormField label={scopedLabel} description={scopedHint}>
              <div className="flex w-full min-w-0 flex-col gap-2">
                {section.scoped.length > 0 ? (
                  <SettingsGroup>
                    {section.scoped.map((item, index) => (
                      <ScopedInstructionRow
                        key={item.id}
                        kind={kind}
                        index={index}
                        item={item}
                        warnings={warningsByItemId.get(item.id) ?? []}
                        onEdit={(): void =>
                          setEdited({ item, index, isNew: false })
                        }
                        onDelete={(): void =>
                          onChange({
                            ...section,
                            scoped: section.scoped.filter(
                              (_candidate, candidateIndex) =>
                                candidateIndex !== index,
                            ),
                          })
                        }
                      />
                    ))}
                  </SettingsGroup>
                ) : null}
                <div>
                  <Button
                    size="compact"
                    variant="secondary"
                    aria-haspopup="dialog"
                    onClick={(): void =>
                      setEdited({
                        item: createScopedInstruction(),
                        index: section.scoped.length,
                        isNew: true,
                      })
                    }
                    data-testid={addId}
                  >
                    <PlusIcon size="sm" aria-hidden="true" />
                    Add instructions
                  </Button>
                </div>
              </div>
            </FormField>
          </div>
        </DialogModal>
      ) : null}
      {edited === null ? null : (
        <ScopedInstructionDialog
          // A dialog holds one instruction's draft.
          key={edited.item.id}
          kind={kind}
          edited={edited}
          count={section.scoped.length + (edited.isNew ? 1 : 0)}
          onSave={save}
          onClose={(): void => setEdited(null)}
        />
      )}
    </>
  );
}

interface GlobalInstructionsRowsProps {
  config: GlobalInstructionsConfig;
  onChange: (config: GlobalInstructionsConfig) => void;
}

/**
 * The Chats and Workflows instructions, a row each in Personalization's
 * Instructions group; each opens its instructions in a dialog. They reach a
 * session only when it starts.
 */
export function GlobalInstructionsRows({
  config,
  onChange,
}: GlobalInstructionsRowsProps): JSX.Element {
  return (
    <>
      <InstructionKindRow
        kind="chats"
        label="Chats"
        description="Added to every new chat."
        title="Chat instructions"
        everyLabel="Every new chat"
        placeholder="How you like agents to work."
        scopedLabel="For some chats"
        scopedHint="Added only to the chats that match."
        scopedNoun="for some chats"
        section={config.chats}
        onChange={(chats): void => onChange({ ...config, chats })}
      />
      <InstructionKindRow
        kind="pipelines"
        label="Workflows"
        description="Added to every workflow run."
        title="Workflow instructions"
        everyLabel="Every workflow run"
        placeholder="What every workflow should know."
        scopedLabel="For some workflows"
        scopedHint="Added only to the workflow runs that match."
        scopedNoun="for some workflows"
        section={config.pipelines}
        onChange={(pipelines): void => onChange({ ...config, pipelines })}
      />
    </>
  );
}
