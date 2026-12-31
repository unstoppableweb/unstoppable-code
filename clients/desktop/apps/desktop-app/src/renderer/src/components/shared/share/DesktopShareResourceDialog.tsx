import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  SHARE_PANEL_COPY,
  ShareResourceDialog,
  type CapabilityPackagePipelineAdd,
  type CapabilityPackageRepairBinding,
  type CapabilityPackageSharePort,
  type ShareResourceAccount,
  type ShareResourceCopy,
  type ShareResourceDialogProps,
  type ShareStopSharing,
  type ShareTargetSummary,
  toShareTarget,
} from '@canopy/ui-app/sharing';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@/hooks/useIsGuestCredential';
import { brandText } from '@/lib/brand';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { refreshAndAnnounceCanopyCloudAccount } from '@/lib/canopyCloudAccountChange';
import { openSettingsPathOrWebReported } from '@/lib/navigation/settings-destinations';
import { desktopOrganizationAccess } from '@/lib/sharing/organization-access';
import { copyTextToClipboard } from '@/lib/clipboard';
import { GUEST_WORK_PRESERVED } from '@/lib/guest-cta-copy';
import { loadSharedOrganizations, loadSharedTeams } from '@/lib/share-targets';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';
import { postShareToast } from '@/lib/share-toast';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { desktopPersonalOrganizationUpgradePort } from '@/lib/personal-organization-upgrade-port';
import { unshareMarketplaceResource } from '@/lib/marketplaceUnshare';
import {
  SHARED_AGENTS_CHANGED_EVENT,
  SHARED_PLUGINS_CHANGED_EVENT,
} from '@/hooks/useSharedMarketplaceShares';

const CLOUD_ACCOUNT_NAME = `${brandText.appName} Cloud`;

const DESKTOP_SHARE_GUEST_GATE_TITLE = 'Log in to share';

export function desktopShareCopy(noun: string): Partial<ShareResourceCopy> {
  return {
    emptyState: `No ${CLOUD_ACCOUNT_NAME} account configured.`,
    emptyAction: 'Open account settings',
    guestState: `Create an account to share ${noun}s. ${GUEST_WORK_PRESERVED}`,
    missingCapability: `This ${CLOUD_ACCOUNT_NAME} account does not support shared ${noun}s.`,
  };
}

type DesktopShareAccount = ShareResourceAccount;

function toDesktopShareAccount(
  account: CanopyCloudAccountPublicState,
): DesktopShareAccount {
  const organizationAccess = desktopOrganizationAccess(account);
  return {
    connected: isCanopyCloudConnected(account),
    capabilities: account.capabilities,
    ...(account.personalOrganizationId
      ? { personalOrganizationId: account.personalOrganizationId }
      : {}),
    ...(account.account ? { id: account.account.id } : {}),
    ...(isGuestAccount(account) ? { kind: 'guest' as const } : {}),
    ...(account.organizations !== undefined
      ? { hasOrganization: account.organizations.length > 0 }
      : {}),
    ...(account.teams !== undefined
      ? { hasTeam: account.teams.length > 0 }
      : {}),
    ...(organizationAccess !== undefined ? { organizationAccess } : {}),
  };
}

export async function loadDesktopShareAccount(): Promise<DesktopShareAccount | null> {
  const account = await window.api.loadCanopyCloudAccount();
  return account ? toDesktopShareAccount(account) : null;
}

const ORGANIZATION_SETUP_CLOUD_PAGE_PATH = '/organization';

export function subscribeDesktopAccountChanged(
  listener: () => void,
): () => void {
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, listener);
  return (): void => {
    window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, listener);
  };
}

export async function listDesktopShareTeams(
  query: string,
): Promise<readonly ShareTargetSummary[]> {
  const teams = await loadSharedTeams(query || undefined);
  return teams.map(toShareTarget);
}

export async function listDesktopShareOrganizations(
  query: string,
): Promise<readonly ShareTargetSummary[]> {
  const organizations = await loadSharedOrganizations(query || undefined);
  return organizations.map(toShareTarget);
}

export function subscribeDesktopPackageProgress(
  listener: Parameters<
    NonNullable<CapabilityPackageSharePort['subscribeProgress']>
  >[0],
): () => void {
  const subscribe = window.pipelines.onPackageProgress?.bind(window.pipelines);
  return subscribe ? subscribe(listener) : (): void => {};
}

export interface DesktopShareCapabilityPackage {
  readonly mode?: 'package' | 'reference';
  readonly port: CapabilityPackageSharePort | null;
  readonly bindingLabelFor?: (binding: {
    jobId: string;
    stepId: string;
  }) => string | null;
  readonly repair?: CapabilityPackageRepairBinding;
  readonly placement?: 'inline' | 'host';
  readonly pipelineAdd?: CapabilityPackagePipelineAdd;
  readonly audienceSensitive?: boolean;
}

export type DesktopShareResourceDialogProps = Omit<
  ShareResourceDialogProps,
  | 'loadAccount'
  | 'subscribeAccountChanged'
  | 'listTeams'
  | 'listOrganizations'
  | 'context'
  | 'copyText'
  | 'openLink'
  | 'notify'
  | 'onConnect'
  | 'onSetUpOrganization'
  | 'capabilityPackage'
  | 'ErrorBanner'
> & {
  readonly capabilityPackage?: DesktopShareCapabilityPackage;
  readonly unshareId?: string | null;
  readonly onStoppedSharing?: () => void;
};

function openExternal(url: string): void {
  void window.api.browser.openExternal({ url });
}

export function DesktopShareResourceDialog({
  resourceNoun,
  copy,
  capabilityPackage,
  resolveErrorMessage = resolveSharedResourceErrorMessage,
  unshareId,
  onStoppedSharing,
  stopSharing: hostStopSharing,
  ...props
}: DesktopShareResourceDialogProps): JSX.Element {
  const context = useSidebarScopingContext();
  const [upgradeAccount, setUpgradeAccount] =
    useState<ShareResourceAccount | null>(null);
  const loadAccount =
    useCallback(async (): Promise<ShareResourceAccount | null> => {
      const account = await loadDesktopShareAccount();
      setUpgradeAccount(account);
      return account;
    }, []);
  const marketplaceKind = props.marketplace?.kind;
  const stopSharing = useMemo((): ShareStopSharing | undefined => {
    if (hostStopSharing !== undefined) return hostStopSharing;
    if (marketplaceKind === undefined || !unshareId) return undefined;
    return {
      body: SHARE_PANEL_COPY.stopSharingBody(resourceNoun),
      onStop: async (): Promise<void> => {
        await unshareMarketplaceResource(marketplaceKind, unshareId);
        if (marketplaceKind === 'agent')
          window.dispatchEvent(new Event(SHARED_AGENTS_CHANGED_EVENT));
        if (marketplaceKind === 'plugin')
          window.dispatchEvent(new Event(SHARED_PLUGINS_CHANGED_EVENT));
        onStoppedSharing?.();
      },
    };
  }, [
    hostStopSharing,
    marketplaceKind,
    onStoppedSharing,
    resourceNoun,
    unshareId,
  ]);
  const requestConnect = useCloudConnectGateStore((s) => s.requestConnect);
  const handleConnect = useCallback((): void => {
    requestConnect(
      {
        title: DESKTOP_SHARE_GUEST_GATE_TITLE,
        subtitle: `Log in to ${CLOUD_ACCOUNT_NAME} to share ${resourceNoun}s and unlock more.`,
        toastMessage: `You're all set. You can now share this ${resourceNoun}.`,
        guestBenefits: true,
      },
      () => {},
    );
  }, [requestConnect, resourceNoun]);

  const stopSetupRefresh = useRef<(() => void) | null>(null);
  useEffect(() => (): void => stopSetupRefresh.current?.(), []);
  const refreshOnEveryReturn = useCallback((): void => {
    if (stopSetupRefresh.current !== null) return;
    const refreshOnReturn = (): void => {
      void refreshAndAnnounceCanopyCloudAccount();
    };
    window.addEventListener('focus', refreshOnReturn);
    stopSetupRefresh.current = (): void => {
      window.removeEventListener('focus', refreshOnReturn);
      stopSetupRefresh.current = null;
    };
  }, []);
  const { onClose } = props;
  const handleSetUpOrganization = useCallback(async (): Promise<boolean> => {
    const opened = await openSettingsPathOrWebReported(
      ORGANIZATION_SETUP_CLOUD_PAGE_PATH,
    );
    if (opened === 'settings') onClose();
    if (opened === 'web') refreshOnEveryReturn();
    return opened !== 'failed';
  }, [onClose, refreshOnEveryReturn]);

  const hostPort = capabilityPackage?.port ?? null;
  const port = useMemo((): CapabilityPackageSharePort | null => {
    if (hostPort === null) return null;
    if (hostPort.subscribeProgress) return hostPort;
    return { ...hostPort, subscribeProgress: subscribeDesktopPackageProgress };
  }, [hostPort]);

  const mergedCopy = useMemo(
    (): Partial<ShareResourceCopy> => ({
      ...desktopShareCopy(resourceNoun),
      ...copy,
    }),
    [copy, resourceNoun],
  );

  return (
    <ShareResourceDialog
      {...props}
      resourceNoun={resourceNoun}
      copy={mergedCopy}
      ErrorBanner={DesktopErrorBanner}
      {...(context === undefined ? {} : { context })}
      {...(stopSharing === undefined ? {} : { stopSharing })}
      {...(capabilityPackage
        ? {
            capabilityPackage: {
              port,
              ...(capabilityPackage.mode
                ? { mode: capabilityPackage.mode }
                : {}),
              ...(capabilityPackage.bindingLabelFor
                ? { bindingLabelFor: capabilityPackage.bindingLabelFor }
                : {}),
              ...(capabilityPackage.repair
                ? { repair: capabilityPackage.repair }
                : {}),
              ...(capabilityPackage.placement
                ? { placement: capabilityPackage.placement }
                : {}),
              ...(capabilityPackage.pipelineAdd
                ? { pipelineAdd: capabilityPackage.pipelineAdd }
                : {}),
              ...(capabilityPackage.audienceSensitive === true
                ? { audienceSensitive: true }
                : {}),
            },
          }
        : {})}
      loadAccount={loadAccount}
      personalOrganizationUpgradePort={
        upgradeAccount?.id &&
        upgradeAccount.personalOrganizationId &&
        upgradeAccount.kind !== 'guest'
          ? desktopPersonalOrganizationUpgradePort(
              upgradeAccount.id,
              true,
              true,
            )
          : undefined
      }
      subscribeAccountChanged={subscribeDesktopAccountChanged}
      listTeams={listDesktopShareTeams}
      listOrganizations={listDesktopShareOrganizations}
      copyText={copyTextToClipboard}
      openLink={openExternal}
      notify={postShareToast}
      resolveErrorMessage={resolveErrorMessage}
      onConnect={handleConnect}
      onSetUpOrganization={handleSetUpOrganization}
    />
  );
}
