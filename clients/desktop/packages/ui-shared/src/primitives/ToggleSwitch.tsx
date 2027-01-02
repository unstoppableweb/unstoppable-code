import { forwardRef, useId, type JSX, type ReactNode } from 'react';
import { useSettingsRowDescriptionId } from './SettingsRowDescription';

export type ToggleSwitchSize = 'md' | 'sm';

export interface ToggleSwitchProps {
  readonly id?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly unavailable?: boolean;
  readonly label: string;
  readonly describedBy?: string;
  readonly 'aria-describedby'?: string;
  readonly onChange: (next: boolean) => void;
  readonly dataTestId?: string;
  readonly size?: ToggleSwitchSize;
}

type SwitchTrackSize = ToggleSwitchSize | 'lg';

const TRACK_SIZE_CLASS_NAMES: Record<SwitchTrackSize, string> = {
  lg: 'h-5 w-9',
  md: 'h-4.5 w-8',
  sm: 'h-4 w-7',
};

const KNOB_SIZE_CLASS_NAMES: Record<SwitchTrackSize, string> = {
  lg: 'h-4 w-4 group-hover:w-4.5',
  md: 'h-3.5 w-3.5 group-hover:w-4',
  sm: 'h-3 w-3 group-hover:w-3.5',
};

const KNOB_ON_CLASS_NAMES: Record<SwitchTrackSize, string> = {
  lg: 'translate-x-4 group-hover:translate-x-3.5',
  md: 'translate-x-3.5 group-hover:translate-x-3',
  sm: 'translate-x-3 group-hover:translate-x-2.5',
};

const COARSE_HIT_AREA_CLASS_NAMES: Record<ToggleSwitchSize, string> = {
  md: 'pointer-coarse:before:-inset-x-1.5 pointer-coarse:before:-inset-y-3.25',
  sm: 'pointer-coarse:before:-inset-x-2 pointer-coarse:before:-inset-y-3.5',
};

const KNOB_STYLE = {
  transition: 'width 100ms ease-out, translate 100ms ease-out',
};

function SwitchTrack({
  checked,
  size,
}: {
  readonly checked: boolean;
  readonly size: SwitchTrackSize;
}): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex ${TRACK_SIZE_CLASS_NAMES[size]} shrink-0 items-center rounded-full ${
        checked ? 'bg-accent' : 'bg-fg-quaternary group-hover:bg-fg-tertiary'
      }`}
    >
      <span
        style={KNOB_STYLE}
        className={`absolute left-0.5 top-0.5 block ${KNOB_SIZE_CLASS_NAMES[size]} rounded-full bg-fg-emphasis ${
          checked ? KNOB_ON_CLASS_NAMES[size] : 'translate-x-0'
        }`}
      />
    </span>
  );
}

export const ToggleSwitch = forwardRef<HTMLButtonElement, ToggleSwitchProps>(
  function ToggleSwitch(
    {
      id,
      checked,
      disabled,
      busy,
      unavailable,
      label,
      describedBy,
      'aria-describedby': tooltipDescribedBy,
      onChange,
      dataTestId,
      size = 'md',
    },
    ref,
  ): JSX.Element {
    const rowDescriptionId = useSettingsRowDescriptionId();
    return (
      <button
        ref={ref}
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-busy={busy || undefined}
        aria-disabled={unavailable || undefined}
        aria-label={label}
        aria-describedby={
          [describedBy, tooltipDescribedBy, rowDescriptionId]
            .filter(Boolean)
            .join(' ') || undefined
        }
        disabled={disabled}
        data-testid={dataTestId}
        onClick={unavailable ? undefined : () => onChange(!checked)}
        className={`${unavailable ? 'cursor-not-allowed opacity-60' : 'group'} focus-ring relative inline-flex shrink-0 rounded-full before:absolute before:inset-0 before:content-[''] ${COARSE_HIT_AREA_CLASS_NAMES[size]} disabled:pointer-events-none disabled:opacity-60`}
      >
        <SwitchTrack checked={checked} size={size} />
      </button>
    );
  },
);

ToggleSwitch.displayName = 'ToggleSwitch';

export function CompactToggleIndicator({
  checked,
  size = 'sm',
}: {
  readonly checked: boolean;
  readonly size?: 'sm' | 'lg';
}): JSX.Element {
  return <SwitchTrack checked={checked} size={size} />;
}

export type ToggleSwitchFieldProps = Omit<ToggleSwitchProps, 'label'> & {
  readonly label?: string;
  readonly caption: ReactNode;
};

export function ToggleSwitchField({
  caption,
  label,
  id,
  ...props
}: ToggleSwitchFieldProps): JSX.Element {
  const generatedId = useId();
  const switchId = id ?? generatedId;
  const name = label ?? (typeof caption === 'string' ? caption : '');
  return (
    <span className="inline-flex items-center">
      <ToggleSwitch {...props} id={switchId} label={name} />
      <label htmlFor={switchId} className="pl-2 text-xs fg-secondary">
        {caption}
      </label>
    </span>
  );
}
