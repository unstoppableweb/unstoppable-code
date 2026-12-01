/**
 * Whether an invite can still admit a given person (CAN-7959).
 *
 * One rule for both places that ask: `redeemInvite` before it activates a
 * PENDING account, and the closed sign-up gate before an account is created.
 * Sharing it means the gate never admits an account that redemption would then
 * refuse.
 */

import { isValidInviteCode } from '@/lib/invite-code';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { prisma } from '@/lib/prisma';

export interface InviteUsabilityFields {
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'DECLINED';
  expiresAt: Date;
  invitedEmail: string | null;
}

/**
 * `wrong-email` comes first, matching redemption's order: a bound invite tells
 * a mismatched address nothing about its state.
 */
export type InviteUsability = 'usable' | 'wrong-email' | 'unusable';

/**
 * ACTIVE, unexpired and, when bound, bound to one of `addresses` (lowercased).
 * Invites are single-use, so ACTIVE is the "uses remaining" check: the first
 * redemption moves it to REDEEMED.
 */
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

/**
 * Whether `code` names an invite usable by `email`, for a person who has no
 * account yet. The address is compared after the same trim-and-lowercase
 * normalization sign-up applies to the typed address
 * (`normalizeEmailAddress`, used by `lib/auth/email-identity.ts`), so the
 * check needs no lookup by address.
 */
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
