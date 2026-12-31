import { canViewOrgTranscripts } from '@canopy/protocol/settings/organization-permissions';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const log = loggerFor('org-transcripts/email');
const send = makeTransactionalEmailSender({ log });

export type ExportEmailKind = 'ready' | 'failed';

const TEMPLATE_KEYS: Record<ExportEmailKind, string> = {
  ready: 'organization-transcript-export-ready',
  failed: 'organization-transcript-export-failed',
};

function displayDate(value: Date): string {
  return value.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export async function sendOrgTranscriptExportEmail(input: {
  kind: ExportEmailKind;
  exportExternalId: string;
  organizationId: number;
  requestedByUserId: number | null;
  sessionCount: number;
  expiresAt: Date | null;
}): Promise<'sent' | 'skipped'> {
  if (input.requestedByUserId === null) return 'skipped';
  const membership = await prisma.organizationUser.findFirst({
    where: {
      organizationId: input.organizationId,
      userId: input.requestedByUserId,
      organization: { deletedAt: null },
    },
    select: {
      role: true,
      user: { select: { email: true, name: true } },
      organization: { select: { name: true, externalId: true } },
    },
  });
  if (membership === null || !canViewOrgTranscripts(membership.role)) {
    return 'skipped';
  }
  const firstName = membership.user.name?.trim().split(/\s+/)[0] || undefined;
  await send(
    'generic-template',
    [{ email: membership.user.email, name: firstName }],
    {
      templateKey: TEMPLATE_KEYS[input.kind],
      templateDataJson: JSON.stringify({
        organizationName: membership.organization.name,
        sessionCount: input.sessionCount,
        availableUntil:
          input.kind === 'ready' && input.expiresAt !== null
            ? displayDate(input.expiresAt)
            : null,
        transcriptsPath: `/organization/${membership.organization.externalId}/transcripts/exports`,
      }),
      businessKey: `organization-transcript-export:${input.exportExternalId}:${input.kind}`,
    },
  );
  return 'sent';
}
