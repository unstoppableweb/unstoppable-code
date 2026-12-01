import 'server-only';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { readViewerSession } from '@/lib/account/viewer-session';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
} from './context';
import { variation } from './server';

/** Authenticate targeting facts; never accept a caller-supplied user or flag value. */
export async function isReleaseNotesEnabledForRequest(
  request: Request,
): Promise<boolean> {
  try {
    const key = CLIENT_FEATURE_FLAGS.canopySharedReleaseNotesEnabled.key;
    if (request.headers.has('authorization')) {
      const result = await getCurrentCanopyApiUser(request);
      return (
        result.ok &&
        (await variation(key, buildApiUserFeatureFlagContext(result.user)))
      );
    }
    const session = await readViewerSession(request.headers);
    if (session) {
      return (
        session.user.status === 'ACTIVE' &&
        (await variation(
          key,
          await buildBrowserUserFeatureFlagContext(session.user),
        ))
      );
    }
    return await isReleaseNotesEnabledForAnonymousVisitor();
  } catch {
    // Auth/context failures must not fall back to another visitor's verdict.
    return false;
  }
}

/** Public discovery uses the same anonymous verdict as an unsigned read. */
export async function isReleaseNotesEnabledForAnonymousVisitor(): Promise<boolean> {
  try {
    return await variation(
      CLIENT_FEATURE_FLAGS.canopySharedReleaseNotesEnabled.key,
      {
        kind: 'user',
        key: 'anonymous-release-notes',
        anonymous: true,
      },
    );
  } catch {
    return false;
  }
}
