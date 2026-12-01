import type { EmailPayload } from '@canopy/email-events';
import type { ReactElement } from 'react';

/**
 * Per-render context the renderer supplies to a template. The renderer builds
 * the element twice — once per greeting-token variant — so a single
 * `RenderedEmail` carries both the HTML and text substitution tokens with no
 * per-recipient render pass.
 */
export interface TemplateContext {
  /** Greeting substitution token to embed (the HTML or the text variant). */
  greetingToken: string;
  /** Runtime-injected product name shown in the shared email header. */
  brandDisplayName: string;
  /**
   * Environment-specific CTA host (`EMAIL_PUBLIC_BASE_URL`), injected by the
   * backend composition root. Template code never reads `process.env`.
   */
  publicBaseUrl: string;
  /** Header logo URL; unset means the layout's `LOGO_URL`. */
  logoUrl?: string | undefined;
}

export interface SubjectContext {
  /** Runtime-injected product name available to recipient-facing subjects. */
  brandDisplayName: string;
}

/**
 * A launch template: a recipient-independent subject line plus a React Email
 * element factory. `P` narrows to the matching payload variant in the registry.
 */
export interface RenderableTemplate<P = EmailPayload> {
  /** Subject line for the event; never carries a greeting/name token. */
  readonly subject: string | ((payload: P, context: SubjectContext) => string);
  /** Build the React Email element for one greeting-token variant. */
  render(payload: P, context: TemplateContext): ReactElement;
}
