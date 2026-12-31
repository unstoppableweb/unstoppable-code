import type { ClientPorts } from '@/lib/hosted-ports/client';

export const browserTelemetry: ClientPorts['browserTelemetry'] = {
  addAction: () => {},
  addProductAction: () => {},
  addError: () => {},
  getSessionId: () => undefined,
};

export const productAnalytics: ClientPorts['productAnalytics'] = {
  identify: () => {},
};

export const marketingConversions: ClientPorts['marketingConversions'] = {
  trackDownloadAcrossNavigation: () => {},
  trackDownloadInPlace: () => {},
};
