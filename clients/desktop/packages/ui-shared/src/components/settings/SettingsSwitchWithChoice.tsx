import type { JSX, ReactNode } from 'react';

export interface SettingsSwitchWithChoiceProps {
  /**
   * The rarer choice that goes with the switch: a quiet `SettingsSelect`
   * (`appearance="quiet"`) or a quiet `SettingsMultiSelect`. Pass it only
   * while the switch is on, so it never shows for a setting that is off.
   */
  readonly choice?: ReactNode;
  /** The row's switch. */
  readonly children: ReactNode;
}

/**
 * A Settings row's control when a switch answers the common question and a
 * quiet dropdown beside it holds the rare one (how often a digest goes out,
 * which sound plays, where a kind of notification shows). The dropdown sits
 * before the switch, 12px from it (docs/design/forms.md, Settings control
 * dimensions). Pass it as the row's `control`.
 */
export function SettingsSwitchWithChoice({
  choice,
  children,
}: SettingsSwitchWithChoiceProps): JSX.Element {
  return (
    <span className="flex items-center gap-3">
      {choice}
      {children}
    </span>
  );
}
