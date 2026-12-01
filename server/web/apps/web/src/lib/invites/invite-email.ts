import {
  MAX_RECIPIENT_NAME_LENGTH,
  type InvitePayload,
} from '@canopy/email-events';
import type { NextRequest } from 'next/server';

import { submitEmailEvent } from '@/lib/email/email-transport-composition';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';
import {
  getRequestOriginFromHeaders,
  resolveTrustedOrigin,
} from '@/lib/request-origin';

const log = loggerFor('invites/email');

export interface InviteEmailContentInput {
  kind: string;
  inviteCode: string;
  invitedEmail: string;
  senderName: string | null;
  organizationName: string | null;
  groupName: string | null;
  role: string | null;
  planName: string | null;
  personalMessage: string | null;
  expiresAt: string | null;
}

export interface SendInviteEmailInput extends InviteEmailContentInput {
  request: NextRequest;
}

/**
 * Every name-shaped field on the invite contract is capped at
 * `MAX_RECIPIENT_NAME_LENGTH`, while the team service accepts organization and
 * sub-team names up to 256 characters. An unbounded value fails the payload
 * parse inside the sender, which swallows it as `invalid_event` — the whole
 * email disappears while the admin UI should report it as not queued.
 */
function boundedName(name: string | null): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  const truncated = trimmed.slice(0, MAX_RECIPIENT_NAME_LENGTH).trim();
  return truncated.length > 0 ? truncated : null;
}

async function sendInviteEmailAtOrigin(
  input: InviteEmailContentInput,
  originUrl: URL,
): Promise<boolean> {
  const origin = resolveTrustedOrigin(originUrl.origin);
  if (origin === null) {
    log.warn('Invite email publish skipped: untrusted origin', {
      originHostname: originUrl.hostname,
    });
    return false;
  }
  let emailQueued = false;
  const send = makeTransactionalEmailSender({
    log,
    submit: async (event) => {
      const result = await submitEmailEvent(event);
      emailQueued = result.status === 'accepted';
      return result;
    },
  });
  const payload: Omit<InvitePayload, 'template'> = {
    kind: input.kind,
    inviteCode: input.inviteCode,
    inviteUrl: `${origin}/invite/${encodeURIComponent(input.inviteCode)}`,
    senderName: boundedName(input.senderName),
    organizationName: boundedName(input.organizationName),
    groupName: boundedName(input.groupName),
    role: input.role,
    planName: boundedName(input.planName),
    personalMessage: input.personalMessage,
    expiresAt: input.expiresAt,
  };
  await send('invite', [{ email: input.invitedEmail }], payload);
  return emailQueued;
}

/** Resolve and retain only trusted request origins. */
export function resolveInviteEmailDeliveryOrigin(
  request: NextRequest,
): string | null {
  return resolveTrustedOrigin(getRequestOriginFromHeaders(request).origin);
}

/** Publish a generic invite email on the validated origin used by the inviter. */
export async function sendInviteEmail(
  input: SendInviteEmailInput,
): Promise<boolean> {
  return sendInviteEmailAtOrigin(
    input,
    getRequestOriginFromHeaders(input.request),
  );
}

/** Publish deferred delivery on the validated origin persisted with the invite. */
export async function sendInviteEmailFromOrigin(
  input: InviteEmailContentInput,
  origin: string,
): Promise<boolean> {
  try {
    return await sendInviteEmailAtOrigin(input, new URL(origin));
  } catch (error) {
    log.warn('Invite email publish skipped: stored origin is invalid', {
      error,
    });
    return false;
  }
}
