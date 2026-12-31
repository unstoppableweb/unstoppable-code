'use client';

import {
  useLayoutEffect,
  useMemo,
  useRef,
  type JSX,
  type ReactNode,
} from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import { HostMermaidExportProvider } from '@canopy/ui-app/mermaid-image-clipboard';
import { createAccountCanopyClient } from '@/lib/canopy-client/account-canopy-client';
import { useWorkspaceContextOrganizations } from './WorkspaceContextOrganizationsProvider';
import { useTopUpFeePercent } from './top-up-fee-provider';
import { useBrand } from './brand-provider';
import { WebAppErrorBoundary } from './web-app-error-boundary';
import { useGuestGate } from './guest-gate';
import {
  McpRouteWebCoreContext,
  useAccountRecommendedConnectors,
  type RecommendedConnectorsSession,
} from './use-account-recommended-connectors';
import { useAccountMarketplaceSourcesWebCore } from './use-account-marketplace-sources-web-core';

export function CanopyClientBoundary({
  children,
  externalAgentsEnabled = false,
  externalAgentComputersEnabled = false,
  reviewApprovalsUserId,
  recommendedConnectorsSession,
}: {
  children: ReactNode;
  externalAgentsEnabled?: boolean;
  externalAgentComputersEnabled?: boolean;
  reviewApprovalsUserId?: string;
  recommendedConnectorsSession?: RecommendedConnectorsSession;
}): JSX.Element {
  const brand = useBrand();
  const account = useWorkspaceContextOrganizations();
  const { isGuest } = useGuestGate();
  const session =
    isGuest || account.accountId === null
      ? undefined
      : recommendedConnectorsSession;
  const { client: recommendedConnectors, connection: mcpRouteWebCore } =
    useAccountRecommendedConnectors(session);
  const marketplaceSourcesWebCore =
    useAccountMarketplaceSourcesWebCore(session);
  const billingFeePercent = useTopUpFeePercent();
  const currentAccount = useRef(account.accountId);
  useLayoutEffect(() => {
    currentAccount.current = account.accountId;
    return (): void => {
      currentAccount.current = null;
    };
  }, [account.accountId]);
  const eligible =
    account.accountId !== null && account.personalOrganizationId !== null;
  const client: CanopyClient = useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs
      createAccountCanopyClient({
        externalAgentsEnabled,
        externalAgentComputersEnabled,
        billingFeePercent,
        ...(reviewApprovalsUserId === undefined || isGuest
          ? {}
          : { reviewApprovalsUserId }),
        ...(recommendedConnectors === undefined
          ? {}
          : { recommendedConnectors }),
        personalOrganizationUpgradeSupported: eligible,
        organizationInvitesSupported: eligible,
        feedbackReportsSupported: account.accountId !== null && !isGuest,
        marketplaceSourcesSupported: account.accountId !== null,
        marketplaceSourceAddContext: {
          isCurrent: () => currentAccount.current === account.accountId,
          canCleanup: () =>
            account.accountId !== null &&
            currentAccount.current === account.accountId,
        },
        webCore: marketplaceSourcesWebCore,
      }),
    [
      account.accountId,
      billingFeePercent,
      eligible,
      externalAgentComputersEnabled,
      externalAgentsEnabled,
      isGuest,
      marketplaceSourcesWebCore,
      recommendedConnectors,
      reviewApprovalsUserId,
    ],
  );
  return (
    <CanopyClientProvider client={client}>
      <WebAppErrorBoundary key={account.accountId} appName={brand.displayName}>
        <HostMermaidExportProvider>
          <McpRouteWebCoreContext.Provider value={mcpRouteWebCore}>
            {children}
          </McpRouteWebCoreContext.Provider>
        </HostMermaidExportProvider>
      </WebAppErrorBoundary>
    </CanopyClientProvider>
  );
}
