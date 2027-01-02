import { createFreshCoalescer } from '@canopy/core-runtime/node/coalesce-fresh';
import { readAllSidebarItems } from './sidebar-items';
import type {
  SidebarItem,
  SidebarItemsFile,
} from '@canopy/desktop-shared/types';
import { getDataDir } from './paths';
import { currentW5CommitScope } from './w5-commit-scope';
import { isInsideW5ReadView } from './w5-read-view';

export type SharedSidebarItems = Readonly<Omit<SidebarItemsFile, 'items'>> & {
  readonly items: readonly Readonly<SidebarItem>[];
};

const coalesceRead = createFreshCoalescer<SharedSidebarItems>();

export function sidebarReadIsShareable(): boolean {
  return !isInsideW5ReadView() && currentW5CommitScope() === undefined;
}

export function readSharedSidebarItems(): Promise<SharedSidebarItems> {
  if (!sidebarReadIsShareable()) return readAllSidebarItems();
  return coalesceRead(getDataDir(), () => readAllSidebarItems());
}
