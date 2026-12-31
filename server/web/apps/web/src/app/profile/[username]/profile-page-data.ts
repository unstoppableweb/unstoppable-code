import { cache } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { resolveViewerSession } from '@/lib/account/viewer-session';
import { loggerFor } from '@/lib/logger';
import { getPublicProfilePageData } from '@/lib/profile/public-profile-service';
import { getPublicProfileStatusForEmail } from '@/lib/profile/public-profile-settings-service';
import type { ProfileCtaVariant } from '@/lib/profile/profile-cta-variant';
import type {
  PublicProfileResponse,
  PublicProfileReusableSharedItem,
} from '@canopy/protocol/profile';

const log = loggerFor('profile-page-data');

export type { ProfileCtaVariant };

const loadPublicProfilePageData = cache(getPublicProfilePageData);

export async function loadPublicProfile(
  rawUsername: string,
): Promise<PublicProfileResponse | null> {
  return (await loadPublicProfilePageData(rawUsername))?.profile ?? null;
}

export async function loadPublicProfileSharedItems(
  rawUsername: string,
): Promise<PublicProfileReusableSharedItem[] | null> {
  return (await loadPublicProfilePageData(rawUsername))?.sharedItems ?? null;
}

async function resolveProfileCtaVariant(): Promise<ProfileCtaVariant> {
  const session = await resolveViewerSession();

  if (session?.user.status !== 'ACTIVE') {
    return 'download';
  }

  const status = await getPublicProfileStatusForEmail(session.user.email);
  return status?.enabled === true ? 'none' : 'enable-profile';
}

export const loadProfileCtaVariant: () => Promise<ProfileCtaVariant> = cache(
  async (): Promise<ProfileCtaVariant> => {
    try {
      return await resolveProfileCtaVariant();
    } catch (error) {
      unstable_rethrow(error);
      log.warn('Failed to resolve profile CTA variant; suppressing the band', {
        error,
      });
      return 'none';
    }
  },
);
