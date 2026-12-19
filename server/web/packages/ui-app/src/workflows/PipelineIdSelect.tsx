'use client';

/**
 * The dropdown a workflow input that names a Canopy id shows in place of a
 * text box: a project (`PipelineProjectSelect`) or a task
 * (`PipelineTaskSelect`). The value stays the id; the rows show names.
 */
import { useRef, type JSX } from 'react';
import { Select, type SelectOption } from '@canopy/ui-shared/components';

/** One thing an input can name: its id, and the name a row shows. */
export interface PipelineIdChoice {
  readonly id: string;
  readonly name: string;
}

/** One row of the picker. */
export interface PipelineIdEntry {
  /** The value the input takes when this row is chosen; `''` is the default. */
  readonly id: string;
  readonly label: string;
}

// Matches the shared field's empty option for an optional choice input.
const USE_DEFAULT_LABEL = 'Use default';

/**
 * The picker's rows, or `null` when there is nothing to choose, so the field
 * stays a text box. Rows that share a name get a number after the first
 * (`Site`, `Site (2)`), so they can be told apart without showing an id,
 * which click capture could record as button text. A current value that
 * isn't listed (a deleted project, say) stays selected under
 * `unlistedLabel`, so it is never cleared silently; the value itself is kept
 * and submitted unchanged. An optional input can go back to its default.
 */
export function pipelineIdEntries(
  choices: readonly PipelineIdChoice[],
  {
    value,
    required,
    unlistedLabel,
  }: {
    readonly value: string;
    readonly required: boolean;
    readonly unlistedLabel: string;
  },
): PipelineIdEntry[] | null {
  if (choices.length === 0) return null;
  // Every real name and built-in row is taken first, so a numbered label
  // never matches another row (`Site`, `Site`, `Site (2)` gives `Site (3)`).
  const taken = new Set<string>([
    ...choices.map((choice) => choice.name),
    unlistedLabel,
    USE_DEFAULT_LABEL,
  ]);
  const seenNames = new Set<string>();
  const entries: PipelineIdEntry[] = choices.map((choice) => {
    if (!seenNames.has(choice.name)) {
      seenNames.add(choice.name);
      return { id: choice.id, label: choice.name };
    }
    let n = 2;
    while (taken.has(`${choice.name} (${n})`)) n += 1;
    const label = `${choice.name} (${n})`;
    taken.add(label);
    return { id: choice.id, label };
  });
  if (value !== '' && !choices.some((choice) => choice.id === value)) {
    entries.push({ id: value, label: unlistedLabel });
  }
  return required
    ? entries
    : [{ id: '', label: USE_DEFAULT_LABEL }, ...entries];
}

export interface PipelineIdSelectProps {
  /** `undefined` while the list loads. */
  readonly entries: readonly PipelineIdEntry[] | undefined;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly id?: string;
  readonly disabled?: boolean;
  readonly required?: boolean;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly 'aria-invalid'?: boolean;
  readonly 'aria-describedby'?: string;
  readonly 'data-testid'?: string;
}

/** The dropdown, with its placeholders and the prefix of its option keys. */
export function PipelineIdSelect({
  entries,
  value,
  onChange,
  disabled = false,
  keyPrefix,
  placeholder,
  loadingPlaceholder,
  ...field
}: PipelineIdSelectProps & {
  readonly keyPrefix: string;
  readonly placeholder: string;
  readonly loadingPlaceholder: string;
}): JSX.Element {
  // Replay records option values, and an id can be derived from a name (a
  // project's local id, a worktree's branch), so the DOM sees opaque keys.
  // Each id keeps its key for as long as the picker is mounted, so a refresh
  // that reorders the list never moves the focused row onto another one.
  const keys = useRef(new Map<string, string>());
  const keyFor = (id: string): string => {
    if (id === '') return `${keyPrefix}-default`;
    let key = keys.current.get(id);
    if (key === undefined) {
      key = `${keyPrefix}-${keys.current.size}`;
      keys.current.set(id, key);
    }
    return key;
  };
  const rows = (entries ?? []).map((entry) => ({
    ...entry,
    key: keyFor(entry.id),
  }));
  const options: SelectOption[] = rows.map((row) => ({
    value: row.key,
    label: row.label,
    // Names, and an unlisted id typed earlier, are user content. The
    // default row is product copy.
    maskInReplay: row.id !== '',
  }));
  const chosen = rows.find((row) => row.id === value);
  return (
    <Select
      {...field}
      options={options}
      value={chosen?.key ?? null}
      onValueChange={(key) => {
        const row = rows.find((candidate) => candidate.key === key);
        if (row) onChange(row.id);
      }}
      placeholder={entries ? placeholder : loadingPlaceholder}
      disabled={disabled || entries === undefined}
    />
  );
}
