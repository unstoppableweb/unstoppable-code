/**
 * Public twin of `registry.ts` (CAN-7961): the public source export renames
 * this file onto the entry. Every port answers as the integration being
 * absent.
 */
import type { ServerPorts } from '@/lib/hosted-ports/server';

/**
 * No signup attribution and no signup feed: the OAuth state passes through
 * unchanged and a credential signup records no visit.
 */
export const signup: ServerPorts['signup'] = {
  captureOAuthStartContext: async (additionalData) => additionalData,
  captureCredentialContext: async () => ({ visitExternalId: null }),
  loadCredentialSignupRecorder: async () => async () => {},
  announceCredentialSignup: async () => {},
  onAccountCreated: async () => {},
};

/** No download attribution and no funnel feed. */
export const downloadFunnel: ServerPorts['downloadFunnel'] = {
  onDownloadStart: async () => {},
  onSmartLinkStoreClick: async () => {},
  onMobileInstall: async () => {},
  onDesktopGuestInstall: async () => {},
  readLastTouch: async () => null,
};

/**
 * No browser monitoring, no marketing tags and no landing capture: every slot
 * is empty.
 */
export const rootDocument: ServerPorts['rootDocument'] = {
  resolve: async () => ({
    landingCaptureScript: null,
    continuationCleanupScript: null,
    telemetryInit: null,
    marketingTagsInit: null,
    sessionReplayPossible: false,
    marketingConfigured: false,
  }),
};

/** No browser monitoring. */
export const browserTelemetryServer: ServerPorts['browserTelemetryServer'] = {
  isConfigured: async () => false,
};

/** No marketing tags. */
export const marketingTagsServer: ServerPorts['marketingTagsServer'] = {
  standaloneBootstrap: async () => null,
};

/** No transport until CAN-7959 lands one. */
export const email: ServerPorts['email'] = {
  publish: async (event) => ({ status: 'disabled', eventId: event.eventId }),
};

/** No cowork session service: nothing is minted and nothing expires. */
export const coworkSessions: ServerPorts['coworkSessions'] = {
  mint: async () => null,
  deleteExpired: async () => 0,
};

/** No legacy credit source, so no account reports `udLinked`. */
export const legacyCreditLink: ServerPorts['legacyCreditLink'] = {
  linkedEmail: async () => null,
};

/**
 * No purchase gate: the model library is open to everyone, whatever
 * `CANOPY_MODEL_LIBRARY_PURCHASE_GATE` says, and there is no unlock to record.
 */
export const modelLibrary: ServerPorts['modelLibrary'] = {
  gateSupported: false,
  hasOwnerUnlock: async () => true,
  recordCardPurchase: async () => {},
  reconcileDispute: async () => {},
};

/** No deployment monitoring: feedback tickets link PostHog only. */
export const feedbackMonitoring: ServerPorts['feedbackMonitoring'] = {
  describe: async () => null,
};

/** No monitoring labels; the caller's own settings answer. */
export const deploymentLabels: ServerPorts['deploymentLabels'] = {
  read: () => ({}),
};

/** No default releases page; `CANOPY_INTERNAL_RELEASES_URL` may name one. */
export const downloads: ServerPorts['downloads'] = {
  internalReleasesUrl: null,
};

/** The OAuth link routes are hosted only. */
export const serverCapabilities: ServerPorts['serverCapabilities'] = {
  withheld: ['oauth-links-v1'],
};
