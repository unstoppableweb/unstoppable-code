import type { EmailPayload } from '@canopy/email-events';
import type { ReactElement } from 'react';

export interface TemplateContext {
  greetingToken: string;
  brandDisplayName: string;
  publicBaseUrl: string;
  logoUrl?: string | undefined;
}

export interface SubjectContext {
  brandDisplayName: string;
}

export interface RenderableTemplate<P = EmailPayload> {
  readonly subject: string | ((payload: P, context: SubjectContext) => string);
  render(payload: P, context: TemplateContext): ReactElement;
}
