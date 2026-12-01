/**
 * Server ports (CAN-7961): what product server code and the workers take from
 * `src/hosted/registry.ts` or its public twin, `registry.public.ts`. Types only,
 * naming no hosted type. Function ports are async, because the hosted entry
 * loads each implementation on first use; a failed load fails the port the
 * way its implementation's own failure would.
 */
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

/** A cowork session mint request (the Agentic Core session credential). */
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

/** Who records a model library unlock. */
export type ModelLibraryUnlockWriter =
  | 'webhook'
  | 'top_up_route'
  | 'backfill'
  | 'dispute_won';

/** A server-validated campaign last touch (source and campaign code). */
export type LastTouch = {
  source: string;
  campaignCode: string | null;
};

/**
 * The signup facts a deployment's credential signup context records. The
 * product stores the JSON beside the pending completion row and hands it back
 * at completion; only `visitExternalId` is read outside the deployment.
 */
export type CredentialSignupContext = {
  visitExternalId: string | null;
  pendingVisit?: unknown;
};

/** The account the signup hook resolved: the first Account of a real user. */
export type CreatedAccountUser = {
  id: number;
  externalId: string;
  name: string;
  email: string;
  isAnonymous: boolean;
  invitedByEmail: string | undefined;
};

/** The request cookies a port reads; `cookies()` and `request.cookies` both fit. */
export type RequestCookieReader = {
  get: (name: string) => { value: string } | undefined;
};

/** What the root layout hands the deployment for one document. */
export type RootDocumentInput = {
  /** The brand's marketing surface decision (`hasMarketingSurface`). */
  hasMarketingSurface: boolean;
  cookieStore: RequestCookieReader;
  /** The proxy-owned request headers of this document. */
  requestHeaders: Headers;
  /** The request's public origin, serialized. */
  origin: string;
  nonce: string | undefined;
};

/**
 * The deployment's parts of the root document, as elements ready to place.
 * The layout renders each at a fixed position inside the consent provider.
 */
export type RootDocument = {
  /** Inline script body that finishes a campaign landing capture, or `null`. */
  landingCaptureScript: string | null;
  /** Inline script body that removes the capture continuation parameter, or `null`. */
  continuationCleanupScript: string | null;
  /** Browser monitoring initializer, or `null`. */
  telemetryInit: ReactNode;
  /** Marketing tags initializer, or `null`. */
  marketingTagsInit: ReactNode;
  /** Whether a session recording could ever start (the consent row shows). */
  sessionReplayPossible: boolean;
  /** Whether marketing tags can load (the consent row shows). */
  marketingConfigured: boolean;
};

/** The deployment monitoring's part of a feedback ticket's links. */
export type FeedbackMonitoringLinks = {
  /** The monitoring product's name, as the ticket copy names it. */
  name: string;
  /** Whether the report reached the monitoring (its links apply). */
  attached: boolean;
  /** Ticket lines (Markdown) linking the report's monitoring events. */
  links: string[];
  /** The error-reference search, shown when no session was attached. */
  searchQuery: string;
};

export type ServerPorts = {
  /**
   * Signup attribution and the signup feed. The fire-and-forget members
   * (`announceCredentialSignup`, `onAccountCreated`) never reject.
   */
  signup: {
    /**
     * Better Auth's social sign-in `additionalData`, with the deployment's
     * signup context added. Rejects where that capture throws.
     */
    captureOAuthStartContext: (
      additionalData: unknown,
      headers: Headers | undefined,
    ) => Promise<unknown>;
    /** A credential signup's context for its pending completion row. */
    captureCredentialContext: (
      headers: Headers,
      brandId: string,
    ) => Promise<CredentialSignupContext>;
    /**
     * Loads the recorder for a completed credential signup, so the caller can
     * resolve it before opening its transaction. The recorder rejects where
     * persistence fails, so the completion row stays pending and retries.
     */
    loadCredentialSignupRecorder: () => Promise<
      (input: {
        brandId: string;
        userId: number;
        context: CredentialSignupContext;
      }) => Promise<void>
    >;
    /** Announces a completed credential signup. */
    announceCredentialSignup: (input: {
      brandId: string;
      user: CreatedAccountUser;
    }) => Promise<void>;
    /**
     * The deployment's effects of a signup's first account: attribution,
     * feed, conversion marker. Awaits persistence; never rejects.
     */
    onAccountCreated: (input: {
      brand: WebBrandRuntime;
      providerId: string;
      user: CreatedAccountUser;
      oauthState: unknown;
      requestHeaders: Headers;
      sharedHost: boolean;
    }) => Promise<void>;
  };
  /** The download and install funnel. Every member never rejects. */
  downloadFunnel: {
    /**
     * A download click: records intent and posts the feed, in that order,
     * then awaits the record.
     */
    onDownloadStart: (
      request: Request,
      input: {
        brandId: string;
        platform: DownloadFeedPlatform;
        source: DownloadFeedSource;
      },
    ) => Promise<void>;
    /** A store-routed smart link click: records intent only. */
    onSmartLinkStoreClick: (
      request: Request,
      input: { brandId: string; platform: string; surface: string },
    ) => Promise<void>;
    /** A mobile app's first launch. */
    onMobileInstall: (input: {
      brandId: string;
      platform: InstallFeedPlatform;
    }) => Promise<void>;
    /** A desktop device's first guest install claim. */
    onDesktopGuestInstall: (input: {
      brandId: string;
      userId: number;
      externalId: string;
    }) => Promise<void>;
    /** The request's validated campaign last touch, or `null`. */
    readLastTouch: (cookieHeader: string | null) => Promise<LastTouch | null>;
  };
  /** The root layout's deployment slots. Rejects where a failed load would. */
  rootDocument: {
    resolve: (input: RootDocumentInput) => Promise<RootDocument>;
  };
  /** Whether browser monitoring is configured for this deployment. Never rejects. */
  browserTelemetryServer: {
    isConfigured: () => Promise<boolean>;
  };
  /**
   * Marketing tags for a route handler that writes its own HTML document and
   * so never renders the root layout. The caller has already checked the
   * brand's marketing surface and the visitor's consent. Resolves to the
   * bootstrap script body, or `null` when the tags are not configured. Never
   * rejects.
   */
  marketingTagsServer: {
    standaloneBootstrap: (input: {
      brandId: string;
      cookieStore: RequestCookieReader;
      pagePath: string;
    }) => Promise<string | null>;
  };
  /** Transactional email transport. Never rejects. */
  email: {
    publish: (event: EmailSendRequested) => Promise<PublishResult>;
  };
  /**
   * Agentic Core cowork session credentials. `mint` rejects where the mint
   * service rejects (validation, replay mismatch); `null` means no session.
   */
  coworkSessions: {
    mint: (
      body: CoworkSessionMintBody,
      idempotencyKey: string,
    ) => Promise<MintedCoworkSession | null>;
    /** Clears expired session credentials; the number of rows removed. */
    deleteExpired: () => Promise<number>;
  };
  /**
   * The legacy credit source linked to a user's account: the linked account's
   * email, or `null` when none is linked. Never rejects.
   */
  legacyCreditLink: {
    linkedEmail: (userId: number) => Promise<string | null>;
  };
  /**
   * The model library purchase gate. `gateSupported` is constant; without it
   * the gate is off for everyone. `recordCardPurchase` and `reconcileDispute`
   * reject where the unlock writer rejects, so the Stripe webhook retries.
   */
  modelLibrary: {
    gateSupported: boolean;
    /** Whether the work owner's own unlock purchase is recorded. */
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
  /**
   * The deployment monitoring's links for an error feedback ticket, or
   * `null` when the deployment has no monitoring. Never rejects.
   */
  feedbackMonitoring: {
    describe: (input: {
      referenceId: string;
      platform: string | undefined;
      telemetry: FeedbackReportTelemetry | undefined;
    }) => Promise<FeedbackMonitoringLinks | null>;
  };
  /**
   * Synchronous. Non-secret deployment labels the hosted monitoring already
   * publishes (environment and build); a missing label is left out, so the
   * caller falls back to its own settings.
   */
  deploymentLabels: {
    read: () => { environment?: string; build?: string };
  };
  /**
   * Constant. The deployment's desktop download defaults: the internal
   * stream's releases page, or `null` when the deployment has none (the
   * stream then stays `stable` unless `CANOPY_INTERNAL_RELEASES_URL` names
   * one).
   */
  downloads: {
    internalReleasesUrl: string | null;
  };
  /** Constant. Protocol capabilities this deployment does not serve. */
  serverCapabilities: {
    withheld: ReadonlyArray<(typeof CANOPY_SERVER_CAPABILITIES)[number]>;
  };
};
