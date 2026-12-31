'use client';

import type { JSX } from 'react';
import dynamic from 'next/dynamic';
import {
  ShareResourceDialog,
  type ShareResourceDialogProps,
} from '@canopy/ui-app/sharing';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import type { ComputerProjectSource } from './browser-upgrade-port';

const ConnectedWebShareResourceDialog = dynamic(
  () =>
    import('./connected-web-share-resource-dialog').then(
      (module) => module.ConnectedWebShareResourceDialog,
    ),
  { ssr: false },
);

export function WebShareResourceDialog({
  computerProjects,
  ...props
}: ShareResourceDialogProps & {
  readonly computerProjects?: ComputerProjectSource | null;
}): JSX.Element {
  const context = useWorkspaceContextOrganizations();
  if (context.accountId == null || !context.personalOrganizationId)
    return <ShareResourceDialog {...props} />;
  return (
    <ConnectedWebShareResourceDialog
      {...props}
      computerProjects={computerProjects}
      accountKey={String(context.accountId)}
      personalOrganizationId={context.personalOrganizationId}
    />
  );
}
