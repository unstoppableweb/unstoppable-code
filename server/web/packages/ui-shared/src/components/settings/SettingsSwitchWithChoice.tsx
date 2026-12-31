import type { JSX, ReactNode } from 'react';

export interface SettingsSwitchWithChoiceProps {
  readonly choice?: ReactNode;
  readonly children: ReactNode;
}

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
