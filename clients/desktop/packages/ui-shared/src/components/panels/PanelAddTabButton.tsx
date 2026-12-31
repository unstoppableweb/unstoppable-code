import type { JSX } from 'react';
import type { PanelTabBarAddTab } from './PanelTabBar';
import { PlusMediumIcon, SquarePlusIcon } from '../../icons/AppIcons';
import { TitlebarIconButton } from '../TitlebarIconButton';

export interface PanelAddTabButtonProps {
  groupId: string;
  addTab: PanelTabBarAddTab;
}

export function PanelAddTabButton({
  groupId,
  addTab,
}: PanelAddTabButtonProps): JSX.Element {
  const direct = addTab.addChat;
  return (
    <div className="canopy-panel-add-tab-root">
      {!addTab.hidePrimary ? (
        <TitlebarIconButton
          surface="panelTabStrip"
          data-testid={`panel-add-tab-${groupId}`}
          icon={PlusMediumIcon}
          aria-label={direct?.label ?? addTab.label}
          title={direct?.label ?? addTab.label}
          onContextMenu={
            direct?.openMenu
              ? (event): void => {
                  event.preventDefault();
                  event.stopPropagation();
                  direct.openMenu?.(groupId);
                }
              : undefined
          }
          {...(addTab.addPanel === undefined && direct === undefined
            ? {
                'aria-haspopup': 'menu' as const,
                'aria-expanded': addTab.menu !== undefined,
              }
            : {})}
          onClick={(): void => {
            (direct?.onAddChat ?? addTab.onAddTab)(groupId);
          }}
        />
      ) : null}
      {addTab.quickAdd ? (
        <TitlebarIconButton
          surface="panelTabStrip"
          data-testid={`panel-quick-add-${groupId}`}
          icon={SquarePlusIcon}
          aria-label={addTab.quickAdd.label}
          title={addTab.quickAdd.label}
          onClick={(): void => addTab.quickAdd?.onQuickAdd(groupId)}
        />
      ) : null}
      {addTab.menu}
    </div>
  );
}
