import { type JSX } from 'react';
import { SettingsSelect, useInFormField } from '@canopy/ui-shared/components';
import type { EnvironmentDefinitionView } from '@canopy/desktop-shared/types';

export interface EnvironmentRuntimeSelectOption {
  id: string | null;
  label: string;
}

interface EnvironmentRuntimeSelectProps {
  environments: ReadonlyArray<EnvironmentDefinitionView>;
  fallbackOption?: EnvironmentRuntimeSelectOption;
  value: string | null;
  onChange: (next: string | null) => void;
  disabled?: boolean;
  testId?: string;
  ariaLabel?: string;
  variant?: 'field' | 'settings';
}

const FALLBACK_VALUE = '__fallback__';

export function EnvironmentRuntimeSelect({
  environments,
  fallbackOption,
  value,
  onChange,
  disabled,
  testId,
  ariaLabel,
  variant = 'field',
}: EnvironmentRuntimeSelectProps): JSX.Element {
  const inDialog = useInFormField();
  const selected =
    value === null && fallbackOption ? FALLBACK_VALUE : (value ?? '');

  const choose = (next: string): void => {
    if (next === FALLBACK_VALUE) {
      onChange(null);
      return;
    }
    onChange(next.length > 0 ? next : null);
  };

  return (
    <span
      className={`inline-flex ${
        variant === 'settings' && !inDialog ? 'w-52 shrink-0' : 'w-full'
      }`}
    >
      <SettingsSelect
        width="fill"
        value={selected}
        onValueChange={choose}
        disabled={disabled === true}
        aria-label={ariaLabel}
        data-testid={testId}
        options={[
          ...(fallbackOption
            ? [{ value: FALLBACK_VALUE, label: fallbackOption.label }]
            : []),
          ...environments.map((environment) => ({
            value: environment.id,
            label: `${environment.name}${environment.isDefault ? ' (default)' : ''}`,
          })),
        ]}
      />
    </span>
  );
}
