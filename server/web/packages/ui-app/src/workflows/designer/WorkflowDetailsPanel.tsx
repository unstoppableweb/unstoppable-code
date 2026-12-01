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

/** The details panel's tabs (CAN-7836): what a step is for, and its plumbing. */
export type WorkflowDetailsTab = 'setup' | 'settings';

const TAB_LABELS: Readonly<Record<WorkflowDetailsTab, string>> = {
  setup: 'Setup',
  settings: 'Settings',
};

export interface WorkflowDetailsPanelProps {
  /**
   * The panel's accessible name, by number or kind ("Step 3", "Trigger"),
   * never by authored text, which session replay would record.
   */
  readonly label: string;
  /** The card's number and task, as "3. Ask an agent". */
  readonly eyebrow: string;
  /** The step's name or summary: authored, so never recorded. */
  readonly title: string;
  /**
   * Which card the panel shows, such as its selection key. When it changes
   * the panel scrolls back to the top. Defaults to `label`, which two jobs
   * share.
   */
  readonly cardKey?: string;
  /** The task's icon, as its card shows it. */
  readonly icon: ReactNode;
  /** What each tab holds. A panel with one tab shows no tab bar. */
  readonly setup?: ReactNode;
  readonly settings?: ReactNode;
  /** The open tab; the host keeps it so an edit that remounts keeps it. */
  readonly tab: WorkflowDetailsTab;
  readonly onTabChange: (tab: WorkflowDetailsTab) => void;
  /** The card's own menu actions, so the panel offers the same ones. */
  readonly menuItems?: readonly DetailMoreMenuItem[];
  /** Absent where the panel can't close, as for an automation's action. */
  readonly onClose?: () => void;
}

/**
 * The Designer's details panel (CAN-7836 phase 01): a header with the
 * card's icon, number and task, title, More menu and close button; Setup
 * and Settings tabs; and a body that scrolls. It holds whatever each tab's
 * host renders and edits nothing itself.
 */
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
  // Each card opens at the top of its fields, not where the last one was.
  useEffect(() => {
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  }, [card]);
  // When the panel turns to another card (Job settings from its menu, a
  // removed step's neighbour), the control that had focus is gone: focus
  // moves to the panel instead of being lost, so Escape still closes it.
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
      // The tab holding the field a save waits for: Setup when it holds
      // one (a model ID or response field), otherwise Settings.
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
  // A tab the card doesn't have falls back to the one it does.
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
            {/* Authored: never recorded. */}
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
        // Inset to the header and body, so the tabs line up with the fields.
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
          // Named by the open tab, so a screen reader says Setup or Settings.
          ...(tabs.length > 1
            ? {
                role: 'tabpanel',
                'aria-labelledby': `${panelId}-tab-${shown}`,
              }
            : {}),
        }}
        contentClassName="px-4 py-4"
      >
        {/* Both tabs stay mounted, so a field's unsaved draft (a key not yet
            added) survives a switch; only the open one shows. */}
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
