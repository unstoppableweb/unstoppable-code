import type { GenericTemplatePayload } from '@canopy/email-events';
import { Link, Text } from '@react-email/components';
import { Fragment, type ReactNode } from 'react';

import {
  resolveGenericTemplateView,
  type GenericTemplateSteps,
  type GenericTemplateView,
} from '../generic-templates';
import type { RenderableTemplate } from '../template-model';
import { EmailLayout, EMAIL_PALETTE } from './layout';

function renderFooter(view: GenericTemplateView): ReactNode {
  if (view.footerLinks === undefined || view.footerLinks.length === 0) {
    return view.footer;
  }
  return (
    <>
      {view.footer}
      {view.footerLinks.map((link) => (
        <Fragment key={link.label}>
          {' '}
          <Link href={link.href} style={{ color: EMAIL_PALETTE.cta }}>
            {link.label}
          </Link>
          .
        </Fragment>
      ))}
    </>
  );
}

const stepTextStyle = {
  color: EMAIL_PALETTE.primaryText,
  fontSize: '16px',
  lineHeight: '24px',
  margin: '0 0 8px',
};

function renderSteps(steps: GenericTemplateSteps): ReactNode {
  return (
    <>
      <Text style={stepTextStyle}>{steps.lead}</Text>
      {steps.items.map((item, index) => (
        <Text key={item} style={stepTextStyle}>
          {`${String(index + 1)}. ${item}`}
        </Text>
      ))}
      {steps.note === undefined ? null : (
        <Text style={{ ...stepTextStyle, margin: '16px 0 24px' }}>
          {steps.note}
        </Text>
      )}
    </>
  );
}

export const genericTemplate: RenderableTemplate<GenericTemplatePayload> = {
  subject: (payload, context) =>
    resolveGenericTemplateView(payload, {
      brandDisplayName: context.brandDisplayName,
      publicBaseUrl: '',
    }).subject,
  render(payload, context) {
    const view = resolveGenericTemplateView(payload, context);
    return (
      <EmailLayout
        preview={view.preview}
        greetingToken={view.nameless ? 'there' : context.greetingToken}
        brandDisplayName={context.brandDisplayName}
        logoUrl={context.logoUrl}
        heading={view.heading}
        accent={view.accent}
        paragraphs={view.paragraphs}
        detailRows={view.detailRows}
        ctaLabel={view.ctaLabel}
        ctaHref={view.ctaHref}
        content={
          view.code ? (
            <Text
              style={{
                fontFamily: 'monospace',
                fontSize: '32px',
                fontWeight: 700,
                letterSpacing: '6px',
                textAlign: 'center',
              }}
            >
              {view.code}
            </Text>
          ) : undefined
        }
        afterCta={
          view.steps === undefined ? undefined : renderSteps(view.steps)
        }
        footer={renderFooter(view)}
      />
    );
  },
};
