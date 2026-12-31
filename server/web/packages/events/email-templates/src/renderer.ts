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

export interface EmailRendererConfig {
  brandDisplayName: string;
  publicBaseUrl: string;
  logoUrl?: string | undefined;
}

type StaticMarkupRenderer = (element: ReactElement) => string;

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
  subjectPrefix: string | null;
}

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
