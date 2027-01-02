import type { JSX, ReactNode } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsValue,
} from './SettingsRows';

export function ValueRows({
  dataTestId,
  children,
}: {
  readonly dataTestId?: string;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <SettingsRowsGroup surface="list" dataTestId={dataTestId}>
      {children}
    </SettingsRowsGroup>
  );
}

export interface ValueRowProps {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly note?: ReactNode;
  readonly swatch?: string;
  readonly share?: string;
  readonly numeric?: boolean;
  readonly mono?: boolean;
  readonly title?: string;
  readonly dataTestId?: string;
  readonly valueTestId?: string;
}

export function ValueRow({
  label,
  value,
  note,
  swatch,
  share,
  numeric = true,
  mono = false,
  title,
  dataTestId,
  valueTestId,
}: ValueRowProps): JSX.Element {
  return (
    <SettingsRowsRow
      fact
      dataTestId={dataTestId}
      label={
        swatch === undefined ? (
          label
        ) : (
          <span className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-xs"
              style={{ backgroundColor: swatch }}
            />
            {label}
          </span>
        )
      }
      description={note}
      control={
        <>
          <SettingsRowsValue
            numeric={numeric}
            mono={mono}
            dataTestId={valueTestId}
            title={title}
          >
            {value}
          </SettingsRowsValue>
          {share === undefined ? null : (
            <span className="w-12 shrink-0 text-right text-s tabular-nums fg-secondary">
              {share}
            </span>
          )}
        </>
      }
    />
  );
}
