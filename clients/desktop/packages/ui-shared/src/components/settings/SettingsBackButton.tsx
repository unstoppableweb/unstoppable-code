import type { JSX } from 'react';
import { BackIcon } from '../../icons/AppIcons';
import { SidebarNavRow } from '../SidebarNavRow';

export interface SettingsBackButtonProps {
  readonly label: string;
  readonly onClick: () => void;
  readonly dataTestId?: string;
}

export function SettingsBackButton({
  label,
  onClick,
  dataTestId,
}: SettingsBackButtonProps): JSX.Element {
  return (
    <div className="-ml-2 flex w-fit">
      <SidebarNavRow
        onClick={onClick}
        data-testid={dataTestId}
        className="text-left"
        tone="secondary"
        icon={<BackIcon size={16} />}
      >
        {label}
      </SidebarNavRow>
    </div>
  );
}
