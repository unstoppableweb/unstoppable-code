import 'server-only';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { requireProtectedRouteUser } from '@/lib/account/protected-route-gate';
import type { CurrentSessionUser } from '@/lib/account/auth-gate-service';
import { isWebWorkflowsEnabledForBrowserUser } from '@/lib/feature-flags/web-workflows';

const WORKFLOWS_PATH = '/portal/workflows';

/**
 * The signed-in account the web Workflows page (CAN-6341) serves, or the
 * route's 404 while the page is off for it. The layout and every page under
 * it resolve it (a layout is not re-run on client navigation), so a page
 * added later without its own gate still answers 404.
 */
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
