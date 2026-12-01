import {
  RECIPIENT_NAME_HTML_TOKEN,
  RECIPIENT_NAME_TEXT_TOKEN,
  type EmailPayload,
  type EmailSendRequested,
} from '@canopy/email-events';
import { toPlainText } from '@react-email/components';
import type { ReactElement } from 'react';

import type { EmailRenderer, RenderedEmail } from './contracts/email-renderer';
import { PermanentEmailError } from './permanent-error';
import { applySubjectPrefix } from './subject-prefix';
import type { RenderableTemplate } from './template-model';
import { TEMPLATE_REGISTRY } from './template-registry';

/**
 * Configuration injected by the backend composition root. The renderer receives
 * the CTA host as an argument and never reads `process.env` itself.
 */
export interface EmailRendererConfig {
  /** Runtime-injected product name shown in the shared email header. */
  brandDisplayName: string;
  /**
   * Environment-specific CTA host (`EMAIL_PUBLIC_BASE_URL`), e.g.
   * `https://app.unstoppable.ai/account/billing`.
   */
  publicBaseUrl: string;
  /**
   * Absolute URL of the header logo. Unset keeps `LOGO_URL`, our hosted
   * asset; a self-host install passes its own origin's brand icon so its mail
   * loads nothing from our domain (CAN-7959).
   */
  logoUrl?: string | undefined;
}

/** `renderToStaticMarkup` from `react-dom/server`, loaded once per render. */
type StaticMarkupRenderer = (element: ReactElement) => string;

/**
 * The XHTML transitional doctype React Email prefixes onto every rendered
 * document. We render the component tree with `renderToStaticMarkup` and
 * prepend this doctype to match the email-client-friendly output React Email
 * produces. `react-dom/server` is loaded with a dynamic `import()` inside
 * `render`, not a static import: Next's server layers reject a static
 * `react-dom/server` import, and the web app renders through this package.
 * The markup itself is still rendered synchronously once the module is loaded.
 */
const EMAIL_DOCTYPE =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';

function renderHtmlDocument(
  element: ReactElement,
  renderToStaticMarkup: StaticMarkupRenderer,
): string {
  const markup = renderToStaticMarkup(element);
  return `${EMAIL_DOCTYPE}${markup.replace(/<!DOCTYPE.*?>/, '')}`;
}

function renderTemplate<P extends EmailPayload>(
  template: RenderableTemplate<P>,
  payload: P,
  context: EmailRendererConfig,
  renderToStaticMarkup: StaticMarkupRenderer,
): RenderedEmail {
  const html = renderHtmlDocument(
    template.render(payload, {
      ...context,
      greetingToken: RECIPIENT_NAME_HTML_TOKEN,
    }),
    renderToStaticMarkup,
  );
  // Plain text is derived from a distinct render carrying the TEXT token so
  // the two bodies stay independently escape-safe. `toPlainText` applies
  // React Email's default selectors (e.g. skipping the hidden preheader).
  const text = toPlainText(
    renderToStaticMarkup(
      template.render(payload, {
        ...context,
        greetingToken: RECIPIENT_NAME_TEXT_TOKEN,
      }),
    ),
  );

  return {
    subject:
      typeof template.subject === 'function'
        ? template.subject(payload, {
            brandDisplayName: context.brandDisplayName,
          })
        : template.subject,
    html,
    text,
  };
}

function renderPayload(
  payload: EmailPayload,
  context: EmailRendererConfig,
  renderToStaticMarkup: StaticMarkupRenderer,
): RenderedEmail {
  switch (payload.template) {
    // Retired with subscription tiers; the event handler acknowledges these
    // before rendering. Kept so the switch stays exhaustive over the schema.
    case 'renewal-receipt':
    case 'payment-failed':
      throw new PermanentEmailError('retired-template', payload.template);
    case 'top-up-receipt':
      return renderTemplate(
        TEMPLATE_REGISTRY['top-up-receipt'],
        payload,
        context,
        renderToStaticMarkup,
      );
    case 'auto-top-up-receipt':
      return renderTemplate(
        TEMPLATE_REGISTRY['auto-top-up-receipt'],
        payload,
        context,
        renderToStaticMarkup,
      );
    case 'top-up-failed':
      return renderTemplate(
        TEMPLATE_REGISTRY['top-up-failed'],
        payload,
        context,
        renderToStaticMarkup,
      );
    case 'work-digest':
      return renderTemplate(
        TEMPLATE_REGISTRY['work-digest'],
        payload,
        context,
        renderToStaticMarkup,
      );
    case 'invite':
      return renderTemplate(
        TEMPLATE_REGISTRY.invite,
        payload,
        context,
        renderToStaticMarkup,
      );
    case 'generic-template':
      return renderTemplate(
        TEMPLATE_REGISTRY['generic-template'],
        payload,
        context,
        renderToStaticMarkup,
      );
  }
}

export interface CreateEmailRendererConfig extends EmailRendererConfig {
  /**
   * Environment marker prepended to every subject (e.g. `[Staging]`), or
   * `null` in production. Kept out of the template context.
   */
  subjectPrefix: string | null;
}

/**
 * Build the concrete {@link EmailRenderer}. The returned renderer produces one
 * {@link RenderedEmail} per event that is byte-identical for every recipient:
 * the only per-recipient element, the greeting, is emitted as the two
 * substitution tokens (`-recipient_name_html-` in `html`,
 * `-recipient_name_text-` in `text`) that the backend SendGrid provider fills
 * per recipient. A recipient name is never placed into the rendered output.
 */
export function createEmailRenderer(
  config: CreateEmailRendererConfig,
): EmailRenderer {
  const { subjectPrefix, ...context } = config;
  return {
    async render(event: EmailSendRequested): Promise<RenderedEmail> {
      const { renderToStaticMarkup } = await import('react-dom/server');
      return applySubjectPrefix(
        renderPayload(event.payload, context, renderToStaticMarkup),
        subjectPrefix,
      );
    },
  };
}
