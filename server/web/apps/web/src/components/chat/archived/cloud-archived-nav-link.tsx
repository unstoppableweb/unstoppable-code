'use client';
import { ListRowLinkFrame } from '@canopy/ui-shared/primitives/ListRow';
import type { JSX } from 'react';
import Link from 'next/link';
import { useRouter, usePathname, useSearchParams } from 'next/navigation';
import {
  MoreRow,
  SIDEBAR_NAV_ICON_CLASSNAME,
} from '@canopy/ui-shared/components';
import { ArchiveIcon } from '@canopy/ui-shared/icons/AppIcons';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { chatArchivedPath, isChatRoutePathname } from '@/lib/chat-route';

export function cloudArchivedHref(workspaceExternalId?: string): string {
  return chatArchivedPath(workspaceExternalId);
}

// Next's native history integration updates useSearchParams without replacing
// the chat route, keeping its transports, panel tabs, and unsent drafts alive.
// Re-selecting the already-active scope is a no-op: a second identical entry
// would make the browser's Back button appear to do nothing.
export function navigateCloudArchived(workspaceExternalId?: string): void {
  const url = new URL(window.location.href);
  const current = `${url.pathname}${url.search}${url.hash}`;
  url.searchParams.set('view', 'archived');
  if (workspaceExternalId)
    url.searchParams.set('workspace', workspaceExternalId);
  else url.searchParams.delete('workspace');
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (next === current) return;
  window.history.pushState(null, '', next);
}

export function closeCloudArchived(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.get('view') !== 'archived') return;
  url.searchParams.delete('view');
  url.searchParams.delete('workspace');
  window.history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

export function CloudArchivedNavLink({
  workspaceLocalId,
  count,
  hiddenCount = 0,
}: {
  workspaceLocalId: string;
  count: number;
  /** Hidden rows, which wait behind More with the retained ones. */
  hiddenCount?: number;
}): JSX.Element | null {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const externalId = cloudExternalIdOf(workspaceLocalId);
  return (
    // The project's More row: hidden, archived and deleted, one page.
    <MoreRow
      count={count + hiddenCount}
      selected={
        params?.get('view') === 'archived' &&
        params.get('workspace') === externalId
      }
      onOpen={() => {
        // The archived view is an overlay on whichever chat URL is open, so
        // `/chat/<chatId>` opens it in place too, without remounting the shell.
        if (isChatRoutePathname(pathname)) navigateCloudArchived(externalId);
        else router.push(cloudArchivedHref(externalId));
      }}
      testId={`cloud-archived-nav-${externalId}`}
    />
  );
}

export function CloudArchivedGlobalLink(): JSX.Element {
  const pathname = usePathname();
  const params = useSearchParams();
  return (
    <ListRowLinkFrame
      as={Link}
      layout="sidebar-secondary"
      href={cloudArchivedHref()}
      onClick={(event) => {
        if (
          !isChatRoutePathname(pathname) ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        navigateCloudArchived();
      }}
      // Current only on the all-projects archive. A project's own archive
      // page has its More row for that, so the two never both read selected.
      aria-current={
        params?.get('view') === 'archived' && !params.get('workspace')
          ? 'page'
          : undefined
      }
      data-testid="cloud-archived-global-nav"
    >
      <span className={SIDEBAR_NAV_ICON_CLASSNAME} aria-hidden="true">
        <ArchiveIcon size="sm" />
      </span>
      <span className="min-w-0 truncate">Archived and deleted</span>
    </ListRowLinkFrame>
  );
}
