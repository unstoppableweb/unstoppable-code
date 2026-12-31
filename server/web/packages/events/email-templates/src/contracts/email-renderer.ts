import type { EmailSendRequested } from '@canopy/email-events';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface EmailRenderer {
  render(event: EmailSendRequested): Promise<RenderedEmail>;
}
