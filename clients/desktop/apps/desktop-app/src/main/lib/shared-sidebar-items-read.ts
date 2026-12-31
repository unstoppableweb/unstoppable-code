import { createFreshCoalescer } from './coalesce-fresh';
import { readAllSidebarItems } from './sidebar-items';
import type {
  SidebarItem,
  SidebarItemsFile,
} from '@canopy/desktop-shared/types';
import { getDataDir } from './paths';
import { currentW5CommitScope } from './w5-commit-scope';
import { isInsideW5ReadView } from './w5-read-view';

/**
 * A discovery other callers may hold too: read-only, so a caller that would
 * edit it must copy it first.
 */
export type SharedSidebarItems = Readonly<Omit<SidebarItemsFile, 'items'>> & {
  readonly items: readonly Readonly<SidebarItem>[];
};

const coalesceRead = createFreshCoalescer<SharedSidebarItems>();

/**
 * Whether a read here may be shared with other callers. Inside a W5 read
 * view (captured or projection-only reads, deferred writes) or a commit scope
 * (staged reads), a discovery depends on that context, so it is read alone.
 */
export function sidebarReadIsShareable(): boolean {
  return !isInsideW5ReadView() && currentW5CommitScope() === undefined;
}

/**
 * `readAllSidebarItems` for callers that only look a workspace up: concurrent
 * callers outside any W5 view or commit scope share one full discovery per
 * data root, and every caller still gets a read that started after its
 * request (`createFreshCoalescer`). Joiners receive the same object, typed
 * read-only. Callers inside a view or scope read alone.
 *
 * Target resolution for a burst of workflow and chat checks used to run one
 * full discovery per check (2026-12-07).
 */
export function readSharedSidebarItems(): Promise<SharedSidebarItems> {
  if (!sidebarReadIsShareable()) return readAllSidebarItems();
  return coalesceRead(getDataDir(), () => readAllSidebarItems());
}
