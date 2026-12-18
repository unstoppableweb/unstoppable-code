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

/**
 * Three-dots menu next to the State-B "Try now" primary (CAN-2361 v2), on the
 * shared `InstalledShareMenu` (CAN-3710): Manage deep-links into the app (the
 * landing's installed-state kebab is the management entry — the closed intent
 * enum has no `manage` value, an accepted approximation) and Uninstall removes
 * the user's saved account copy behind a confirm, then refreshes the page back
 * to State A.
 */

interface InstalledShareMenuProps {
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  scheme: string;
  /**
   * Server action deleting the saved copy: whether one was removed, or a
   * pending two-factor proof with nothing removed (CAN-10454).
   */
  uninstallAction: () => Promise<UninstallShareActionResult>;
  /** Navigation seam for tests (jsdom cannot stub window.location). */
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
        // Deliberately NO intent param: Manage must stay decoupled from the
        // try flow — the desktop landing surfaces Manage/Uninstall by
        // installed state regardless of intent, and a try-intent Manage link
        // would silently start staging the example task.
        navigate(buildDesktopShareDeepLink({ scheme, entity, externalId }));
      }}
      onUninstall={async (): Promise<boolean> => {
        // The bound server action swallows its own failures into `false`
        // (nothing matched, signed out, revoked share); the shared menu keeps
        // its confirm open with an error rather than refreshing past it.
        const removed = await uninstallAction();
        if (removed === true) router.refresh();
        // A pending two-factor proof: verify first, then uninstall.
        else if (removed !== false) reloadForTwoFactor();
        return removed === true;
      }}
    />
  );
}
