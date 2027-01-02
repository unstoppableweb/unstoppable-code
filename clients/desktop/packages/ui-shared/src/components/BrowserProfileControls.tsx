import type { CSSProperties, JSX } from 'react';
import { ToggleSwitch } from '../primitives/ToggleSwitch';
import { SettingsRowsRow } from './settings/SettingsRows';

export interface BrowserProfileBadgeProps {
  name: string;
  color?: string;
  unavailable?: boolean;
  className?: string;
  titleSuppressed?: boolean;
}

export function BrowserProfileDot({
  color,
}: {
  readonly color?: string;
}): JSX.Element {
  const dotStyle: CSSProperties | undefined = color
    ? { backgroundColor: color }
    : undefined;
  return (
    <span
      aria-hidden="true"
      className="h-2 w-2 shrink-0 rounded-full bg-accent"
      style={dotStyle}
    />
  );
}

export function BrowserProfileBadge({
  name,
  color,
  unavailable = false,
  className = '',
  titleSuppressed = false,
}: BrowserProfileBadgeProps): JSX.Element {
  const label = unavailable ? 'Unavailable profile' : name;
  return (
    <span
      className={`inline-flex min-w-0 items-center gap-1.5 ${className}`}
      title={titleSuppressed ? undefined : label}
    >
      <BrowserProfileDot {...(color ? { color } : {})} />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}

export interface BrowserProfilePermissionsProps {
  task: boolean;
  allowEnable: boolean;
  allowClear: boolean;
  disabled?: boolean;
  onEnableChange: (value: boolean) => void;
  onClearChange: (value: boolean) => void;
}

export function BrowserProfilePermissions({
  task,
  allowEnable,
  allowClear,
  disabled,
  onEnableChange,
  onClearChange,
}: BrowserProfilePermissionsProps): JSX.Element {
  return (
    <>
      {task ? null : (
        <Permission
          label="Agents can use this profile"
          value={allowEnable}
          disabled={disabled}
          description="Agents can open new tabs with it. Tabs already open keep working when this is off."
          onChange={onEnableChange}
        />
      )}
      <Permission
        label="Agents can clear this profile"
        value={allowClear}
        disabled={disabled}
        description="Agents can clear its cache and site data, or reset it."
        onChange={onClearChange}
      />
    </>
  );
}

interface PermissionProps {
  label: string;
  description: string;
  value: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}

function Permission({
  label,
  description,
  value,
  disabled,
  onChange,
}: PermissionProps): JSX.Element {
  return (
    <SettingsRowsRow
      label={label}
      description={description}
      control={
        <ToggleSwitch
          checked={value}
          disabled={disabled}
          label={label}
          onChange={onChange}
        />
      }
    />
  );
}
