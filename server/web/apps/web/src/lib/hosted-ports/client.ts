import type { BrowserTelemetry } from './browser-telemetry';

export type ProductAnalyticsIdentity = {
  visitorId: string;
  guest: boolean;
  organization: {
    id: string;
    personal: boolean;
    name?: string;
    role?: string;
  } | null;
};

export type ClientPorts = {
  browserTelemetry: BrowserTelemetry;
  productAnalytics: {
    identify: (identity: ProductAnalyticsIdentity) => void;
  };
  marketingConversions: {
    trackDownloadAcrossNavigation: () => void;
    trackDownloadInPlace: () => void;
  };
};
