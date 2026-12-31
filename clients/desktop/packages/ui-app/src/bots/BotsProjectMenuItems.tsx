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
  readonly onSelect: (item: ActionMenuItem<string>) => void;
}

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
