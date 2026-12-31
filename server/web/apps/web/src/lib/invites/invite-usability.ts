import { isValidInviteCode } from '@/lib/invite-code';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { prisma } from '@/lib/prisma';

export interface InviteUsabilityFields {
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'DECLINED';
  expiresAt: Date;
  invitedEmail: string | null;
}

export type InviteUsability = 'usable' | 'wrong-email' | 'unusable';

export function inviteUsability(
  invite: InviteUsabilityFields,
  addresses: ReadonlySet<string>,
  now: Date = new Date(),
): InviteUsability {
  if (
    invite.invitedEmail !== null &&
    !addresses.has(invite.invitedEmail.toLowerCase())
  ) {
    return 'wrong-email';
  }
  if (
    invite.status !== 'ACTIVE' ||
    invite.expiresAt.getTime() <= now.getTime()
  ) {
    return 'unusable';
  }
  return 'usable';
}

export async function isInviteUsableForNewAccount(
  code: unknown,
  email: unknown,
): Promise<boolean> {
  if (!isValidInviteCode(code)) return false;
  const address = normalizeEmailAddress(email);
  if (!address) return false;
  const invite = await prisma.userInvite.findUnique({
    where: { code },
    select: { status: true, expiresAt: true, invitedEmail: true },
  });
  return (
    invite !== null && inviteUsability(invite, new Set([address])) === 'usable'
  );
}
