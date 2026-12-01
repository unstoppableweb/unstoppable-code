import type { TopUpReceiptPayload } from '@canopy/email-events';

import { formatUsd } from '../formatting';
import type { RenderableTemplate } from '../template-model';
import { EmailLayout } from './layout';

export const topUpReceiptTemplate: RenderableTemplate<TopUpReceiptPayload> = {
  subject: (_payload, { brandDisplayName }) =>
    `Your ${brandDisplayName} AI Credits are ready`,
  render(payload, { greetingToken, publicBaseUrl, brandDisplayName, logoUrl }) {
    const amount = formatUsd(payload.amountUsd);
    return (
      <EmailLayout
        preview="Your AI Credits are ready"
        greetingToken={greetingToken}
        brandDisplayName={brandDisplayName}
        logoUrl={logoUrl}
        heading="AI Credits added"
        accent="success"
        paragraphs={[
          `We received your ${amount} payment and added the purchased AI Credits to your account.`,
        ]}
        detailRows={[
          { label: 'Amount', value: amount },
          { label: 'Receipt reference', value: payload.paymentIntentId },
        ]}
        ctaLabel="View AI Credits"
        ctaHref={publicBaseUrl}
      />
    );
  },
};
