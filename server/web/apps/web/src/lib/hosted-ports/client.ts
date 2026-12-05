/**
 * Client ports (CAN-7961): what browser-side product modules take from
 * `src/hosted/registry.client.ts` or its public twin. Synchronous and static.
 * Types only, naming no hosted type.
 */
import type { BrowserTelemetry } from './browser-telemetry';

export type ClientPorts = {
  browserTelemetry: BrowserTelemetry;
  marketingConversions: {
    /**
     * Reports a desktop installer download whose confirmation document opens
     * after a full navigation. Best effort; may throw, so callers wrap it.
     */
    trackDownloadAcrossNavigation: () => void;
    /**
     * Reports a desktop installer download that starts in place: the link
     * answers with the file, so this document stays open. Best effort; may
     * throw, so callers wrap it.
     */
    trackDownloadInPlace: () => void;
  };
};
