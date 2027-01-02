'use client';

import { useRef, type JSX } from 'react';
import { Select, type SelectOption } from '@canopy/ui-shared/components';

export interface PipelineIdChoice {
  readonly id: string;
  readonly name: string;
}

export interface PipelineIdEntry {
  readonly id: string;
  readonly label: string;
}

const USE_DEFAULT_LABEL = 'Use default';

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
