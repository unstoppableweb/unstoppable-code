import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { JSX } from 'react';
import {
  WEB_MEMORY_PAGE_TITLE,
  WebMemoryPage,
} from '@/components/memory-sync/WebMemoryPage';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import { isMemorySyncEnabledForBrowserUser } from '@/lib/feature-flags/memory-sync';

export const metadata: Metadata = { title: WEB_MEMORY_PAGE_TITLE };

const MEMORY_PATH = '/portal/memory';

/**
 * Memory (CAN-5193): the signed-in person's memory synced from their
 * devices. It needs no paired desktop, so it applies only the protected-route
 * gate and the memory sync rollout its routes also check. The page is keyed
 * by account, so another account never reuses its state.
 */
export default async function PortalMemoryPage(): Promise<JSX.Element> {
  const requestHeaders = await headers();
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath: requestHeaders.get('x-canopy-pathname') ?? MEMORY_PATH,
  });
  if (!(await isMemorySyncEnabledForBrowserUser(user))) notFound();
  return <WebMemoryPage key={String(user.id)} />;
}
