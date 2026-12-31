import { redirect } from 'next/navigation';
import { MARKETPLACE_PATH } from '@/lib/marketplace/marketplace-params';
import { resolvePortalPluginsPrincipal } from './plugins-access';

interface PortalPluginsIndexPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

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
