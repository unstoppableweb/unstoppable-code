'use client';

import { useId, type JSX, type ReactNode } from 'react';
import { SettingsRowsRow, ToggleSwitch } from '@canopy/ui-shared/components';

/** A toggle row for one event, as "Always allow Bot changes" draws it. */
export function EventToggleRow({
  name,
  line,
  checked,
  disabled,
  onChange,
  testId,
  children,
}: {
  readonly name: string;
  readonly line: ReactNode;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (on: boolean) => void;
  readonly testId: string;
  readonly children?: ReactNode;
}): JSX.Element {
  const lineId = useId();
  return (
    <SettingsRowsRow
      label={name}
      description={<span id={lineId}>{line}</span>}
      control={
        <ToggleSwitch
          label={name}
          describedBy={lineId}
          checked={checked}
          disabled={disabled}
          onChange={onChange}
          dataTestId={testId}
        />
      }
      dataTestId={`${testId}-row`}
    >
      {children}
    </SettingsRowsRow>
  );
}
