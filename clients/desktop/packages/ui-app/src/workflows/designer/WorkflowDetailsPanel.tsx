'use client';

import { useEffect, useId, useRef, type JSX, type ReactNode } from 'react';
import {
  Button,
  DetailMoreMenu,
  Divider,
  Heading,
  OverlayScrollArea,
  Surface,
  TabBar,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import { CloseIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { subscribeRevealPendingWorkflowFields } from './WorkflowStepSettings';

export type WorkflowDetailsTab = 'setup' | 'settings';

const TAB_LABELS: Readonly<Record<WorkflowDetailsTab, string>> = {
  setup: 'Setup',
  settings: 'Settings',
};

export interface WorkflowDetailsPanelProps {
  readonly label: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly cardKey?: string;
  readonly icon: ReactNode;
  readonly setup?: ReactNode;
  readonly settings?: ReactNode;
  readonly tab: WorkflowDetailsTab;
  readonly onTabChange: (tab: WorkflowDetailsTab) => void;
  readonly menuItems?: readonly DetailMoreMenuItem[];
  readonly onClose?: () => void;
}

export function WorkflowDetailsPanel({
  label,
  eyebrow,
  title,
  icon,
  cardKey,
  setup,
  settings,
  tab,
  onTabChange,
  menuItems,
  onClose,
}: WorkflowDetailsPanelProps): JSX.Element {
  const panelId = useId();
  const card = cardKey ?? label;
  const sectionRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  }, [card]);
  useEffect(() => {
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.isConnected)
      return;
    sectionRef.current?.focus();
  }, [card]);
  const onTabChangeRef = useRef(onTabChange);
  onTabChangeRef.current = onTabChange;
  const hasSettings = settings !== undefined;
  const setupRef = useRef<HTMLDivElement>(null);
  useEffect((): (() => void) | undefined => {
    if (!hasSettings) return undefined;
    return subscribeRevealPendingWorkflowFields(() => {
      const inSetup =
        (setupRef.current?.querySelector(
          '[data-commit-on-blur="dirty"], [data-workflow-field-unsaved]',
        ) ?? null) !== null;
      onTabChangeRef.current(inSetup ? 'setup' : 'settings');
    });
  }, [hasSettings]);
  const tabs: WorkflowDetailsTab[] = [];
  if (setup !== undefined) tabs.push('setup');
  if (settings !== undefined) tabs.push('settings');
  const shown: WorkflowDetailsTab = tabs.includes(tab)
    ? tab
    : (tabs[0] ?? 'setup');
  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={`${label} details`}
      className="flex h-full min-h-0 flex-col gap-2"
      data-testid="workflow-details-panel"
    >
      <div className="flex shrink-0 items-start gap-3 px-4 pt-3">
        <Surface as="span" variant="workflow-icon">
          {icon}
        </Surface>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-xs fg-tertiary">{eyebrow}</span>
          <Heading level={2} variant="title" truncate>
            <span
              className={REPLAY_BLOCK_CLASS}
              data-testid="workflow-details-panel-title"
            >
              {title}
            </span>
          </Heading>
        </div>
        {menuItems !== undefined && menuItems.length > 0 ? (
          <DetailMoreMenu
            name={label}
            items={menuItems}
            variant="ghost"
            placement="bottom-right"
            triggerTestId="workflow-details-panel-more"
            menuTestId="workflow-details-panel-menu"
          />
        ) : null}
        {onClose ? (
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label="Close details"
            data-testid="workflow-details-panel-close"
            onClick={onClose}
          >
            <CloseIcon size="sm" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {tabs.length > 1 ? (
        <div className="shrink-0 px-4">
          <TabBar
            density="compact"
            label={`${label} details`}
            value={shown}
            onChange={(next) => onTabChange(next)}
            panelId={panelId}
            items={tabs.map((id) => ({
              id,
              label: TAB_LABELS[id],
              tabId: `${panelId}-tab-${id}`,
              dataTestId: `workflow-details-panel-tab-${id}`,
            }))}
          />
        </div>
      ) : (
        <Divider />
      )}
      <OverlayScrollArea
        className="min-h-0 flex-1"
        viewportRef={viewportRef}
        viewportProps={{
          id: panelId,
          ...(tabs.length > 1
            ? {
                role: 'tabpanel',
                'aria-labelledby': `${panelId}-tab-${shown}`,
              }
            : {}),
        }}
        contentClassName="px-4 py-4"
      >
        {setup !== undefined ? (
          <div
            ref={setupRef}
            hidden={shown !== 'setup'}
            className="flex flex-col gap-5"
          >
            {setup}
          </div>
        ) : null}
        {settings !== undefined ? (
          <div hidden={shown !== 'settings'} className="flex flex-col gap-5">
            {settings}
          </div>
        ) : null}
      </OverlayScrollArea>
    </section>
  );
}
