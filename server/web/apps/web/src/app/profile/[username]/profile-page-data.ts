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

/**
 * Request-deduped public profile read. `page.tsx` and `generateMetadata` both
 * resolve the same username in one render pass, so wrap the service in React
 * `cache()` to collapse the duplicate DB + telemetry work into a single call.
 */
const loadPublicProfilePageData = cache(getPublicProfilePageData);

export async function loadPublicProfile(
  rawUsername: string,
): Promise<PublicProfileResponse | null> {
  return (await loadPublicProfilePageData(rawUsername))?.profile ?? null;
}

/**
 * Everything the profile owner shares publicly, across all seven reusable
 * types. `PublicProfileResponse.sharedItems` still carries only skills and
 * pipelines, so the page reads the full list beside it, from the same read.
 * Published items are discoverable independently of signed-in feature rollout
 * flags. Resolves `null` for an unknown or unpublished profile.
 */
export async function loadPublicProfileSharedItems(
  rawUsername: string,
): Promise<PublicProfileReusableSharedItem[] | null> {
  return (await loadPublicProfilePageData(rawUsername))?.sharedItems ?? null;
}

async function resolveProfileCtaVariant(): Promise<ProfileCtaVariant> {
  // Shared with `PublicPageShell`, so the CTA and the surrounding
  // header/footer chrome cannot disagree about who the viewer is, and the two
  // callers collapse to a single session read per render pass. That resolver
  // already fails soft to `null` (render as signed out) on an auth error.
  const session = await resolveViewerSession();

  if (session?.user.status !== 'ACTIVE') {
    return 'download';
  }

  const status = await getPublicProfileStatusForEmail(session.user.email);
  return status?.enabled === true ? 'none' : 'enable-profile';
}

/**
 * Viewer-state resolver for the profile page CTA.
 *
 * Reuses the shared `resolveViewerSession`, so on the common path it costs no
 * session read of its own beyond the one the shell already performs.
 *
 * Contains failures of the profile-status read specifically: the CTA is a
 * decorative conversion band awaited inside the page's top-level `Promise.all`,
 * so a DB blip here must not reject the whole render. Session-read failures are
 * handled one level down in `resolveViewerSession` (which degrades to a signed
 * out viewer for every consumer, not just this one) — guarding them here would
 * be ineffective anyway, since `cache()` replays a memoized rejection to the
 * shell regardless of what this catch does.
 */
export const loadProfileCtaVariant: () => Promise<ProfileCtaVariant> = cache(
  async (): Promise<ProfileCtaVariant> => {
    try {
      return await resolveProfileCtaVariant();
    } catch (error) {
      // Next control-flow signals are thrown by design for the framework.
      unstable_rethrow(error);
      log.warn('Failed to resolve profile CTA variant; suppressing the band', {
        error,
      });
      return 'none';
    }
  },
);
