/**
 * Public twin of `registry.client.ts` (CAN-7961): the public source export
 * renames this file onto the entry. No browser monitoring and no marketing
 * tags: every call is a no-op and there is no session.
 */
import type { ClientPorts } from '@/lib/hosted-ports/client';

export const browserTelemetry: ClientPorts['browserTelemetry'] = {
  addAction: () => {},
  addProductAction: () => {},
  addError: () => {},
  getSessionId: () => undefined,
};

export const marketingConversions: ClientPorts['marketingConversions'] = {
  trackDownloadAcrossNavigation: () => {},
  trackDownloadInPlace: () => {},
};
