import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Button,
  Checkbox,
  ChoiceList,
  ChoiceField,
  DateField,
  DialogModal,
  FieldError,
  FilterDropdown,
  FormField,
  Heading,
  InlineTextInput,
  ModelPickerTriggerControl,
  PageSearchControls,
  PageSearchField,
  PageSearchRow,
  Radio,
  SearchField,
  Select,
  type SelectOption,
  SettingsFieldButton,
  SettingsSelect,
  SortDropdown,
  Surface,
  TextArea,
  TextInput,
  type TextInputDensity,
  ThinkingLevelControl,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  THINKING_LEVELS as CANONICAL_THINKING_LEVELS,
  type ThinkingLevel,
} from '@canopy/protocol/thinking';
import { SearchIcon, SparkleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SpecimenPanel } from './componentsLabParts';

const LONG_VALUE =
  'A very long value that keeps going well past the edge of the field so the overflow can be judged';

const ENVIRONMENTS: readonly SelectOption[] = [
  { value: 'staging', label: 'Staging' },
  { value: 'production', label: 'Production' },
  { value: 'preview', label: 'Preview (unavailable)', disabled: true },
];

const ROLES = [
  { value: 'member', label: 'Member' },
  { value: 'admin', label: 'Admin' },
  { value: 'owner', label: 'Owner' },
] as const;

const THINKING_LEVELS: readonly ThinkingLevel[] =
  CANONICAL_THINKING_LEVELS.filter(
    (level) => level !== 'low' && level !== 'ultra',
  );

function Drive({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    const target = ref.current?.querySelector<HTMLElement>(
      'input, textarea, select, button[role="combobox"], button, [tabindex]',
    );
    target?.focus({ preventScroll: true });
  }, [active]);
  return (
    <div ref={ref} className="flex min-w-0">
      {children}
    </div>
  );
}

const STATE_COLUMNS = [
  'Empty, placeholder',
  'Filled',
  'Long value',
  'Focused',
  'Disabled',
  'Read-only',
  'Invalid + error',
  'Help text',
  'Error + help',
  'Leading / trailing',
] as const;

type StateColumn = (typeof STATE_COLUMNS)[number];

interface StateRow {
  readonly id: string;
  readonly name: string;
  readonly cell: (state: StateColumn, focused: boolean) => ReactNode;
}

const NOT_APPLICABLE = <span className="text-xs fg-quaternary">—</span>;

function textInputRow(density: TextInputDensity, name: string): StateRow {
  return {
    id: `text-${density}`,
    name,
    cell: (state, focused): ReactNode => {
      const base = {
        density,
        'aria-label': `${name} ${state}`,
        placeholder: 'Organization name',
      } as const;
      switch (state) {
        case 'Empty, placeholder':
          return <TextInput {...base} />;
        case 'Filled':
          return <TextInput {...base} defaultValue="Acme" />;
        case 'Long value':
          return <TextInput {...base} defaultValue={LONG_VALUE} />;
        case 'Focused':
          return (
            <Drive active={focused}>
              <TextInput {...base} defaultValue="Acme" />
            </Drive>
          );
        case 'Disabled':
          return <TextInput {...base} defaultValue="Acme" disabled />;
        case 'Read-only':
          return <TextInput {...base} defaultValue="Acme" readOnly />;
        case 'Invalid + error':
          return (
            <FormField label="Name" error="Enter a name.">
              {(control) => <TextInput {...control} density={density} />}
            </FormField>
          );
        case 'Help text':
          return (
            <FormField label="Name" description="Shown to your team.">
              {(control) => (
                <TextInput {...control} density={density} defaultValue="Acme" />
              )}
            </FormField>
          );
        case 'Error + help':
          return (
            <FormField
              label="Name"
              description="Shown to your team."
              error="Enter a name."
            >
              {(control) => <TextInput {...control} density={density} />}
            </FormField>
          );
        case 'Leading / trailing':
          return (
            <div className="flex w-full flex-col gap-2">
              <TextInput
                density={density}
                leading="@"
                defaultValue="daniil"
                aria-label="Username"
              />
              <TextInput
                density={density}
                trailing="days"
                defaultValue="30"
                aria-label="Retention"
              />
              <TextInput
                density={density}
                leading={<SearchIcon size={14} />}
                defaultValue="With an icon"
                aria-label="Icon adornment"
              />
            </div>
          );
      }
    },
  };
}

const TEXT_AREA_ROW: StateRow = {
  id: 'textarea',
  name: 'TextArea',
  cell: (state, focused): ReactNode => {
    const base = {
      'aria-label': `TextArea ${state}`,
      placeholder: 'Tell people what you build.',
    } as const;
    switch (state) {
      case 'Empty, placeholder':
        return <TextArea {...base} />;
      case 'Filled':
        return <TextArea {...base} defaultValue="I build developer tools." />;
      case 'Long value':
        return (
          <TextArea {...base} defaultValue={`${LONG_VALUE}. ${LONG_VALUE}.`} />
        );
      case 'Focused':
        return (
          <Drive active={focused}>
            <TextArea {...base} defaultValue="I build developer tools." />
          </Drive>
        );
      case 'Disabled':
        return <TextArea {...base} defaultValue="I build tools." disabled />;
      case 'Read-only':
        return <TextArea {...base} defaultValue="I build tools." readOnly />;
      case 'Invalid + error':
        return (
          <FormField label="Bio" error="Write a short bio.">
            {(control) => <TextArea {...control} />}
          </FormField>
        );
      case 'Help text':
        return (
          <FormField label="Bio" description="Up to 160 characters.">
            {(control) => (
              <TextArea {...control} defaultValue="I build tools." />
            )}
          </FormField>
        );
      case 'Error + help':
        return (
          <FormField
            label="Bio"
            description="Up to 160 characters."
            error="Write a short bio."
          >
            {(control) => <TextArea {...control} />}
          </FormField>
        );
      case 'Leading / trailing':
        return NOT_APPLICABLE;
    }
  },
};

function fieldButtonCell(state: StateColumn, focused: boolean): ReactNode {
  const render = (value: string, disabled = false): JSX.Element => (
    <SettingsFieldButton
      aria-label={`Plugins: ${value}`}
      disabled={disabled}
      onClick={() => undefined}
    >
      {value}
    </SettingsFieldButton>
  );
  switch (state) {
    case 'Empty, placeholder':
      return render('None added');
    case 'Filled':
      return render('3 added');
    case 'Long value':
      return render(LONG_VALUE);
    case 'Focused':
      return <Drive active={focused}>{render('3 added')}</Drive>;
    case 'Disabled':
      return render('3 added', true);
    default:
      return NOT_APPLICABLE;
  }
}

function selectCell(
  kind: 'select' | 'settings-select',
  state: StateColumn,
  focused: boolean,
): ReactNode {
  const render = (props: {
    readonly value: string | null;
    readonly disabled?: boolean;
    readonly id?: string;
    readonly 'aria-describedby'?: string;
    readonly 'aria-invalid'?: true;
  }): JSX.Element =>
    kind === 'select' ? (
      <Select
        {...props}
        aria-label="Environment"
        placeholder="Choose an environment"
        options={ENVIRONMENTS}
        onValueChange={() => undefined}
      />
    ) : (
      <SettingsSelect
        id={props.id}
        aria-describedby={props['aria-describedby']}
        aria-invalid={props['aria-invalid']}
        aria-label="Environment"
        value={props.value}
        disabled={props.disabled}
        placeholder="Choose"
        options={ENVIRONMENTS}
        onValueChange={() => undefined}
      />
    );
  switch (state) {
    case 'Empty, placeholder':
      return render({ value: null });
    case 'Filled':
      return render({ value: 'staging' });
    case 'Long value':
      return kind === 'select' ? (
        <Select
          aria-label="Long"
          options={[{ value: 'long', label: LONG_VALUE }]}
          value="long"
          onValueChange={() => undefined}
        />
      ) : (
        <SettingsSelect
          aria-label="Long"
          options={[{ value: 'long', label: LONG_VALUE }]}
          value="long"
          onValueChange={() => undefined}
        />
      );
    case 'Focused':
      return <Drive active={focused}>{render({ value: 'staging' })}</Drive>;
    case 'Disabled':
      return render({ value: 'staging', disabled: true });
    case 'Read-only':
      return NOT_APPLICABLE;
    case 'Invalid + error':
      return (
        <FormField label="Environment" error="Choose an environment.">
          {(control) => render({ ...control, value: null })}
        </FormField>
      );
    case 'Help text':
      return (
        <FormField label="Environment" description="Where previews deploy.">
          {(control) => render({ ...control, value: 'staging' })}
        </FormField>
      );
    case 'Error + help':
      return (
        <FormField
          label="Environment"
          description="Where previews deploy."
          error="Choose an environment."
        >
          {(control) => render({ ...control, value: null })}
        </FormField>
      );
    case 'Leading / trailing':
      return NOT_APPLICABLE;
  }
}

function dateCell(state: StateColumn, focused: boolean): ReactNode {
  const render = (props: {
    readonly value: string;
    readonly disabled?: boolean;
    readonly id?: string;
    readonly 'aria-describedby'?: string;
    readonly 'aria-invalid'?: true;
  }): JSX.Element => (
    <DateField
      {...props}
      aria-label="Start date"
      onValueChange={() => undefined}
    />
  );
  switch (state) {
    case 'Empty, placeholder':
      return render({ value: '' });
    case 'Filled':
      return render({ value: '2026-11-04' });
    case 'Long value':
      return NOT_APPLICABLE;
    case 'Focused':
      return <Drive active={focused}>{render({ value: '2026-11-04' })}</Drive>;
    case 'Disabled':
      return render({ value: '2026-11-04', disabled: true });
    case 'Read-only':
      return NOT_APPLICABLE;
    case 'Invalid + error':
      return (
        <FormField label="Start date" error="Choose a date.">
          {(control) => render({ ...control, value: '' })}
        </FormField>
      );
    case 'Help text':
      return (
        <FormField label="Start date" description="The first day it runs.">
          {(control) => render({ ...control, value: '2026-11-04' })}
        </FormField>
      );
    case 'Error + help':
      return (
        <FormField
          label="Start date"
          description="The first day it runs."
          error="Choose a date."
        >
          {(control) => render({ ...control, value: '' })}
        </FormField>
      );
    case 'Leading / trailing':
      return NOT_APPLICABLE;
  }
}

function searchRow(size: 'sm' | 'md'): StateRow {
  return {
    id: `search-${size}`,
    name: `SearchField ${size === 'sm' ? '28px' : '32px'}`,
    cell: (state, focused): ReactNode => {
      switch (state) {
        case 'Empty, placeholder':
          return <ControlledSearch size={size} initial="" />;
        case 'Filled':
          return (
            <ControlledSearch size={size} initial="deploy" count="2 of 6" />
          );
        case 'Long value':
          return <ControlledSearch size={size} initial={LONG_VALUE} />;
        case 'Focused':
          return (
            <Drive active={focused}>
              <ControlledSearch size={size} initial="deploy" />
            </Drive>
          );
        case 'Disabled':
          return <ControlledSearch size={size} initial="" disabled />;
        default:
          return NOT_APPLICABLE;
      }
    },
  };
}

function ControlledSearch({
  size,
  initial,
  count,
  disabled,
}: {
  readonly size: 'sm' | 'md';
  readonly initial: string;
  readonly count?: string;
  readonly disabled?: boolean;
}): JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <SearchField
      size={size}
      value={value}
      onValueChange={setValue}
      aria-label="Search workflows"
      placeholder="Search workflows"
      count={value ? count : undefined}
      disabled={disabled}
      className="w-full"
    />
  );
}

const INLINE_ROW: StateRow = {
  id: 'inline',
  name: 'InlineTextInput (at rest / editing)',
  cell: (state, focused): ReactNode => {
    switch (state) {
      case 'Empty, placeholder':
        return <LabInline initial="" placeholder="Untitled chat" />;
      case 'Filled':
        return <LabInline initial="Fix login redirect" />;
      case 'Long value':
        return <LabInline initial={LONG_VALUE} />;
      case 'Focused':
        return (
          <Drive active={focused}>
            <LabInline initial="Fix login redirect" />
          </Drive>
        );
      case 'Disabled':
        return <LabInline initial="Fix login redirect" disabled />;
      case 'Read-only':
        return <LabInline initial="Fix login redirect" readOnly />;
      default:
        return NOT_APPLICABLE;
    }
  },
};

function LabInline({
  initial,
  placeholder,
  disabled,
  readOnly,
}: {
  readonly initial: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
}): JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <InlineTextInput
      aria-label="Chat title"
      value={value}
      onCommit={setValue}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
    />
  );
}

const DIALOG_FIELD_ROW: StateRow = {
  id: 'dialog-field',
  name: 'FormField in a dialog',
  cell: (state): ReactNode => {
    switch (state) {
      case 'Filled':
        return (
          <FormField label="Organization name" id="lab-dialog-name">
            <TextInput
              id="lab-dialog-name"
              density="settings"
              defaultValue="Acme"
            />
          </FormField>
        );
      case 'Help text':
        return (
          <FormField
            label="Organization name"
            id="lab-dialog-help"
            description="You can change this later."
          >
            <TextInput
              id="lab-dialog-help"
              density="settings"
              defaultValue="Acme"
            />
          </FormField>
        );
      case 'Error + help':
        return (
          <FormField
            label="Organization name"
            id="lab-dialog-error"
            description="You can change this later."
            error="Enter a name."
          >
            <TextInput
              id="lab-dialog-error"
              density="settings"
              aria-invalid
              aria-describedby="lab-dialog-error-error"
            />
          </FormField>
        );
      case 'Disabled':
        return (
          <FormField label="Role" id="lab-dialog-role">
            <SettingsSelect
              id="lab-dialog-role"
              value="member"
              options={ROLES}
              onValueChange={() => undefined}
              disabled
            />
          </FormField>
        );
      default:
        return NOT_APPLICABLE;
    }
  },
};

const FIELD_ERROR_ROW: StateRow = {
  id: 'field-error',
  name: 'FieldError alone',
  cell: (state): ReactNode =>
    state === 'Invalid + error' ? (
      <div className="flex flex-col gap-2">
        <FieldError id="lab-error">
          Enter a name. A longer message wraps under the glyph like this.
        </FieldError>
        <FieldError id="lab-error-announced" announce>
          Couldn’t save. With announce, it is read out when it appears.
        </FieldError>
      </div>
    ) : (
      NOT_APPLICABLE
    ),
};

const CHOICE_LIST_ROW: StateRow = {
  id: 'choice-list',
  name: 'ChoiceList rows',
  cell: (state, focused): ReactNode => {
    switch (state) {
      case 'Empty, placeholder':
      case 'Filled':
        return (
          <ChoiceList aria-label="Notify me" className="w-full">
            <ChoiceField
              layout="row"
              checked={state === 'Filled'}
              readOnly
              label="Pull requests"
            />
            <ChoiceField
              layout="row"
              checked={false}
              readOnly
              label="Mentions"
            />
          </ChoiceList>
        );
      case 'Focused':
        return (
          <Drive active={focused}>
            <ChoiceList aria-label="Plan" className="w-full">
              <ChoiceField
                layout="row"
                kind="radio"
                checked
                readOnly
                label="Team"
              />
            </ChoiceList>
          </Drive>
        );
      case 'Disabled':
        return (
          <ChoiceList aria-label="Plan" className="w-full">
            <ChoiceField
              layout="row"
              kind="radio"
              checked={false}
              disabled
              end="Soon"
              label="Enterprise"
            />
          </ChoiceList>
        );
      case 'Long value':
        return (
          <ChoiceList aria-label="Repos" className="w-full">
            <ChoiceField layout="row" checked readOnly label={LONG_VALUE} />
          </ChoiceList>
        );
      default:
        return NOT_APPLICABLE;
    }
  },
};

const TOGGLE_ROW: StateRow = {
  id: 'toggle',
  name: 'ToggleSwitch',
  cell: (state, focused): ReactNode => {
    switch (state) {
      case 'Empty, placeholder':
        return <LabToggle initial={false} />;
      case 'Filled':
        return <LabToggle initial />;
      case 'Focused':
        return (
          <Drive active={focused}>
            <LabToggle initial />
          </Drive>
        );
      case 'Disabled':
        return (
          <div className="flex gap-3">
            <ToggleSwitch
              label="Off, disabled"
              checked={false}
              disabled
              onChange={() => undefined}
            />
            <ToggleSwitch
              label="On, disabled"
              checked
              disabled
              onChange={() => undefined}
            />
            <ToggleSwitch
              label="Off, unavailable"
              checked={false}
              unavailable
              onChange={() => undefined}
            />
            <ToggleSwitch
              label="On, unavailable"
              checked
              unavailable
              onChange={() => undefined}
            />
          </div>
        );
      default:
        return NOT_APPLICABLE;
    }
  },
};

function LabToggle({ initial }: { readonly initial: boolean }): JSX.Element {
  const [checked, setChecked] = useState(initial);
  return (
    <ToggleSwitch
      label="Notifications"
      checked={checked}
      onChange={setChecked}
    />
  );
}

const CAPSULE_ROW: StateRow = {
  id: 'capsules',
  name: 'Toolbar chips (stay capsules)',
  cell: (state, focused): ReactNode => {
    switch (state) {
      case 'Filled':
        return <ChipTriggers />;
      case 'Focused':
        return (
          <Drive active={focused}>
            <ModelPickerTriggerControl
              icon={<SparkleIcon size={14} />}
              label="Opus 5.5"
            />
          </Drive>
        );
      case 'Disabled':
        return (
          <ModelPickerTriggerControl
            icon={<SparkleIcon size={14} />}
            label="Opus 5.5"
            disabled
          />
        );
      default:
        return NOT_APPLICABLE;
    }
  },
};

function ChipTriggers(): JSX.Element {
  const [level, setLevel] = useState<ThinkingLevel | undefined>('high');
  return (
    <div className="flex flex-wrap items-center gap-1">
      <ModelPickerTriggerControl
        icon={<SparkleIcon size={14} />}
        label="Opus 5.5"
      />
      <ThinkingLevelControl
        variant="capsule"
        value={level}
        supportedLevels={THINKING_LEVELS}
        onChange={setLevel}
      />
    </div>
  );
}

const STATE_ROWS: readonly StateRow[] = [
  textInputRow('default', 'TextInput 36px'),
  textInputRow('compact', 'TextInput compact 28px'),
  textInputRow('settings', 'TextInput settings 28px'),
  TEXT_AREA_ROW,
  {
    id: 'select',
    name: 'Select 36px',
    cell: (state, focused) => selectCell('select', state, focused),
  },
  {
    id: 'settings-select',
    name: 'SettingsSelect 28px',
    cell: (state, focused) => selectCell('settings-select', state, focused),
  },
  {
    id: 'settings-field-button',
    name: 'SettingsFieldButton 28px',
    cell: fieldButtonCell,
  },
  { id: 'date-field', name: 'DateField 36px', cell: dateCell },
  searchRow('sm'),
  searchRow('md'),
  INLINE_ROW,
  DIALOG_FIELD_ROW,
  FIELD_ERROR_ROW,
  CHOICE_LIST_ROW,
  TOGGLE_ROW,
  CAPSULE_ROW,
];

const CHOICE_MATRIX_ROWS = [
  {
    id: 'radio-off',
    name: 'Radio, unselected',
    kind: 'radio',
    checked: false,
    mixed: false,
  },
  {
    id: 'radio-on',
    name: 'Radio, selected',
    kind: 'radio',
    checked: true,
    mixed: false,
  },
  {
    id: 'checkbox-off',
    name: 'Checkbox, unselected',
    kind: 'checkbox',
    checked: false,
    mixed: false,
  },
  {
    id: 'checkbox-on',
    name: 'Checkbox, selected',
    kind: 'checkbox',
    checked: true,
    mixed: false,
  },
  {
    id: 'checkbox-mixed',
    name: 'Checkbox, mixed',
    kind: 'checkbox',
    checked: false,
    mixed: true,
  },
] as const;

const CHOICE_MATRIX_COLUMNS = [
  'Default',
  'Hover',
  'Pressed',
  'Focused',
  'Disabled',
] as const;

export function ChoiceMatrix({
  kind,
}: {
  readonly kind?: 'radio' | 'checkbox';
} = {}): JSX.Element {
  const [focusRow, setFocusRow] = useState('');
  const rows = kind
    ? CHOICE_MATRIX_ROWS.filter((row) => row.kind === kind)
    : CHOICE_MATRIX_ROWS;
  return (
    <div className="flex min-w-0 flex-col gap-2 overflow-x-auto">
      {kind === undefined ? (
        <Heading level={2} variant="title" data-lab-toc="">
          Radio and checkbox
        </Heading>
      ) : null}
      <Surface variant="subtle" className="w-max">
        <div
          className="grid gap-px"
          style={{
            gridTemplateColumns: `168px repeat(${CHOICE_MATRIX_COLUMNS.length}, 110px)`,
            width: 'max-content',
          }}
        >
          <Surface variant="pane" padding="tight">
            <span className="text-xs font-medium fg-tertiary">Mark</span>
          </Surface>
          {CHOICE_MATRIX_COLUMNS.map((column) => (
            <Surface key={column} variant="pane" padding="tight">
              <span className="text-xs font-medium fg-tertiary">{column}</span>
            </Surface>
          ))}
          {rows.map((row) => (
            <Fragment key={row.id}>
              <Surface variant="pane" padding="tight">
                <div className="flex flex-col items-start gap-1 text-xs">
                  <span>{row.name}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setFocusRow(row.id)}
                  >
                    Focus
                  </Button>
                </div>
              </Surface>
              {CHOICE_MATRIX_COLUMNS.map((column) => {
                const props = {
                  'aria-label': `${row.name}, ${column}`,
                  checked: row.checked,
                  readOnly: true,
                  disabled: column === 'Disabled',
                  forceState:
                    column === 'Hover'
                      ? ('hover' as const)
                      : column === 'Pressed'
                        ? ('pressed' as const)
                        : undefined,
                };
                const mark =
                  row.kind === 'radio' ? (
                    <Radio {...props} />
                  ) : (
                    <Checkbox {...props} indeterminate={row.mixed} />
                  );
                return (
                  <Surface
                    key={column}
                    variant="pane"
                    className="flex flex-col justify-center"
                    data-row={row.id}
                    data-state={column}
                  >
                    <div className="flex min-h-12 items-center justify-center">
                      {column === 'Focused' ? (
                        <Drive active={focusRow === row.id}>{mark}</Drive>
                      ) : (
                        mark
                      )}
                    </div>
                  </Surface>
                );
              })}
            </Fragment>
          ))}
        </div>
      </Surface>
    </div>
  );
}

const FIELD_STATE_TITLES: Readonly<Record<string, string>> = {
  'text-default': 'Default, 36px',
  'text-compact': 'Compact, 28px',
  'text-settings': 'Settings, 28px',
  textarea: 'States',
  select: 'Select, 36px',
  'settings-select': 'Settings select, 28px',
  'settings-field-button': 'Settings field button, 28px',
  'date-field': 'States',
  'search-sm': 'Small, 28px',
  'search-md': 'Page search, 32px',
  inline: 'At rest and editing',
  'dialog-field': 'Dialog form field',
  'field-error': 'Error on its own',
  'choice-list': 'Choice list rows',
  toggle: 'States',
  capsules: 'States',
};

const STATE_NAME_OFFSET_CLASS: Readonly<Record<string, string>> = {
  'text-compact': 'pt-1',
  'text-settings': 'pt-1',
  'settings-select': 'pt-1',
  'settings-field-button': 'pt-1',
  'search-sm': 'pt-1',
  'search-md': 'pt-1.5',
  inline: 'pt-1',
  toggle: 'pt-0',
  capsules: 'pt-1',
  'field-error': 'pt-0',
  'dialog-field': 'pt-0',
};

const LABELLED_STATES: ReadonlySet<string> = new Set([
  'Invalid + error',
  'Help text',
  'Error + help',
]);

export function FieldStates({
  rows,
}: {
  readonly rows: readonly string[];
}): JSX.Element {
  const [focusRow, setFocusRow] = useState('');
  const shown = rows.flatMap((id) => STATE_ROWS.filter((row) => row.id === id));
  return (
    <div className="flex flex-col gap-6">
      {shown.map((row) => (
        <SpecimenPanel
          key={row.id}
          title={FIELD_STATE_TITLES[row.id] ?? row.name}
        >
          <div className="flex flex-col gap-5" role="list">
            {STATE_COLUMNS.map((column) => {
              const focused = focusRow === row.id;
              const content = row.cell(column, focused);
              if (content === NOT_APPLICABLE) return null;
              const nameOffset = LABELLED_STATES.has(column)
                ? 'pt-0'
                : (STATE_NAME_OFFSET_CLASS[row.id] ?? 'pt-2');
              return (
                <div
                  key={column}
                  role="listitem"
                  className="grid grid-cols-[9rem_minmax(0,1fr)] items-start gap-x-6"
                  data-state={column}
                  data-row={row.id}
                >
                  <span
                    className={`text-xs leading-5 text-pretty fg-secondary ${nameOffset}`}
                    data-state-name=""
                  >
                    {column}
                  </span>
                  <div className="flex min-w-0 items-center gap-2">
                    <div
                      className="w-full max-w-90 min-w-0"
                      data-state-specimen=""
                    >
                      {content}
                    </div>
                    {column === 'Focused' && !focused ? (
                      <Button
                        size="compact"
                        variant="ghost"
                        onClick={(): void => setFocusRow(row.id)}
                      >
                        Focus
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </SpecimenPanel>
      ))}
    </div>
  );
}

function SettingsFormDemo(): JSX.Element {
  const [name, setName] = useState('');
  const [retention, setRetention] = useState('30');
  const [environment, setEnvironment] = useState<string | null>(null);
  const [role, setRole] = useState<(typeof ROLES)[number]['value']>('member');
  const [bio, setBio] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [emails, setEmails] = useState(true);
  const nameError =
    submitted && name.trim() === '' ? 'Enter an organization name.' : null;
  const environmentError =
    submitted && environment === null ? 'Choose an environment.' : null;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setSubmitted(true);
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
      <FormField
        label="Organization name"
        description="Shown to everyone you invite."
        error={nameError}
      >
        {(control) => (
          <TextInput
            {...control}
            density="settings"
            value={name}
            placeholder="Acme Engineering"
            onChange={(event) => {
              setName(event.target.value);
              setSubmitted(false);
            }}
          />
        )}
      </FormField>
      <FormField
        label="Keep history for"
        description="Older chats are archived."
      >
        {(control) => (
          <div className="w-36">
            <TextInput
              {...control}
              density="settings"
              type="number"
              trailing="days"
              value={retention}
              onChange={(event) => setRetention(event.target.value)}
            />
          </div>
        )}
      </FormField>
      <FormField label="Preview environment" error={environmentError}>
        {(control) => (
          <SettingsSelect
            id={control.id}
            aria-describedby={control['aria-describedby']}
            aria-invalid={control['aria-invalid']}
            width="field"
            placeholder="Choose an environment"
            options={ENVIRONMENTS}
            value={environment}
            onValueChange={(next) => {
              setEnvironment(next);
              setSubmitted(false);
            }}
          />
        )}
      </FormField>
      <FormField label="Default role">
        {(control) => (
          <SettingsSelect
            id={control.id}
            aria-describedby={control['aria-describedby']}
            value={role}
            options={ROLES}
            onValueChange={setRole}
          />
        )}
      </FormField>
      <FormField label="Bio (optional)" description="Up to 160 characters.">
        {(control) => (
          <TextArea
            {...control}
            rows={3}
            value={bio}
            onChange={(event) => setBio(event.target.value)}
          />
        )}
      </FormField>
      <div className="flex items-center gap-3">
        <ToggleSwitch
          label="Email me about updates"
          checked={emails}
          onChange={setEmails}
        />
        <span className="text-xs fg-primary">Email me about updates</span>
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="compact" variant="primary">
          Save
        </Button>
        <Button
          type="button"
          size="compact"
          variant="secondary"
          onClick={() => {
            setSubmitted(false);
            setName('');
            setEnvironment(null);
          }}
        >
          Reset
        </Button>
      </div>
    </form>
  );
}

function TallFormDemo(): JSX.Element {
  const [title, setTitle] = useState('');
  const [environment, setEnvironment] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(true);
      }}
    >
      <FormField
        label="Title"
        error={submitted && title.trim() === '' ? 'Enter a title.' : null}
      >
        {(control) => (
          <TextInput
            {...control}
            value={title}
            placeholder="Release notes"
            onChange={(event) => {
              setTitle(event.target.value);
              setSubmitted(false);
            }}
          />
        )}
      </FormField>
      <FormField
        label="Environment"
        error={
          submitted && environment === null ? 'Choose an environment.' : null
        }
      >
        {(control) => (
          <Select
            {...control}
            options={ENVIRONMENTS}
            value={environment}
            onValueChange={(next) => {
              setEnvironment(next);
              setSubmitted(false);
            }}
          />
        )}
      </FormField>
      <div className="flex gap-2">
        <Button type="submit" size="lg" variant="primary">
          Create
        </Button>
      </div>
    </form>
  );
}

function TwoFactorRowDemo(): JSX.Element {
  const [code, setCode] = useState('');
  return (
    <FormField label="Authentication code">
      {(control) => (
        <div className="flex items-center gap-2">
          <div className="w-40">
            <TextInput
              {...control}
              density="settings"
              mono
              inputMode="numeric"
              value={code}
              placeholder="123456"
              onChange={(event) => setCode(event.target.value)}
            />
          </div>
          <Button size="compact" variant="primary">
            Verify
          </Button>
          <Button size="compact" variant="secondary">
            Cancel
          </Button>
        </div>
      )}
    </FormField>
  );
}

function SearchRowDemo(): JSX.Element {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<readonly ('running' | 'done')[]>([]);
  const [sort, setSort] = useState<'recent' | 'name'>('recent');
  return (
    <PageSearchRow>
      <PageSearchField
        value={query}
        onValueChange={setQuery}
        aria-label="Search workflows"
        placeholder="Search workflows"
        count={query ? '2 of 6' : undefined}
      />
      <PageSearchControls>
        <FilterDropdown
          title="Status"
          label={status.length === 0 ? 'Any status' : status.join(', ')}
          anyLabel="Any status"
          options={[
            { value: 'running', label: 'Running', count: 2 },
            { value: 'done', label: 'Done', count: 4 },
          ]}
          selected={status}
          onToggle={(value) =>
            setStatus((current) =>
              current.includes(value)
                ? current.filter((entry) => entry !== value)
                : [...current, value],
            )
          }
          onClear={() => setStatus([])}
          multiple
          size="page"
          testId="lab-status-filter"
        />
        <SortDropdown
          value={sort}
          options={[
            { value: 'recent', label: 'Recently run' },
            { value: 'name', label: 'Name' },
          ]}
          onChange={setSort}
          testId="lab-sort"
        />
      </PageSearchControls>
    </PageSearchRow>
  );
}

function InlineRenameDemo(): JSX.Element {
  const [title, setTitle] = useState('Fix login redirect');
  const [log, setLog] = useState<readonly string[]>([]);
  return (
    <div className="flex flex-col gap-2">
      <InlineTextInput
        aria-label="Chat title"
        value={title}
        onCommit={(next) => {
          const trimmed = next.trim();
          if (trimmed === '') {
            setLog((current) => ['Rejected an empty title', ...current]);
            return;
          }
          setTitle(trimmed);
          setLog((current) => [`Committed “${trimmed}”`, ...current]);
        }}
        onCancel={() => setLog((current) => ['Cancelled', ...current])}
      />
      <p className="text-xs fg-tertiary">
        Enter commits, Escape restores, clicking away commits. Last:{' '}
        {log[0] ?? 'nothing yet'}
      </p>
    </div>
  );
}

function DialogDemo(): JSX.Element {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<(typeof ROLES)[number]['value']>('member');
  const [submitted, setSubmitted] = useState(false);
  const invalid = submitted && !email.includes('@');
  return (
    <>
      <div>
        <Button
          size="compact"
          variant="secondary"
          onClick={() => setOpen(true)}
        >
          Open the invite dialog
        </Button>
      </div>
      {open ? (
        <DialogModal
          title="Invite a teammate"
          onClose={() => {
            setOpen(false);
            setSubmitted(false);
          }}
          maxWidth="md"
        >
          <form
            className="flex flex-col gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              setSubmitted(true);
            }}
          >
            <FormField
              label="Email"
              id="lab-invite-email"
              description="They get a link to join."
              error={invalid ? 'Enter an email address.' : null}
            >
              <TextInput
                id="lab-invite-email"
                density="settings"
                type="email"
                value={email}
                aria-invalid={invalid || undefined}
                aria-describedby={
                  invalid ? 'lab-invite-email-error' : undefined
                }
                onChange={(event) => {
                  setEmail(event.target.value);
                  setSubmitted(false);
                }}
              />
            </FormField>
            <FormField label="Role" id="lab-invite-role">
              <SettingsSelect
                id="lab-invite-role"
                value={role}
                options={ROLES}
                onValueChange={setRole}
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                size="compact"
                variant="secondary"
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="compact" variant="primary">
                Invite
              </Button>
            </div>
          </form>
        </DialogModal>
      ) : null}
    </>
  );
}

function ChoicesDemo(): JSX.Element {
  const [picked, setPicked] = useState<readonly string[]>(['prs']);
  const [plan, setPlan] = useState('team');
  const toggle = (value: string): void =>
    setPicked((current) =>
      current.includes(value)
        ? current.filter((entry) => entry !== value)
        : [...current, value],
    );
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <ChoiceList aria-label="Notify me about">
        {[
          ['prs', 'Pull requests'],
          ['mentions', 'Mentions'],
          ['digests', 'Weekly digests'],
        ].map(([value, label]) => (
          <ChoiceField
            key={value}
            layout="row"
            checked={picked.includes(value ?? '')}
            onChange={() => toggle(value ?? '')}
            label={label}
          />
        ))}
      </ChoiceList>
      <ChoiceList aria-label="Plan">
        {[
          ['team', 'Team'],
          ['business', 'Business'],
        ].map(([value, label]) => (
          <ChoiceField
            key={value}
            layout="row"
            kind="radio"
            checked={plan === value}
            onChange={() => setPlan(value ?? 'team')}
            label={label}
          />
        ))}
      </ChoiceList>
    </div>
  );
}

const FIELD_DEMOS = {
  'settings-form': {
    title: 'Settings form',
    hint: 'Submit with empty fields to see errors',
    Demo: SettingsFormDemo,
  },
  'tall-form': {
    title: '36px form',
    hint: 'Select beside 36px fields',
    Demo: TallFormDemo,
  },
  dialog: { title: 'Dialog form', hint: undefined, Demo: DialogDemo },
  'inline-rename': {
    title: 'Inline rename',
    hint: undefined,
    Demo: InlineRenameDemo,
  },
  'two-factor': {
    title: 'Field beside capsule buttons',
    hint: undefined,
    Demo: TwoFactorRowDemo,
  },
  choices: { title: 'Choices', hint: undefined, Demo: ChoicesDemo },
  'search-row': {
    title: 'Page search row',
    hint: 'The field is a rectangle; filters stay capsules',
    Demo: SearchRowDemo,
  },
  chips: {
    title: 'Composer chips',
    hint: 'They stay capsules',
    Demo: ChipTriggers,
  },
} as const;

export type FieldsDemoId = keyof typeof FIELD_DEMOS;

export function FieldsDemo({
  demo,
}: {
  readonly demo: FieldsDemoId;
}): JSX.Element {
  const { title, hint, Demo } = FIELD_DEMOS[demo];
  return (
    <SpecimenPanel title={title} hint={hint}>
      <Demo />
    </SpecimenPanel>
  );
}
