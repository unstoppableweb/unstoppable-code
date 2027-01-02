import type { JSX, ReactNode } from 'react';
import { ToggleSwitch } from '../../primitives/ToggleSwitch';
import { Heading } from '../../primitives/Heading';

export const SETTINGS_CARD_CLASS = 'flex flex-col gap-3';
export const SETTINGS_GROUP_SURFACE_CLASS =
  'rounded-lg bg-secondary px-4 ring-[length:var(--border-hairline)] ring-line-base';
export const SETTINGS_GROUP_ROW_SPAN_CLASS =
  'settings-row-dividers *:-mx-4 *:px-4';
export const SETTINGS_GROUP_CLASS = `flex flex-col divide-y ${SETTINGS_GROUP_SURFACE_CLASS} ${SETTINGS_GROUP_ROW_SPAN_CLASS} *:py-3`;
export const SETTINGS_GROUP_GRID_CLASS = `grid divide-y ${SETTINGS_GROUP_SURFACE_CLASS} *:py-3`;
export const SETTINGS_GROUP_GRID_ROW_CLASS =
  'col-span-full grid grid-cols-subgrid items-center gap-y-3';
export const SETTINGS_CARD_GROUP_CLASS = `${SETTINGS_GROUP_SURFACE_CLASS} py-4 has-[.settings-card-row,[data-settings-card-rows]]:py-0 [&>*:first-child]:mt-0`;
export const SETTINGS_CARD_TITLE_CLASS =
  'text-m font-medium text-pretty fg-primary';
export const SETTINGS_CARD_SUBTITLE_CLASS = 'text-xs text-pretty fg-secondary';

export interface SettingsCardProps {
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
  testId?: string;
}

export function SettingsCard({
  title,
  subtitle,
  children,
  testId,
}: SettingsCardProps): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS} data-testid={testId}>
      <div className="flex min-w-0 flex-col gap-1">
        {typeof title === 'string' ? (
          <Heading level={2} variant="section">
            {title}
          </Heading>
        ) : (
          title
        )}
        {subtitle ? (
          <p className={SETTINGS_CARD_SUBTITLE_CLASS}>{subtitle}</p>
        ) : null}
      </div>
      {children ? (
        <div className={SETTINGS_CARD_GROUP_CLASS}>{children}</div>
      ) : null}
    </section>
  );
}

export const SETTINGS_CARD_ROW_CLASS =
  'settings-card-row box-content flex min-h-10 items-center justify-between gap-4 py-3 [&+&]:border-t [ul+&]:border-t';

export interface SettingsCardSwitchProps {
  readonly id?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly label: string;
  readonly onChange: (next: boolean) => void;
  readonly dataTestId?: string;
}

export function SettingsCardSwitch({
  id,
  checked,
  disabled,
  busy,
  label,
  onChange,
  dataTestId,
}: SettingsCardSwitchProps): JSX.Element {
  return (
    <ToggleSwitch
      id={id}
      checked={checked}
      disabled={disabled}
      busy={busy}
      label={label}
      onChange={onChange}
      dataTestId={dataTestId}
    />
  );
}
