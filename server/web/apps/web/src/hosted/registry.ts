import type { ServerPorts } from '@/lib/hosted-ports/server';

export const signup: ServerPorts['signup'] = {
  captureOAuthStartContext: async (additionalData) => additionalData,
  captureCredentialContext: async () => ({ visitExternalId: null }),
  loadCredentialSignupRecorder: async () => async () => {},
  announceCredentialSignup: async () => {},
  onAccountCreated: async () => {},
};

export const downloadFunnel: ServerPorts['downloadFunnel'] = {
  onDownloadStart: async () => {},
  onSmartLinkStoreClick: async () => {},
  onMobileInstall: async () => {},
  onDesktopGuestInstall: async () => {},
  readLastTouch: async () => null,
};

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

export const browserTelemetryServer: ServerPorts['browserTelemetryServer'] = {
  isConfigured: async () => false,
};

export const marketingTagsServer: ServerPorts['marketingTagsServer'] = {
  standaloneBootstrap: async () => null,
};

export const email: ServerPorts['email'] = {
  publish: async (event) => ({ status: 'disabled', eventId: event.eventId }),
};

export const coworkSessions: ServerPorts['coworkSessions'] = {
  mint: async () => null,
  deleteExpired: async () => 0,
};

export const legacyCreditLink: ServerPorts['legacyCreditLink'] = {
  linkedEmail: async () => null,
};

export const modelLibrary: ServerPorts['modelLibrary'] = {
  gateSupported: false,
  hasOwnerUnlock: async () => true,
  recordCardPurchase: async () => {},
  reconcileDispute: async () => {},
};

export const feedbackMonitoring: ServerPorts['feedbackMonitoring'] = {
  describe: async () => null,
};

export const deploymentLabels: ServerPorts['deploymentLabels'] = {
  read: () => ({}),
};

export const downloads: ServerPorts['downloads'] = {
  internalReleasesUrl: null,
};

export const serverCapabilities: ServerPorts['serverCapabilities'] = {
  withheld: ['oauth-links-v1', 'shared-run-delete-by-id-v2'],
};
