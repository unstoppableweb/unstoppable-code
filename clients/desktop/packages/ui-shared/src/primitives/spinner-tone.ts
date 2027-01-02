import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';

export type SpinnerTone =
  | 'inherit'
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'accent'
  | 'emphasis'
  | 'warning'
  | 'destructive'
  | 'active'
  | 'unread';

export const SPINNER_TONE_CLASS_NAMES: Record<SpinnerTone, string> = {
  inherit: '',
  primary: 'fg-primary',
  secondary: 'fg-secondary',
  tertiary: 'fg-tertiary',
  accent: 'fg-accent',
  emphasis: 'fg-emphasis',
  warning: 'fg-warning',
  destructive: 'fg-destructive',
  active: OPERATIONAL_STATUS_COLORS.active.foreground,
  unread: OPERATIONAL_STATUS_COLORS.unread.foreground,
};

export const SPINNER_QUIET_CLASS_NAME = 'opacity-60';

export function spinnerClassName(tone: SpinnerTone, quiet: boolean): string {
  const ink = SPINNER_TONE_CLASS_NAMES[tone];
  return quiet ? `${ink} ${SPINNER_QUIET_CLASS_NAME}` : ink;
}

export function cometTone(tone: SpinnerTone): SpinnerTone {
  return tone === 'accent' ? 'primary' : tone;
}
