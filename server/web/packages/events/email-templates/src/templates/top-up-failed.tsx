import type { TopUpFailedPayload } from '@canopy/email-events';

import { formatUsd } from '../formatting';
import { mapFailureReason } from '../failure-reason';
import type { RenderableTemplate } from '../template-model';
import { EmailLayout, type DetailRow } from './layout';

export const topUpFailedTemplate: RenderableTemplate<TopUpFailedPayload> = {
  subject: (_payload, { brandDisplayName }) =>
    `Your ${brandDisplayName} AI credit purchase failed`,
  render(payload, { greetingToken, publicBaseUrl, brandDisplayName, logoUrl }) {
    const amount = formatUsd(payload.amountUsd);
    const detailRows: DetailRow[] = [{ label: 'Amount', value: amount }];
    // The reason is nullable here; only render a (safe-mapped) reason row when
    // one is present, so a null reason is omitted rather than asserting a cause.
    if (payload.reason !== null) {
      detailRows.push({
        label: 'Reason',
        value: mapFailureReason(payload.reason),
      });
    }
    return (
      <EmailLayout
        preview="We couldn’t add AI Credits"
        greetingToken={greetingToken}
        brandDisplayName={brandDisplayName}
        logoUrl={logoUrl}
        heading="We couldn’t add AI Credits"
        accent="error"
        paragraphs={[
          `We couldn’t complete your ${amount} AI credit purchase. No credits were added.`,
        ]}
        detailRows={detailRows}
        ctaLabel="Review billing and try again"
        ctaHref={publicBaseUrl}
      />
    );
  },
};
