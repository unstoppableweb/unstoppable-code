/**
 * What a deployment adds to the page Content Security Policy (CAN-7961). Each
 * slot is spliced at a fixed position in its directive, so the hosted policy
 * stays byte-identical to the one it replaced; an empty slot leaves nothing
 * behind. Types only.
 */
export type CspContribution = {
  /** `script-src`, after `'unsafe-eval'` and before the product fallbacks. */
  scriptSources: readonly string[];
  /** `style-src`, after `'report-sample'`. */
  styleSources: readonly string[];
  /** `font-src`, after `data:`. */
  fontSources: readonly string[];
  /** `connect-src`, between the analytics and the billing origins. */
  connectSources: readonly string[];
  /** The end of `connect-src`. */
  connectSourcesTrailing: readonly string[];
  /** `frame-src`, after the billing frames. */
  frameSources: readonly string[];
  /** `form-action`, after `'self'` and before the brand marketing form. */
  formActionSources: readonly string[];
  /**
   * Adds `report-uri` and `report-to csp-endpoint`; the caller sends the
   * matching `Reporting-Endpoints` header.
   */
  reportUri?: string;
};
