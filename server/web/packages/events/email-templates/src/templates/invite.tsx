import type { InvitePayload } from '@canopy/email-events';
import { Text } from '@react-email/components';
import type { CSSProperties } from 'react';

import { formatPeriodDate } from '../formatting';
import { collapseHeaderText, ellipsize } from '../header-text';
import { resolveRoleLabel } from '../role-label';
import type { RenderableTemplate } from '../template-model';
import { EmailLayout, type DetailRow } from './layout';

const MAX_SUBJECT_LENGTH = 120;

const personalMessageStyle: CSSProperties = {
  fontSize: '16px',
  lineHeight: '24px',
  margin: '0 0 16px',
  whiteSpace: 'pre-wrap',
};

function organizationInviteName(payload: InvitePayload): string | null {
  if (payload.kind !== 'organization-member') return null;
  const name = collapseHeaderText(payload.organizationName ?? '');
  return name.length > 0 ? name : null;
}

const SUBJECT_PREFIX = "You're invited to join ";

/**
 * The organization subject deliberately omits the brand: the From name already
 * identifies the sender in every inbox that shows this subject beside it, so
 * repeating it only spent subject budget the organization name needs. The
 * budget is therefore the fixed prefix alone and cannot be influenced by the
 * injected brand — an over-long brand previously drove it negative and
 * `ellipsize` blanked the organization name outright.
 *
 * The brand remains the only available noun for a non-organization invite, so
 * that fallback still carries it.
 */
function inviteSubject(
  payload: InvitePayload,
  brandDisplayName: string,
): string {
  const organizationName = organizationInviteName(payload);
  if (organizationName === null) {
    return `${SUBJECT_PREFIX}${brandDisplayName}`;
  }
  const boundedName = ellipsize(
    organizationName,
    MAX_SUBJECT_LENGTH - SUBJECT_PREFIX.length,
  );
  return `${SUBJECT_PREFIX}${boundedName}`;
}

function invitationParagraph(
  payload: InvitePayload,
  brandDisplayName: string,
): string {
  const organizationName = organizationInviteName(payload);
  if (organizationName === null) {
    return `You've been invited to join ${brandDisplayName}.`;
  }
  return payload.senderName
    ? `${payload.senderName} invited you to join ${payload.organizationName}.`
    : `You've been invited to join ${payload.organizationName}.`;
}

export const inviteTemplate: RenderableTemplate<InvitePayload> = {
  subject: (payload, { brandDisplayName }) =>
    inviteSubject(payload, brandDisplayName),
  render(payload, { greetingToken, brandDisplayName, logoUrl }) {
    const organizationName = organizationInviteName(payload);
    const detailRows: DetailRow[] = [];
    if (organizationName !== null) {
      detailRows.push({
        label: 'Organization',
        value: payload.organizationName ?? organizationName,
      });
      if (payload.groupName) {
        detailRows.push({ label: 'Team', value: payload.groupName });
      }
      const roleLabel = resolveRoleLabel(payload.role);
      if (roleLabel !== null) {
        detailRows.push({ label: 'Role', value: roleLabel });
      }
      if (payload.expiresAt) {
        detailRows.push({
          label: 'Expires',
          value: formatPeriodDate(payload.expiresAt),
        });
      }
    }

    const footer = organizationName
      ? `You received this email because someone invited you to join ${payload.organizationName}. If you weren't expecting this, you can ignore it.`
      : `You received this email because someone invited you to join ${brandDisplayName}. If you weren't expecting this, you can ignore it.`;
    return (
      <EmailLayout
        preview="You're invited"
        greetingToken={greetingToken}
        brandDisplayName={brandDisplayName}
        logoUrl={logoUrl}
        heading="You're invited"
        paragraphs={[invitationParagraph(payload, brandDisplayName)]}
        content={
          payload.personalMessage ? (
            <Text style={personalMessageStyle}>{payload.personalMessage}</Text>
          ) : undefined
        }
        detailRows={detailRows}
        ctaLabel="Accept invitation"
        ctaHref={payload.inviteUrl}
        footer={footer}
      />
    );
  },
};
