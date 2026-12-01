import { redirect } from 'next/navigation';
import { MARKETPLACE_PATH } from '@/lib/marketplace/marketplace-params';
import { resolvePortalPluginsPrincipal } from './plugins-access';

interface PortalPluginsIndexPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * `/portal/plugins` has one canonical landing path. The principal is resolved
 * first so an account whose section flags are off still gets the section's
 * 404 rather than a redirect that discloses the route. The query carries on:
 * an MCP sign-in returns here with its outcome (`mcp_error`, …) when it
 * started nowhere else, and the Marketplace is the page that reports it.
 */
export default async function PortalPluginsIndexPage({
  searchParams,
}: PortalPluginsIndexPageProps = {}): Promise<never> {
  await resolvePortalPluginsPrincipal();
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries((await searchParams) ?? {}))
    for (const item of Array.isArray(value) ? value : [value])
      if (item !== undefined) query.append(name, item);
  const search = query.toString();
  redirect(search ? `${MARKETPLACE_PATH}?${search}` : MARKETPLACE_PATH);
}
