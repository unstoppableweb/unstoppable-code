/**
 * The browser telemetry surface product code records through (CAN-7961), from
 * `src/hosted/registry.client.ts` or its public twin, reached through the
 * `lib/browser-telemetry.ts` facade. Types only, naming no hosted type. Every
 * member is best effort: it never throws, and it may queue until the
 * deployment's monitoring has loaded.
 */
export type BrowserTelemetry = {
  /**
   * Operational actions only (errors, latency, auth and marketing-tag
   * diagnostics), which are not consent gated. Anything that records which
   * features someone uses goes through `addProductAction`.
   */
  addAction: (name: string, context?: object) => void;
  /** A feature-usage action, sent only while the visitor allows Usage analytics. */
  addProductAction: (name: string, context?: object) => void;
  /** Records an `Error`; other thrown values are dropped. */
  addError: (error: unknown, context?: object) => void;
  /** The current monitoring session, when one is running. */
  getSessionId: () => string | undefined;
};
