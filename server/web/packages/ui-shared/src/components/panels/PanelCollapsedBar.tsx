import { ControlButton } from '../../primitives/Button';
import { useId, type JSX, type ReactNode } from 'react';
import type {
  PanelCollapseEdge,
  PanelGroupModel,
  PanelIntentCallbacks,
  PanelTabModel,
} from '../../panels/registry-types';
import { TitlebarIconButton } from '../TitlebarIconButton';
import { Tooltip } from '../../primitives/Tooltip';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import {
  ChevronDownMediumIcon,
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
  ChevronTopMediumIcon,
} from '../../icons/AppIcons';
import type { AppIcon } from '../../icons/AppIcons';
import { PanelAddTabButton } from './PanelAddTabButton';
import { PanelAddPanelButton } from './PanelAddPanelButton';
import {
  DEFAULT_PANEL_CHROME_LABELS,
  PanelChrome,
  type PanelChromeLabels,
} from './PanelChrome';
import type { PanelTabBarAddTab } from './PanelTabBar';

export interface PanelCollapsedBarProps {
  group: PanelGroupModel;
  edge: PanelCollapseEdge;
  isActiveGroup: boolean;
  hasMultipleGroups: boolean;
  callbacks: PanelIntentCallbacks;
  canPopOut?: boolean;
  chrome?: PanelChromeLabels;
  addTab?: PanelTabBarAddTab;
  renderTabIcon?: (tab: PanelTabModel) => ReactNode;
  getTabTitle?: (tab: PanelTabModel) => string;
  isTabTitlePrivate?: (tab: PanelTabModel) => boolean;
  renderTabAccessibleStatus?: (tab: PanelTabModel) => ReactNode;
  renderTabTooltip?: (tab: PanelTabModel) => ReactNode | null;
  tabStripAccessory?: ReactNode;
}

const EXPAND_GLYPHS: Record<PanelCollapseEdge, AppIcon> = {
  left: ChevronRightMediumIcon,
  right: ChevronLeftMediumIcon,
  top: ChevronDownMediumIcon,
  bottom: ChevronTopMediumIcon,
};

function FallbackTabGlyph(): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
    </svg>
  );
}

export function PanelCollapsedBar({
  group,
  edge,
  isActiveGroup,
  hasMultipleGroups,
  callbacks,
  canPopOut,
  chrome,
  addTab,
  renderTabIcon,
  getTabTitle,
  isTabTitlePrivate,
  renderTabAccessibleStatus,
  renderTabTooltip,
  tabStripAccessory,
}: PanelCollapsedBarProps): JSX.Element {
  const statusIdPrefix = useId();
  const orientation =
    edge === 'left' || edge === 'right' ? 'vertical' : 'horizontal';
  const isVertical = orientation === 'vertical';
  const tooltipPlacement: 'top' | 'left' = edge === 'right' ? 'left' : 'top';
  const expandLabel = chrome?.expand ?? DEFAULT_PANEL_CHROME_LABELS.expand;

  const expandToggle = isVertical ? (
    <Tooltip label={expandLabel} placement={tooltipPlacement}>
      <TitlebarIconButton
        surface="panelChrome"
        icon={EXPAND_GLYPHS[edge]}
        tooltipLabel=""
        data-testid={`panel-group-expand-${group.groupId}`}
        aria-label={expandLabel}
        onClick={(): void => {
          callbacks.onCollapseGroup?.(group.groupId, false);
        }}
      />
    </Tooltip>
  ) : null;

  const addButton =
    addTab !== undefined ? (
      <PanelAddTabButton groupId={group.groupId} addTab={addTab} />
    ) : null;

  const addPanelButton = addTab?.addPanel ? (
    <PanelAddPanelButton groupId={group.groupId} addPanel={addTab.addPanel} />
  ) : null;

  const moreMenu = (
    <PanelChrome
      groupId={group.groupId}
      isMaximized={false}
      hasMultipleGroups={hasMultipleGroups}
      callbacks={callbacks}
      labels={chrome}
      canPopOut={canPopOut}
      expand={isVertical ? null : { edge }}
      floating
    />
  );

  const tabIcons = (
    <div className="canopy-panel-collapsed-tabs">
      {group.tabs.map((tab) => {
        const title = getTabTitle?.(tab) ?? tab.title;
        const icon = renderTabIcon?.(tab);
        const customTooltip = renderTabTooltip?.(tab) ?? null;
        const mask =
          isTabTitlePrivate?.(tab) === true ? REPLAY_MASK_CLASS : undefined;

        return (
          <Tooltip
            key={tab.panelId}
            label={customTooltip ?? <span className={mask}>{title}</span>}
            placement={tooltipPlacement}
          >
            <span className={mask ? `contents ${mask}` : 'contents'}>
              <ControlButton
                type="button"
                presentation="panel-collapsed-tab"
                data-testid={`panel-collapsed-tab-${tab.panelId}`}
                data-active-tab={
                  tab.panelId === group.activePanelId ? 'true' : 'false'
                }
                {...(mask
                  ? {
                      'aria-labelledby': `${statusIdPrefix}-${tab.panelId}-title`,
                    }
                  : { 'aria-label': title })}
                aria-describedby={
                  renderTabAccessibleStatus
                    ? `${statusIdPrefix}-${tab.panelId}`
                    : undefined
                }
                onClick={(): void => {
                  callbacks.onExpandGroupToTab?.(group.groupId, tab.panelId);
                }}
              >
                {icon ?? <FallbackTabGlyph />}
                {renderTabAccessibleStatus ? (
                  <span
                    className="sr-only"
                    id={`${statusIdPrefix}-${tab.panelId}`}
                  >
                    {renderTabAccessibleStatus(tab)}
                  </span>
                ) : null}
              </ControlButton>
              {mask ? (
                <span
                  className="sr-only"
                  id={`${statusIdPrefix}-${tab.panelId}-title`}
                >
                  {title}
                </span>
              ) : null}
            </span>
          </Tooltip>
        );
      })}
    </div>
  );

  return (
    <div
      className={`canopy-panel-collapsed-bar canopy-panel-collapsed-bar-${orientation}`}
      data-testid={`panel-collapsed-bar-${group.groupId}`}
      data-edge={edge}
      data-active={isActiveGroup ? 'true' : 'false'}
    >
      {orientation === 'vertical' ? (
        <>
          {addButton}
          {addPanelButton}
          {tabStripAccessory}
          {moreMenu}
          {expandToggle}
          {tabIcons}
        </>
      ) : (
        <>
          {tabIcons}
          {addButton}
          {addPanelButton}
          {tabStripAccessory}
          {moreMenu}
        </>
      )}
    </div>
  );
}
