import { useId, type JSX } from 'react';
import type { AppIcon } from '../icons/AppIcons';
import { InfoIcon } from '../icons/InfoIcon';
import { Button } from '../primitives/Button';
import { ControlLabel } from '../primitives/FormField';
import { ListRowFrame } from '../primitives/ListRow';
import { ToggleSwitch, ToggleSwitchField } from '../primitives/ToggleSwitch';
import { Tooltip } from '../primitives/Tooltip';
import { useRowToggleClick } from './settings/SettingsRows';

export function ProjectOptionToggle({
  label,
  icon: Icon,
  explanation,
  checked,
  onChange,
  disabled,
  dataTestId,
  toggleTestId,
}: {
  readonly label: string;
  readonly icon?: AppIcon;
  readonly explanation: string;
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly disabled?: boolean;
  readonly dataTestId?: string;
  readonly toggleTestId: string;
}): JSX.Element {
  const switchId = useId();
  const { controlRef, onRowClick } = useRowToggleClick();
  const toggle = {
    checked,
    disabled,
    label,
    onChange,
    dataTestId: toggleTestId,
  };
  const help = (
    <Tooltip
      label={<span className="block max-w-56 text-balance">{explanation}</span>}
      tone="inverse"
      showOnTouch
      showOnPress
    >
      <Button
        type="button"
        variant="ghost"
        size="2xs"
        iconOnly
        data-testid={`${dataTestId ?? toggleTestId}-info`}
        aria-label={`About ${label}`}
      >
        <InfoIcon />
      </Button>
    </Tooltip>
  );
  if (!Icon) {
    return (
      <div
        data-testid={dataTestId}
        className="flex min-w-0 items-center gap-1 pointer-coarse:gap-3"
      >
        <ToggleSwitchField
          {...toggle}
          size="sm"
          caption={<span className="pl-0.5 select-none">{label}</span>}
        />
        {help}
      </div>
    );
  }
  return (
    <ListRowFrame
      layout="project-option"
      state={disabled ? 'disabled' : 'pressable'}
      data-testid={dataTestId}
      onClick={onRowClick}
    >
      <span className="inline-flex shrink-0 fg-secondary">
        <Icon size="lg" />
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-1 pointer-coarse:gap-3">
        <ControlLabel htmlFor={switchId} appearance="inline">
          <span className="text-s font-medium fg-primary">{label}</span>
        </ControlLabel>
        {help}
      </div>
      <div ref={controlRef} className="flex">
        <ToggleSwitch {...toggle} id={switchId} />
      </div>
    </ListRowFrame>
  );
}
