import type { AutoTopUpReceiptPayload } from '@canopy/email-events';

import { formatUsd } from '../formatting';
import type { RenderableTemplate } from '../template-model';
import { EmailLayout } from './layout';

export const autoTopUpReceiptTemplate: RenderableTemplate<AutoTopUpReceiptPayload> =
  {
    subject: (_payload, { brandDisplayName }) =>
      `Your ${brandDisplayName} AI Credits were topped up`,
    render(
      payload,
      { greetingToken, publicBaseUrl, brandDisplayName, logoUrl },
    ) {
      const amount = formatUsd(payload.amountUsd);
      return (
        <EmailLayout
          preview="Auto top up completed"
          greetingToken={greetingToken}
          brandDisplayName={brandDisplayName}
          logoUrl={logoUrl}
          heading="Auto top up completed"
          accent="success"
          paragraphs={[
            `Your balance triggered auto top up. We received your ${amount} payment and added AI Credits to your account.`,
          ]}
          detailRows={[
            { label: 'Amount', value: amount },
            { label: 'Receipt reference', value: payload.paymentIntentId },
          ]}
          ctaLabel="Manage auto top up"
          ctaHref={publicBaseUrl}
        />
      );
    },
  };
