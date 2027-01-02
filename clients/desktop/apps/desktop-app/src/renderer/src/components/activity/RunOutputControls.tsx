import { type JSX } from 'react';
import { HeaderActionButton } from '@canopy/ui-shared/components';
import { SettingsIcon } from '@canopy/ui-shared/icons/AppIcons';

export function SettingsGearButton({
  onClick,
  label,
}: {
  onClick: () => void;
  label: string;
}): JSX.Element {
  return (
    <HeaderActionButton iconOnly onClick={onClick} aria-label={label}>
      <SettingsIcon size={16} />
    </HeaderActionButton>
  );
}
