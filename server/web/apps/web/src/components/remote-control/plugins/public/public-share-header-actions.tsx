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
  showDesktopCta: boolean;
  hasSavedCopy: boolean;
  copyValue?: string;
  copyLabel?: string;
  uninstallAction?: () => Promise<UninstallShareActionResult>;
}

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
