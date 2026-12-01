import { type JSX, useCallback, useMemo } from 'react';
import {
  SharePanel,
  useShareAccessOptions,
  type ShareAccessKind,
  type ShareAccessUnavailable,
  type SharePanelGateCopy,
  type SharePanelProps,
} from '@canopy/ui-app/sharing';
import type { ShareAccessGate } from '@canopy/ui-app/sharing';
import { copyTextToClipboard } from '@/lib/clipboard';
import { postShareToast } from '@/lib/share-toast';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import {
  desktopShareCopy,
  listDesktopShareOrganizations,
  listDesktopShareTeams,
  loadDesktopShareAccount,
  subscribeDesktopAccountChanged,
} from './DesktopShareResourceDialog';

function openExternal(url: string): void {
  void window.api.browser.openExternal({ url });
}

export type DesktopSharePanelProps = Omit<
  SharePanelProps,
  | 'options'
  | 'gateCopy'
  | 'copyText'
  | 'notify'
  | 'openLink'
  | 'resolveErrorMessage'
> & {
  /** Audiences the resource offers in General access. */
  readonly offered: readonly ShareAccessKind[];
  /** The resource's own reasons an audience can't be picked. */
  readonly unavailable?: ShareAccessUnavailable;
  /** The resource's account capability, e.g. `plans-crud-v1`. */
  readonly requiredCapability?: string;
  readonly resolveErrorMessage?: (error: unknown) => string;
};

/**
 * The desktop binding of share panel v2 (CAN-8226), as
 * `DesktopShareResourceDialog` is for the dialog: the cloud account and its
 * change event, the team and organization loaders, the sidebar's
 * organization context, the clipboard, toasts, the connect gate and opening
 * links in the system browser. Resource modals pass only their access,
 * link and operations.
 */
export function DesktopSharePanel({
  offered,
  unavailable,
  requiredCapability,
  resolveErrorMessage = resolveSharedResourceErrorMessage,
  access,
  readOnly = false,
  locked,
  ...props
}: DesktopSharePanelProps): JSX.Element {
  const context = useSidebarScopingContext();
  const requestConnect = useCloudConnectGateStore((s) => s.requestConnect);
  const noun = props.resourceNoun;
  const connect = useCallback((): void => {
    requestConnect(
      {
        title: 'Sign in to share',
        subtitle: `Sign in to share ${noun}s and unlock more.`,
        toastMessage: `You're all set. You can now share this ${noun}.`,
        guestBenefits: true,
      },
      () => {},
    );
  }, [noun, requestConnect]);
  const options = useShareAccessOptions({
    enabled: !readOnly && locked === undefined,
    offered,
    current: access,
    ...(unavailable === undefined ? {} : { unavailable }),
    ...(context === undefined ? {} : { context }),
    ...(requiredCapability === undefined ? {} : { requiredCapability }),
    loadAccount: loadDesktopShareAccount,
    subscribeAccountChanged: subscribeDesktopAccountChanged,
    listTeams: listDesktopShareTeams,
    listOrganizations: listDesktopShareOrganizations,
  });
  const gateCopy = useMemo((): Partial<
    Record<ShareAccessGate, SharePanelGateCopy>
  > => {
    const copy = desktopShareCopy(noun);
    return {
      guest: {
        message: copy.guestState ?? '',
        action: { label: 'Sign in', onClick: connect },
      },
      disconnected: { message: copy.emptyState ?? '' },
      unsupported: { message: copy.missingCapability ?? '' },
    };
  }, [connect, noun]);
  return (
    <SharePanel
      {...props}
      access={access}
      readOnly={readOnly}
      {...(locked === undefined ? {} : { locked })}
      options={options}
      gateCopy={gateCopy}
      copyText={copyTextToClipboard}
      notify={postShareToast}
      openLink={openExternal}
      resolveErrorMessage={resolveErrorMessage}
    />
  );
}
