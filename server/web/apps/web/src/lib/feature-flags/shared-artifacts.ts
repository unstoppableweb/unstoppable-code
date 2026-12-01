import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { prisma } from '@/lib/prisma';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedArtifacts;

/**
 * Shared artifacts for a signed-in person (`canopy-shared-artifacts`,
 * CAN-8016): whether the web core serves them `core.sharedArtifact.*` and
 * whether the upload route takes their bytes. Guests never get it. A context
 * that cannot be built falls back as the flag's own unavailable value does.
 */
export async function isSharedArtifactsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Shared artifacts flag context failed', {
      error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * The flag for a visitor with no usable account (signed out, or a guest),
 * in one anonymous context, as the share page evaluates it before any read.
 * A failed evaluation answers the flag's unavailable value (`false`).
 */
export async function isSharedArtifactsEnabledForAnonymousVisitor(): Promise<boolean> {
  try {
    return (
      (await variation(FLAG.key, {
        kind: 'user',
        key: 'anonymous-shared-artifacts',
        anonymous: true,
      })) === true
    );
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Shared artifacts anonymous flag evaluation failed',
      { error },
    );
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * The flag for a read that rests on a public link alone (signed out, or a
 * signed-in viewer treated as signed out): evaluated in the context of the
 * account that turned the link on, so a viewer with no account still follows
 * the publisher's rollout. With that account gone, the flag's unavailable
 * value (`false`) applies. A local SDK evaluation, not a network call.
 */
export async function isSharedArtifactsEnabledForPublisher(
  publishedByUserId: number | null,
): Promise<boolean> {
  if (publishedByUserId === null)
    return FLAG.launchDarklyEnabledUnavailableValue;
  try {
    const publisher = await loadPublisherFlagUser(publishedByUserId);
    if (publisher === null) return FLAG.launchDarklyEnabledUnavailableValue;
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(publisher),
    );
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Shared artifacts publisher flag context failed',
      { error },
    );
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * The publisher's flag context facts, read directly so this module stays
 * free of the session loader (and its auth dependencies).
 */
async function loadPublisherFlagUser(
  userId: number,
): Promise<BrowserFeatureFlagUser | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      externalId: true,
      email: true,
      name: true,
      role: true,
      status: true,
      isAnonymous: true,
      // personal-org-memberships: authorization -- The flag context names the Personal organization so the context builder can exclude it, as the session loader does.
      organizationUsers: {
        select: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        select: { organizationTeam: { select: { externalId: true } } },
      },
    },
  });
  if (user === null || user.status !== 'ACTIVE' || user.isAnonymous)
    return null;
  const personal = user.organizationUsers.find(
    ({ organization }) => organization.personalOwnerUserId === user.id,
  );
  return {
    id: user.id,
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
    personalOrganizationExternalId: personal?.organization.externalId ?? null,
    organizationExternalIds: user.organizationUsers.map(
      ({ organization }) => organization.externalId,
    ),
    organizationTeamExternalIds: user.organizationTeamUsers.map(
      ({ organizationTeam }) => organizationTeam.externalId,
    ),
  };
}
