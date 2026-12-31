import 'server-only';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import type { CurrentSessionUser } from '@/lib/account/auth-gate-service';
import { isWebWorkflowsEnabledForBrowserUser } from '@/lib/feature-flags/web-workflows';

const WORKFLOWS_PATH = '/portal/workflows';

export async function resolveWebWorkflowsUser(): Promise<CurrentSessionUser> {
  const requestHeaders = await headers();
  const user = await requireProtectedRouteUser({
    requestHeaders,
    currentPath: requestHeaders.get('x-canopy-pathname') ?? WORKFLOWS_PATH,
  });
  if (user.isAnonymous || !(await isWebWorkflowsEnabledForBrowserUser(user)))
    notFound();
  return user;
}
