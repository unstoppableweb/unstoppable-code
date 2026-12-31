import type { JSX } from 'react';
import type { PanelTabBarAddTab } from './PanelTabBar';
import { ListAddIcon } from '../../icons/AppIcons';
import { TitlebarIconButton } from '../TitlebarIconButton';

export interface PanelAddPanelButtonProps {
  groupId: string;
  addPanel: NonNullable<PanelTabBarAddTab['addPanel']>;
}

export function PanelAddPanelButton({
  groupId,
  addPanel,
}: PanelAddPanelButtonProps): JSX.Element {
  return (
    <div className="canopy-panel-add-tab-root">
      <TitlebarIconButton
        surface="panelTabStrip"
        data-testid={`panel-add-panel-${groupId}`}
        icon={ListAddIcon}
        aria-label={addPanel.label}
        title={addPanel.label}
        aria-haspopup="menu"
        aria-expanded={addPanel.menu !== undefined}
        onClick={(): void => {
          addPanel.onAddPanel(groupId);
        }}
      />
      {addPanel.menu}
    </div>
  );
}
