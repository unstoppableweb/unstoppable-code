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

/**
 * Configuration for {@link createAccountCanopyClient}: what the signed-in
 * browser account may use, all of it served by the account's own session
 * cookie rather than a connected computer.
 */
export interface AccountCanopyClientConfig {
  /** Effective fee supplied by the authenticated layout's browser host. */
  readonly billingFeePercent?: number;
  /** Signed-in session user for GitHub review approval linking; unset for guests. */
  readonly reviewApprovalsUserId?: string;
  readonly externalAgentsEnabled?: boolean;
  /** Hosted agents can pair computers directly (CAN-5985). */
  readonly externalAgentComputersEnabled?: boolean;
  readonly personalOrganizationUpgradeSupported?: boolean;
  readonly organizationInvitesSupported?: boolean;
  /** Signed-in browser only: guests and sessionless visitors file no reports. */
  readonly feedbackReportsSupported?: boolean;
  /**
   * An account can manage its cloud marketplace sources (CAN-4262). The
   * server flag still gates the routes and pages; installs stay desktop-only.
   */
  readonly marketplaceSourcesSupported?: boolean;
  /** Trusted host account binding for staged Add cleanup. */
  readonly marketplaceSourceAddContext?: MarketplaceSourceAddContext;
  /**
   * The sources pages' web core connection (CAN-6924): list, Update and
   * Remove go over it while it serves them, else the routes.
   */
  readonly webCore?: AccountMarketplaceSourcesWebCore;
  readonly recommendedConnectors?: RecommendedConnectorsClient;
  /** Replaceable `fetch` for the account routes. */
  readonly fetchImpl?: typeof fetch;
}

/** The sources pages' web core connection, as the account client reads it. */
export interface AccountMarketplaceSourcesWebCore {
  /** Waits for the pages' connection; null takes the routes. */
  readonly connection: () => Promise<WebCoreConnection | null>;
  /** Keeps the connection for `write` until it settles, past leaving the pages. */
  readonly hold: <T>(write: () => Promise<T>) => Promise<T>;
}

/** Browser billing transport; payment modules load only when an action runs. */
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

/** An Update or Remove keeps the pages' connection until it settles (CAN-6924). */
function accountMarketplaceSources(
  config: AccountCanopyClientConfig,
): MarketplaceSourcesClient {
  const sources = createHttpMarketplaceSourcesClient({
    isCurrent: () => config.marketplaceSourceAddContext?.isCurrent() !== false,
    canCleanup: () => config.marketplaceSourceAddContext?.canCleanup() === true,
    webCore: async () => (await config.webCore?.connection()) ?? null,
    // An Add's steps keep the pages' connection as an Update or Remove does.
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

/**
 * The web {@link CanopyClient} for surfaces with no connected computer: the
 * account's billing, External agents, organization upgrade and invitations,
 * feedback reports, marketplace sources and update emails. Every other
 * operation is refused, and subscriptions never emit.
 */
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
      // CAN-3706: promotion and invitations use the browser session.
      personalOrganizationUpgrade:
        config.personalOrganizationUpgradeSupported === true,
      organizationInvites: config.organizationInvitesSupported === true,
      personalProjectConversion: false,
    };
  }

  openExternalUrl(url: string): void {
    window.open(url, '_blank', 'noopener');
  }

  /** Session-cookie account routes. */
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

  /** Nothing here emits domain events: there is no computer to watch. */
  subscribe(): Unsubscribe {
    return (): void => {};
  }
}

/** Create the account-only web {@link CanopyClient}; see the class comment. */
export function createAccountCanopyClient(
  config: AccountCanopyClientConfig,
): CanopyClient {
  return new AccountCanopyClient(config);
}
