import type { EmailSendRequested } from '@canopy/email-events';

/**
 * The rendered email body. Produced once per event and byte-identical for every
 * recipient; the only per-recipient element is the greeting, which is emitted as
 * the two substitution tokens from `@canopy/email-events` (see
 * `RECIPIENT_NAME_HTML_TOKEN` / `RECIPIENT_NAME_TEXT_TOKEN`) and filled in
 * per-recipient by the provider.
 */
export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Renders an event into a {@link RenderedEmail}. Implemented by the FRONTEND
 * (`createEmailRenderer()`, plan-frontend.md). Implementations must not read
 * environment variables or reach into transport/provider code.
 */
export interface EmailRenderer {
  render(event: EmailSendRequested): Promise<RenderedEmail>;
}
