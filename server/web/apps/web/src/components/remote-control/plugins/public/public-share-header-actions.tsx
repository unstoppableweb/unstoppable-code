'use client';

import type { JSX } from 'react';
import type {
  DesktopShareDeepLinkAudience,
  DesktopShareDeepLinkEntity,
} from '@canopy/protocol';
import {
  Button,
  CopyButton,
  DetailMoreMenu,
  Tooltip,
} from '@canopy/ui-shared/components';
import { DownloadIcon } from '@canopy/ui-shared/icons/AppIcons';
import { InstalledShareMenu } from '@/components/share/installed-share-menu';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { DESKTOP_APP_FALLBACK_WEB_PATH } from '@/lib/smart-links/registry';
import type { UninstallShareActionResult } from '@/lib/marketplace/share-action-results';

export interface PublicShareHeaderActionsProps {
  entity: DesktopShareDeepLinkEntity;
  externalId: string;
  name: string;
  scheme: string;
  appName: string;
  apiNamespace: string;
  audience: DesktopShareDeepLinkAudience;
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
  /** The signed-in account already saved this pinned version. */
  hasSavedCopy: boolean;
  /** The text Copy places on the clipboard, e.g. the SKILL.md source. */
  copyValue?: string;
  copyLabel?: string;
  /** Removes the saved copy; set with `hasSavedCopy`. */
  uninstallAction?: () => Promise<UninstallShareActionResult>;
}

/**
 * A public share page's actions in the shared detail header's order (CAN-4261):
 * `[⋯] [Copy] [Install]`, one row, as the desktop detail. The ⋯ holds Get the
 * desktop app, or the installed copy's Manage and Uninstall once saved.
 */
export function PublicShareHeaderActions({
  entity,
  externalId,
  name,
  scheme,
  appName,
  apiNamespace,
  audience,
  showDesktopCta,
  hasSavedCopy,
  copyValue,
  copyLabel,
  uninstallAction,
}: PublicShareHeaderActionsProps): JSX.Element {
  const label = hasSavedCopy ? 'Try now' : 'Install';
  return (
    <>
      {showDesktopCta && hasSavedCopy && uninstallAction ? (
        <InstalledShareMenu
          entity={entity}
          externalId={externalId}
          scheme={scheme}
          uninstallAction={uninstallAction}
        />
      ) : showDesktopCta ? (
        <DetailMoreMenu
          name={name}
          triggerTestId="public-share-more"
          menuTestId="public-share-more-menu"
          items={[
            {
              id: 'download',
              label: 'Get the desktop app',
              icon: <DownloadIcon />,
              testId: 'open-in-app-download-link',
              onSelect: (): void => {
                window.location.assign(DESKTOP_APP_FALLBACK_WEB_PATH);
              },
            },
          ]}
        />
      ) : null}
      {copyValue !== undefined ? (
        // Copy as a header control, the same height as ⋯ and Install.
        <CopyButton
          value={copyValue}
          label={copyLabel ?? 'Copy'}
          ariaLabel={copyLabel ?? 'Copy'}
          title={copyLabel ?? 'Copy'}
          variant="secondary"
          size="compact"
          dataTestId="public-share-copy"
          copiedDurationMs={2000}
        />
      ) : null}
      {showDesktopCta ? (
        <OpenInAppCta
          entity={entity}
          externalId={externalId}
          scheme={scheme}
          appName={appName}
          apiNamespace={apiNamespace}
          audience={audience}
          label={label}
          intent={hasSavedCopy ? 'try' : undefined}
          renderAction={(onOpen) => (
            // The label ("Install", "Try now") does not say which app opens.
            <Tooltip label={`${label} in ${appName}`}>
              <Button
                variant="primary"
                size="compact"
                data-testid="open-in-app-cta"
                onClick={onOpen}
              >
                {label}
              </Button>
            </Tooltip>
          )}
        />
      ) : null}
    </>
  );
}
