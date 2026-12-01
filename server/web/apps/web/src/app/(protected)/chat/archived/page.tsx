import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';

/** Keep existing bookmarks while the overview now lives in the chat shell. */
export default async function ArchivedPage({
  searchParams,
}: {
  searchParams?: Promise<{ workspace?: string | string[] }>;
}) {
  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders });
  if (!session) redirect('/login');
  if (session.user.isAnonymous === true) notFound();
  if (!(await isCloudAgentsEnabledForBrowserUser(session.user))) notFound();
  const params = await searchParams;
  const query = new URLSearchParams({ view: 'archived' });
  if (typeof params?.workspace === 'string')
    query.set('workspace', params.workspace);
  redirect(`/chat?${query.toString()}`);
}
