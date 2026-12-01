import type { ReactNode } from 'react';
import { WebWorkflowsProvider } from '@/components/workflows/web-workflows-provider';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { resolveWebWorkflowsUser } from './workflows-access';

/**
 * Every `/portal/workflows` route shares one web core connection and one
 * cloud runs list for the signed-in account (CAN-6341). Keyed by account and
 * auth generation, so another account or session never reuses them.
 */
export default async function PortalWorkflowsLayout({
  children,
}: {
  children: ReactNode;
}) {
  const user = await resolveWebWorkflowsUser();
  return (
    <WebWorkflowsProvider
      key={`${user.accountKey}:${user.authGeneration}`}
      accountKey={user.accountKey}
      authGeneration={user.authGeneration}
      cloudAgentsEnabled={await isCloudAgentsEnabledForBrowserUser(user)}
    >
      {children}
    </WebWorkflowsProvider>
  );
}
