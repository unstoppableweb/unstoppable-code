import type { ReactNode } from 'react';
import { WebWorkflowsProvider } from '@/components/workflows/web-workflows-provider';
import { isCloudAgentsEnabledForBrowserUser } from '@/lib/feature-flags/cloud';
import { resolveWebWorkflowsUser } from './workflows-access';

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
      cloudAgentsEnabled={await isCloudAgentsEnabledForBrowserUser()}
    >
      {children}
    </WebWorkflowsProvider>
  );
}
