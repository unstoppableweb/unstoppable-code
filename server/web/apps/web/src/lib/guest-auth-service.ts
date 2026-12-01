import { randomUUID } from 'node:crypto';
import {
  generateApiKey,
  hashApiKey,
  toUserApiKeyListItem,
  type UserApiKeyListItem,
} from '@/lib/api-keys';
import type { CanopyAccountResponse } from '@/lib/canopy-account';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildCanopyAccountResponseForApiUser } from '@/lib/canopy-account-response';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { DesktopOAuthServiceError } from '@/lib/desktop-oauth-error';
import {
  GUEST_EMAIL_DOMAIN,
  GUEST_USER_NAME,
  GUEST_USER_ROLE,
  GUEST_USER_STATUS,
} from '@/lib/guest-user-constants';
import { prisma } from '@/lib/prisma';
import { downloadFunnel } from '@/hosted/registry';
import type { Prisma } from '../../generated/client';

export const GUEST_LINK_TICKET_TTL_MS = 10 * 60 * 1000;

export interface MintGuestSessionInput {
  brandId: string;
  clientDeviceId: string;
  clientName?: string | null;
  clientVersion?: string | null;
  clientHostname?: string | null;
  brandDisplayName: string;
  createdIp: string | null;
}

/**
 * Response for the guest-mint route. Extends the desktop account contract with
 * an `isGuest` marker; the raw `token` crosses the wire exactly once here and is
 * never persisted in plaintext.
 */
export interface GuestSessionResponse extends CanopyAccountResponse {
  token: string;
  userApiKey: UserApiKeyListItem;
  isGuest: true;
}

export interface MintGuestLinkTicketInput {
  guestUserId: number;
}

export interface GuestLinkTicketResponse {
  ticket: string;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

/**
 * Run a bind-or-create transaction with a single retry on a unique-constraint
 * violation. Two near-simultaneous first mints for the same brand-new
 * `clientDeviceId` can both observe `existingDevice === null` and both attempt
 * the `GuestDevice` create; the loser hits a P2002 on the `@unique` column.
 * The retry now observes the winner's device row and reuses its guest user
 * instead of surfacing a 500.
 */
export async function withUniqueConstraintRetry<T>(
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return await fn();
    }
    throw error;
  }
}

function normalizeOptionalString(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.slice(0, maxLength);
}

function deriveKeyName(
  clientName: string | null,
  clientHostname: string | null,
  brandDisplayName: string,
): string {
  const prefix = clientName || `${brandDisplayName} Desktop`;
  return clientHostname ? `${prefix} (${clientHostname})` : prefix;
}

function buildGuestApiUser(
  user: {
    id: number;
    externalId: string;
    name: string;
    email: string;
    role: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
  },
  apiKeyId: number,
): CurrentCanopyApiUser {
  return {
    apiKeyId,
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    apiKeySource: 'GUEST',
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    image: null,
    role: user.role,
    status: GUEST_USER_STATUS,
    isAnonymous: true,
    isServiceAccount: false,
    organizationIds: [],
    organizationTeamIds: [],
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
  };
}

/**
 * Mint (or idempotently reuse) a guest session for a stable desktop device.
 *
 * In one transaction: upsert the `GuestDevice` by `clientDeviceId` — reusing the
 * bound user when it is still an ACTIVE anonymous guest, otherwise creating a
 * fresh guest `User` (`isAnonymous = true`) and (re)binding the device — then
 * mint a `UserApiKey { source: GUEST }`. The account response is built with the
 * guest capability trim so downstream feature gates enforce guardrails.
 */
export async function mintGuestSession(
  input: MintGuestSessionInput,
): Promise<GuestSessionResponse> {
  // Closed sign-up refuses guests outright, reuse included: a guest is an
  // account no invite admitted (CAN-7959).
  if (isSignUpClosed()) {
    throw new DesktopOAuthServiceError(
      403,
      'Sign-up is closed',
      'sign_up_closed',
    );
  }

  // `GuestDevice.clientDeviceId` is `@unique`, so silently truncating an
  // overlong id (as `normalizeOptionalString` does) could map two distinct long
  // ids onto the same first-256 chars and bind the wrong device to an existing
  // guest. Reject overlong ids instead of slicing.
  const clientDeviceId = input.clientDeviceId.trim();
  if (!clientDeviceId) {
    throw new DesktopOAuthServiceError(
      400,
      'Client device id is required',
      'client_device_id_required',
    );
  }
  if (clientDeviceId.length > 256) {
    throw new DesktopOAuthServiceError(
      400,
      'Client device id is too long',
      'client_device_id_too_long',
    );
  }
  const clientName = normalizeOptionalString(input.clientName, 256);
  const clientHostname = normalizeOptionalString(input.clientHostname, 256);
  const name = deriveKeyName(
    clientName,
    clientHostname,
    input.brandDisplayName,
  );
  const token = generateApiKey();

  const { user, userApiKey, shouldAnnounceInstall } =
    await withUniqueConstraintRetry(() =>
      prisma.$transaction(async (tx) => {
        // The guest user/device binding is disposable during account merge, so
        // claim the stable device id independently. `skipDuplicates` makes two
        // concurrent first mints elect exactly one announcer without turning
        // the expected race into a transaction retry.
        const installClaim = await tx.desktopInstallClaim.createMany({
          data: { clientDeviceId },
          skipDuplicates: true,
        });
        const existingDevice = await tx.guestDevice.findUnique({
          where: { clientDeviceId },
          include: { user: true },
        });

        let guestUser: {
          id: number;
          externalId: string;
          name: string;
          email: string;
          role: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
        };
        if (
          existingDevice &&
          existingDevice.user.isAnonymous &&
          existingDevice.user.status === 'ACTIVE'
        ) {
          guestUser = existingDevice.user;
        } else {
          const created = await tx.user.create({
            data: {
              name: GUEST_USER_NAME,
              email: `guest+${randomUUID()}@${GUEST_EMAIL_DOMAIN}`,
              emailVerified: false,
              role: GUEST_USER_ROLE,
              status: GUEST_USER_STATUS,
              isAnonymous: true,
            },
          });
          if (existingDevice) {
            // Device was bound to a user that is no longer a valid guest; re-point it.
            await tx.guestDevice.update({
              where: { clientDeviceId },
              data: { userId: created.id },
            });
          } else {
            await tx.guestDevice.create({
              data: { clientDeviceId, userId: created.id },
            });
          }
          guestUser = created;
        }

        const createdKey = await tx.userApiKey.create({
          data: {
            name,
            tokenHash: hashApiKey(token),
            source: 'GUEST',
            createdIp: input.createdIp,
            userId: guestUser.id,
          },
        });

        return {
          user: guestUser,
          userApiKey: createdKey,
          shouldAnnounceInstall: installClaim.count === 1,
        };
      }),
    );

  // A device's first durable install claim is the feed's desktop-install signal
  // — NOT a signup. The disposable guest user can be deleted during account
  // merge and re-created later, but the claim survives that lifecycle. A guest
  // is minted silently before the user can sign in, so announcing it as a signup
  // both double-counted real signups and reported existing account holders as
  // brand-new anonymous users. The synthetic
  // `guest+<uuid>@guest.canopy.invalid` address is deliberately not reported:
  // it is a placeholder for a non-null unique column, not a contactable
  // address.
  //
  // Fires after the transaction commits and only for a newly claimed install.
  // The deployment's funnel port never rejects and is not awaited, so the
  // guest mint cannot be broken or delayed by the feed.
  if (shouldAnnounceInstall) {
    void downloadFunnel.onDesktopGuestInstall({
      brandId: input.brandId,
      userId: user.id,
      externalId: user.externalId,
    });
  }

  const accountResponse = await buildCanopyAccountResponseForApiUser(
    buildGuestApiUser(user, userApiKey.id),
    { isGuest: true },
  );

  return {
    token,
    userApiKey: toUserApiKeyListItem(userApiKey),
    ...accountResponse,
    isGuest: true,
  };
}

/**
 * Mint a single-use, short-TTL link ticket bound to the guest user resolved from
 * the caller's guest bearer. Returns the raw ticket exactly once; only its hash
 * is stored.
 */
export async function mintGuestLinkTicket(
  input: MintGuestLinkTicketInput,
): Promise<GuestLinkTicketResponse> {
  const ticket = generateApiKey();
  const expiresAt = new Date(Date.now() + GUEST_LINK_TICKET_TTL_MS);
  await prisma.guestLinkTicket.create({
    data: {
      ticketHash: hashApiKey(ticket),
      expiresAt,
      userId: input.guestUserId,
    },
  });
  return { ticket };
}

/**
 * Atomically consume a guest-link ticket. Returns the guest user id on success,
 * or `null` when the ticket is missing, already consumed, or expired — callers
 * fail open (sign-in proceeds with no merge).
 */
export async function consumeGuestLinkTicket(
  rawTicket: string,
  tx: Prisma.TransactionClient = prisma,
): Promise<number | null> {
  const trimmed = rawTicket.trim();
  if (!trimmed) {
    return null;
  }
  const ticketHash = hashApiKey(trimmed);
  const now = new Date();
  const consumed = await tx.guestLinkTicket.updateMany({
    where: {
      ticketHash,
      consumedAt: null,
      expiresAt: { gt: now },
    },
    data: { consumedAt: now },
  });
  if (consumed.count !== 1) {
    return null;
  }
  const row = await tx.guestLinkTicket.findUnique({
    where: { ticketHash },
    select: { userId: true },
  });
  return row?.userId ?? null;
}
