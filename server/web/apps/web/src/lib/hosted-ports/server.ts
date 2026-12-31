import type { EmailSendRequested } from '@canopy/email-events';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { CANOPY_SERVER_CAPABILITIES } from '@canopy/protocol/canopy-server';
import type { PublishResult } from '@canopy/pubsub';
import type { ReactNode } from 'react';
import type Stripe from 'stripe';

import type {
  DownloadFeedPlatform,
  DownloadFeedSource,
  InstallFeedPlatform,
} from '@/lib/downloads/download-contract';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';

export type CoworkSessionMintBody = {
  readonly userExternalId: string;
  readonly coreSessionId: string;
  readonly ttlSeconds: number;
  readonly ceilingCredits?: number;
};

export type MintedCoworkSession = {
  readonly token: string;
  readonly expiresAt: string;
  readonly ceilingCredits: number;
};

export type ModelLibraryUnlockWriter =
  | 'webhook'
  | 'top_up_route'
  | 'backfill'
  | 'dispute_won';

export type LastTouch = {
  source: string;
  campaignCode: string | null;
};

export type CredentialSignupContext = {
  visitExternalId: string | null;
  pendingVisit?: unknown;
};

export type CreatedAccountUser = {
  id: number;
  externalId: string;
  name: string;
  email: string;
  isAnonymous: boolean;
  invitedByEmail: string | undefined;
};

export type RequestCookieReader = {
  get: (name: string) => { value: string } | undefined;
};

export type RootDocumentInput = {
  hasMarketingSurface: boolean;
  cookieStore: RequestCookieReader;
  requestHeaders: Headers;
  origin: string;
  nonce: string | undefined;
};

export type RootDocument = {
  landingCaptureScript: string | null;
  continuationCleanupScript: string | null;
  telemetryInit: ReactNode;
  marketingTagsInit: ReactNode;
  sessionReplayPossible: boolean;
  marketingConfigured: boolean;
};

export type FeedbackMonitoringLinks = {
  name: string;
  attached: boolean;
  links: string[];
  searchQuery: string;
};

export type ServerPorts = {
  signup: {
    captureOAuthStartContext: (
      additionalData: unknown,
      headers: Headers | undefined,
    ) => Promise<unknown>;
    captureCredentialContext: (
      headers: Headers,
      brandId: string,
    ) => Promise<CredentialSignupContext>;
    loadCredentialSignupRecorder: () => Promise<
      (input: {
        brandId: string;
        userId: number;
        context: CredentialSignupContext;
      }) => Promise<void>
    >;
    announceCredentialSignup: (input: {
      brandId: string;
      user: CreatedAccountUser;
    }) => Promise<void>;
    onAccountCreated: (input: {
      brand: WebBrandRuntime;
      providerId: string;
      user: CreatedAccountUser;
      oauthState: unknown;
      requestHeaders: Headers;
      sharedHost: boolean;
    }) => Promise<void>;
  };
  downloadFunnel: {
    onDownloadStart: (
      request: Request,
      input: {
        brandId: string;
        platform: DownloadFeedPlatform;
        source: DownloadFeedSource;
      },
    ) => Promise<void>;
    onSmartLinkStoreClick: (
      request: Request,
      input: { brandId: string; platform: string; surface: string },
    ) => Promise<void>;
    onMobileInstall: (input: {
      brandId: string;
      platform: InstallFeedPlatform;
    }) => Promise<void>;
    onDesktopGuestInstall: (input: {
      brandId: string;
      userId: number;
      externalId: string;
    }) => Promise<void>;
    readLastTouch: (cookieHeader: string | null) => Promise<LastTouch | null>;
  };
  rootDocument: {
    resolve: (input: RootDocumentInput) => Promise<RootDocument>;
  };
  browserTelemetryServer: {
    isConfigured: () => Promise<boolean>;
  };
  marketingTagsServer: {
    standaloneBootstrap: (input: {
      brandId: string;
      cookieStore: RequestCookieReader;
      pagePath: string;
    }) => Promise<string | null>;
  };
  email: {
    publish: (event: EmailSendRequested) => Promise<PublishResult>;
  };
  coworkSessions: {
    mint: (
      body: CoworkSessionMintBody,
      idempotencyKey: string,
    ) => Promise<MintedCoworkSession | null>;
    deleteExpired: () => Promise<number>;
  };
  legacyCreditLink: {
    linkedEmail: (userId: number) => Promise<string | null>;
  };
  modelLibrary: {
    gateSupported: boolean;
    hasOwnerUnlock: (input: {
      principalId: number;
      owner: VerifiedWorkOwner;
    }) => Promise<boolean>;
    recordCardPurchase: (
      billingAccountId: number,
      paymentIntent: Stripe.PaymentIntent,
      source: ModelLibraryUnlockWriter,
    ) => Promise<void>;
    reconcileDispute: (
      paymentIntentId: string,
      disputeId: string,
      lost: boolean,
      restored?: boolean,
    ) => Promise<void>;
  };
  feedbackMonitoring: {
    describe: (input: {
      referenceId: string;
      platform: string | undefined;
      telemetry: FeedbackReportTelemetry | undefined;
    }) => Promise<FeedbackMonitoringLinks | null>;
  };
  deploymentLabels: {
    read: () => { environment?: string; build?: string };
  };
  downloads: {
    internalReleasesUrl: string | null;
  };
  serverCapabilities: {
    withheld: ReadonlyArray<(typeof CANOPY_SERVER_CAPABILITIES)[number]>;
  };
};
