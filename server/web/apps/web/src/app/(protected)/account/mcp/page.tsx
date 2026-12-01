import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { JSX } from 'react';
import { McpPage } from '@canopy/ui-app/settings/customize/McpPage';
import { auth } from '@/lib/auth';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';

/**
 * MCP servers tab: the installed servers, read-only, with the way into
 * Customize. The rail lists it only while Customize is available; this page
 * re-checks the same server answer for direct navigation. The session/PENDING
 * gate, the page header and the Customize port live in the account layout.
 */
export default async function AccountMcpPage(): Promise<JSX.Element> {
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  if (!session) {
    redirect('/login');
  }

  if (!isRemoteControlAvailable()) {
    notFound();
  }

  // `account.mcp` page data is empty; the page takes no props.
  return <McpPage />;
}
