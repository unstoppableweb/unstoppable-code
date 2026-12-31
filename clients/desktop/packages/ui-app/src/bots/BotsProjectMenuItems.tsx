'use client';

import type { JSX } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import type { BotsSidebarActions } from '@canopy/app-state/bots';
import {
  ActionMenuItems,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { botsProjectUnpinMenuItems } from './bot-sidebar-menus';

export interface BotsProjectUnpinMenuItemsProps {
  readonly snapshot: BotsSnapshot;
  readonly projectId: string;
  readonly actions: BotsSidebarActions;
  /**
   * The host's menu pick: it closes its menu, then runs the row's
   * `onSelect` unless the row is disabled.
   */
  readonly onSelect: (item: ActionMenuItem<string>) => void;
}

/**
 * The "Unpin <name> Bot" rows of a project's own menu (CAN-8938), one per
 * Bot pinned to the project, rendered inside the host's project menu.
 * Renders nothing when no Bot is pinned to it.
 */
export function BotsProjectUnpinMenuItems({
  snapshot,
  projectId,
  actions,
  onSelect,
}: BotsProjectUnpinMenuItemsProps): JSX.Element | null {
  const items = botsProjectUnpinMenuItems({ snapshot, projectId, actions });
  if (items.length === 0) return null;
  return <ActionMenuItems items={items} onSelect={onSelect} />;
}
