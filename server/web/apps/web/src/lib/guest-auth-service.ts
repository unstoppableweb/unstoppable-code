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

export async function mintGuestSession(
  input: MintGuestSessionInput,
): Promise<GuestSessionResponse> {
  if (isSignUpClosed()) {
    throw new DesktopOAuthServiceError(
      403,
      'Sign-up is closed',
      'sign_up_closed',
    );
  }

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
