'use client';

import { useCallback, useMemo, type JSX } from 'react';
import { useRouter } from 'next/navigation';
import {
  ShareResourceDialog,
  type ShareResourceDialogProps,
} from '@canopy/ui-app/sharing';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import {
  useBrowserUpgradePort,
  type ComputerProjectSource,
} from './browser-upgrade-port';

/** The share dialog with the signed-in account's inline team flow wired in. */
export function ConnectedWebShareResourceDialog({
  accountKey,
  personalOrganizationId,
  computerProjects,
  ...props
}: ShareResourceDialogProps & {
  readonly accountKey: string;
  readonly personalOrganizationId: string;
  readonly computerProjects?: ComputerProjectSource | null;
}): JSX.Element {
  const port = useBrowserUpgradePort(
    accountKey,
    computerProjects,
    personalOrganizationId,
  );
  const router = useRouter();
  const { selectOrganizationWhenListed } = useWorkspaceContextOrganizations();
  const sharePort = useMemo(
    () => ({
      ...port,
      // The port binds a restored run later (CAN-6590); read it when used.
      get canBringProjects(): boolean {
        return port.canBringProjects;
      },
      promote: async (
        ...args: Parameters<typeof port.promote>
      ): ReturnType<typeof port.promote> => {
        const result = await port.promote(...args);
        if (port.isCurrent?.() === false) return result;
        selectOrganizationWhenListed(result.promotion.organizationId);
        router.refresh();
        return result;
      },
    }),
    [port, selectOrganizationWhenListed, router],
  );
  const hostLoadAccount = props.loadAccount;
  const loadAccount = useCallback(async () => {
    const account = await hostLoadAccount();
    if (!account) return null;
    return { ...account, id: accountKey, personalOrganizationId };
  }, [hostLoadAccount, accountKey, personalOrganizationId]);
  return (
    <ShareResourceDialog
      {...props}
      loadAccount={loadAccount}
      personalOrganizationUpgradePort={sharePort}
    />
  );
}
