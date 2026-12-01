import {
  MAX_EMAIL_URL_LENGTH,
  type LaunchEmailTemplate,
} from '@canopy/email-events';

import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { oauthServerIdentityFor } from '@/lib/oauth-server/issuer';
import type {
  AgentConnectionBrand,
  HostedMcpServer,
} from '@/lib/oauth-server/contract';

const log = loggerFor('external-agents/notices');
const sendTransactionalEmail = makeTransactionalEmailSender({ log });

const SERVER_TITLES = {
  account: 'Account and organizations',
  tasks: 'Tasks',
} as const satisfies Record<HostedMcpServer, string>;

const TEMPLATE_BY_NOTICE = {
  connected: 'external-agent-connected',
  widened: 'external-agent-access-widened',
} as const satisfies Record<ExternalAgentNoticeKind, string>;

export type ExternalAgentNoticeKind = 'connected' | 'widened';

export type SendExternalAgentNoticeInput = {
  kind: ExternalAgentNoticeKind;
  userId: number;
  /** The opaque, public connection ID shown in the account detail route. */
  connectionId: string;
  /** The committed connection revision; each policy change is a new notice. */
  revision: number;
  clientName: string;
  server: HostedMcpServer;
  brand: AgentConnectionBrand;
};

function noticePageUrl(
  brand: AgentConnectionBrand,
  connectionId: string,
): string | null {
  const identity = oauthServerIdentityFor(brand);
  if (identity === null || connectionId.length === 0) return null;

  const pageUrl = new URL(
    `/account/external-agents/${encodeURIComponent(connectionId)}`,
    identity.origin,
  ).toString();
  return pageUrl.length <= MAX_EMAIL_URL_LENGTH ? pageUrl : null;
}

function logSkipped(
  input: SendExternalAgentNoticeInput,
  deliveryStatus: string,
): void {
  log.warn('External agent notice skipped', {
    noticeKind: input.kind,
    server: input.server,
    deliveryStatus,
  });
}

/** Publish a best-effort email after the connection change has committed. */
export async function sendExternalAgentNotice(
  input: SendExternalAgentNoticeInput,
): Promise<void> {
  try {
    const pageUrl = noticePageUrl(input.brand, input.connectionId);
    if (pageUrl === null) {
      logSkipped(input, 'canonical_origin_unavailable');
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: input.userId },
      select: { email: true, name: true },
    });
    if (user === null) {
      logSkipped(input, 'recipient_unavailable');
      return;
    }
    const email = user.email?.trim();
    if (!email) {
      logSkipped(input, 'recipient_unavailable');
      return;
    }
    const name = user.name?.trim();

    const template: LaunchEmailTemplate = 'generic-template';
    await sendTransactionalEmail(
      template,
      [{ email, ...(name ? { name } : {}) }],
      {
        templateKey: TEMPLATE_BY_NOTICE[input.kind],
        templateDataJson: JSON.stringify({
          clientName: input.clientName,
          serverTitle: SERVER_TITLES[input.server],
          pageUrl,
        }),
        businessKey: `${input.connectionId}:${input.revision}`,
      },
    );
  } catch {
    log.warn('External agent notice failed', {
      noticeKind: input.kind,
      server: input.server,
      deliveryStatus: 'failed',
    });
  }
}
