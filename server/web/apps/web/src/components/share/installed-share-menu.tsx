'use client';

import type { JSX } from 'react';
import { useRouter } from 'next/navigation';
import {
  buildDesktopShareDeepLink,
  type DesktopShareDeepLinkEntity,
} from '@canopy/protocol';
import { shareInstallEntityNoun } from '@canopy/ui-app/sharing/share-install-copy';
import { InstalledShareMenu as SharedInstalledShareMenu } from '@canopy/ui-shared/components/InstalledShareMenu';
import type { UninstallShareActionResult } from '@/lib/marketplace/share-action-results';
import { useTwoFactorReload } from '@/hooks/use-two-factor-reload';

interface InstalledShareMenuProps {
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  scheme: string;
  uninstallAction: () => Promise<UninstallShareActionResult>;
  navigate?: (url: string) => void;
}

function assignHref(url: string): void {
  window.location.href = url;
}

export function InstalledShareMenu({
  entity,
  externalId,
  scheme,
  uninstallAction,
  navigate = assignHref,
}: InstalledShareMenuProps): JSX.Element {
  const router = useRouter();
  const reloadForTwoFactor = useTwoFactorReload();
  return (
    <SharedInstalledShareMenu
      manageLabel="Manage in the app"
      uninstallTitle={`Uninstall this ${
        entity === 'shared-container' ? 'item' : shareInstallEntityNoun(entity)
      }?`}
      placement="below"
      testIds={{
        kebab: 'share-installed-kebab',
        menu: 'share-installed-menu',
        manage: 'share-installed-manage',
        uninstall: 'share-installed-uninstall',
        uninstallConfirm: 'share-installed-uninstall-confirm',
        uninstallDialog: 'share-installed-uninstall-dialog',
      }}
      onManage={(): void => {
        navigate(buildDesktopShareDeepLink({ scheme, entity, externalId }));
      }}
      onUninstall={async (): Promise<boolean> => {
        const removed = await uninstallAction();
        if (removed === true) {
          if (entity === 'workspace')
            window.dispatchEvent(new Event('cloud:retained-changed'));
          router.refresh();
        } else if (removed !== false) reloadForTwoFactor();
        return removed === true;
      }}
    />
  );
}
