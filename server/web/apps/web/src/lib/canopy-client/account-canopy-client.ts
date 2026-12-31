import type {
  BillingClient,
  CanopyCapabilities,
  CanopyClient,
  CommandMap,
  CommandName,
  ExternalAgentsClient,
  QueryMap,
  QueryName,
  ReviewApprovalsClient,
  Unsubscribe,
} from '@canopy/app-core';
import type {
  MarketplaceSourceAddContext,
  MarketplaceSourcesClient,
  RecommendedConnectorsClient,
} from '@canopy/app-core/client';
import { TOP_UP_ERROR } from '@canopy/app-state/billing';
import { backendApiUrl } from '@/lib/backend-api/base';
import {
  loadArtifactShareEmailPreference,
  loadInstallUpdateEmailPreference,
  saveArtifactShareEmailPreference,
  saveInstallUpdateEmailPreference,
} from '@/lib/canopy-client/account-notification-preferences';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { createHttpExternalAgentsClient } from './external-agents-client';
import { createHttpMarketplaceSourcesClient } from './marketplace-sources-http';
import {
  organizationInviteStatusViaSession,
  sendOrganizationInviteViaSession,
  upgradePersonalOrganizationViaSession,
} from './organization-operations-lazy';
import {
  WEB_CAPABILITIES,
  WEB_INLINE_CHECKOUT_CAPABILITIES,
} from './web-capabilities';
import { webFeedbackClient } from './web-feedback-client';
import { createWebReviewApprovalsClient } from './web-review-approvals-client';

export interface AccountCanopyClientConfig {
  readonly billingFeePercent?: number;
  readonly reviewApprovalsUserId?: string;
  readonly externalAgentsEnabled?: boolean;
  readonly externalAgentComputersEnabled?: boolean;
  readonly personalOrganizationUpgradeSupported?: boolean;
  readonly organizationInvitesSupported?: boolean;
  readonly feedbackReportsSupported?: boolean;
  readonly marketplaceSourcesSupported?: boolean;
  readonly marketplaceSourceAddContext?: MarketplaceSourceAddContext;
  readonly webCore?: AccountMarketplaceSourcesWebCore;
  readonly recommendedConnectors?: RecommendedConnectorsClient;
  readonly fetchImpl?: typeof fetch;
}

export interface AccountMarketplaceSourcesWebCore {
  readonly connection: () => Promise<WebCoreConnection | null>;
  readonly hold: <T>(write: () => Promise<T>) => Promise<T>;
}

export function createBrowserBillingClient(feePercent: number): BillingClient {
  const organizationId = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw Object.assign(new Error(TOP_UP_ERROR), { status: 400 });
    }
    return value;
  };
  return {
    createSetupIntent: async (input) => {
      const orgId = organizationId(input?.orgId);
      return orgId === undefined
        ? (
            await import('@/lib/billing/account-payment-actions')
          ).createAccountSetupIntent()
        : (await import('@/components/team/team-api')).createOrgSetupIntent(
            orgId,
          );
    },
    confirmPaymentMethod: async (setupIntentId, input) => {
      const orgId = organizationId(input?.orgId);
      return orgId === undefined
        ? (
            await import('@/lib/billing/account-payment-actions')
          ).confirmAccountPaymentMethod(setupIntentId)
        : (await import('@/components/team/team-api')).confirmOrgPaymentMethod(
            orgId,
            setupIntentId,
          );
    },
    topUp: async ({ orgId, amountUsd, requestId, source }) =>
      (await import('@/components/team/team-api')).topUpCredits(
        organizationId(orgId),
        amountUsd,
        {
          requestId,
          ...(source === undefined ? {} : { source }),
        },
      ),
    getFeePercent: async () => feePercent,
  };
}

type AccountQueryHandlers = {
  [K in QueryName]?: (
    args: QueryMap[K]['args'],
  ) => Promise<QueryMap[K]['result']>;
};
type AccountCommandHandlers = {
  [K in CommandName]?: (
    args: CommandMap[K]['args'],
  ) => Promise<CommandMap[K]['result']>;
};

function accountMarketplaceSources(
  config: AccountCanopyClientConfig,
): MarketplaceSourcesClient {
  const sources = createHttpMarketplaceSourcesClient({
    isCurrent: () => config.marketplaceSourceAddContext?.isCurrent() !== false,
    canCleanup: () => config.marketplaceSourceAddContext?.canCleanup() === true,
    webCore: async () => (await config.webCore?.connection()) ?? null,
    ...(config.webCore === undefined ? {} : { hold: config.webCore.hold }),
  });
  const webCore = config.webCore;
  if (webCore === undefined) return sources;
  return {
    ...sources,
    update: (sourceId) => webCore.hold(() => sources.update(sourceId)),
    remove: (sourceId) => webCore.hold(() => sources.remove(sourceId)),
  };
}

function unavailable(name: string): Promise<never> {
  return Promise.reject(
    new Error(`${name} needs a connected computer and is not available here.`),
  );
}

class AccountCanopyClient implements CanopyClient {
  readonly capabilities: CanopyCapabilities;
  readonly billing: BillingClient | undefined;
  readonly reviewApprovals: ReviewApprovalsClient | undefined;
  readonly externalAgents: ExternalAgentsClient | undefined;
  readonly feedback: CanopyClient['feedback'];
  readonly marketplaceSources: MarketplaceSourcesClient | undefined;
  readonly recommendedConnectors: RecommendedConnectorsClient | undefined;

  private readonly fetchImpl: typeof fetch;

  constructor(config: AccountCanopyClientConfig) {
    this.fetchImpl = config.fetchImpl ?? safeFetch;
    this.billing =
      config.billingFeePercent === undefined
        ? undefined
        : createBrowserBillingClient(config.billingFeePercent);
    this.externalAgents =
      config.externalAgentsEnabled === true
        ? createHttpExternalAgentsClient({
            computersEnabled: config.externalAgentComputersEnabled === true,
          })
        : undefined;
    this.feedback =
      config.feedbackReportsSupported === true ? webFeedbackClient : undefined;
    this.recommendedConnectors = config.recommendedConnectors;
    this.marketplaceSources =
      config.marketplaceSourcesSupported === true
        ? accountMarketplaceSources(config)
        : undefined;
    this.reviewApprovals =
      config.reviewApprovalsUserId === undefined ||
      config.reviewApprovalsUserId === ''
        ? undefined
        : createWebReviewApprovalsClient(config.reviewApprovalsUserId);
    this.capabilities = {
      ...(this.reviewApprovals === undefined
        ? {}
        : { reviewApprovalReadiness: true }),
      ...(this.marketplaceSources === undefined
        ? {}
        : { marketplaceSources: true, marketplaceSourceAdd: true }),
      ...(this.billing === undefined ? {} : WEB_INLINE_CHECKOUT_CAPABILITIES),
      ...(this.externalAgents === undefined ? {} : { externalAgents: true }),
      ...WEB_CAPABILITIES,
      recommendedConnectors: this.recommendedConnectors !== undefined,
      ...(this.feedback ? { feedbackReports: true } : {}),
      personalOrganizationUpgrade:
        config.personalOrganizationUpgradeSupported === true,
      organizationInvites: config.organizationInvitesSupported === true,
      personalProjectConversion: false,
    };
  }

  openExternalUrl(url: string): void {
    window.open(url, '_blank', 'noopener');
  }

  private readonly sessionFetch = (
    path: string,
    init: RequestInit,
  ): Promise<Response> =>
    this.fetchImpl(backendApiUrl(path), { credentials: 'include', ...init });

  private readonly queryHandlers: AccountQueryHandlers = {
    'delegation.lifetimeStatus': () => Promise.resolve({ kind: 'unsupported' }),
    'organization.inviteStatus': (args) =>
      organizationInviteStatusViaSession(
        args.organizationId,
        args.email,
        this.sessionFetch,
      ),
    'account.installUpdateEmails.get': () =>
      loadInstallUpdateEmailPreference(this.fetchImpl),
    'account.artifactShareEmails.get': () =>
      loadArtifactShareEmailPreference(this.fetchImpl),
  };

  private readonly commandHandlers: AccountCommandHandlers = {
    'personalOrganization.upgrade': (args) =>
      upgradePersonalOrganizationViaSession(args, this.sessionFetch),
    'organization.invite': (args) =>
      sendOrganizationInviteViaSession(
        args.organizationId,
        args.invite,
        this.sessionFetch,
      ),
    'account.installUpdateEmails.set': (args) =>
      saveInstallUpdateEmailPreference(
        { enabled: args.enabled },
        this.fetchImpl,
      ),
    'account.artifactShareEmails.set': (args) =>
      saveArtifactShareEmailPreference(
        { enabled: args.enabled },
        this.fetchImpl,
      ),
  };

  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']> {
    const handler = this.queryHandlers[name];
    return handler === undefined ? unavailable(name) : handler(args);
  }

  command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']> {
    const handler = this.commandHandlers[name];
    return handler === undefined ? unavailable(name) : handler(args);
  }

  subscribe(): Unsubscribe {
    return (): void => {};
  }
}

export function createAccountCanopyClient(
  config: AccountCanopyClientConfig,
): CanopyClient {
  return new AccountCanopyClient(config);
}
