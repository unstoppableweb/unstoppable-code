import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { variation } from './server';

const DIGESTS_FLAG = CLIENT_FEATURE_FLAGS.canopyDigestsEnabled;

export const DIGEST_FLAG_SURFACES = [
  'digest-backend',
  'digest-fanout',
  'digest-generate',
  'digest-list',
  'digest-detail',
  'digest-detail-share',
  'digest-preferences',
  'digest-share-page',
  'desktop-digest-preferences',
  'org-digest-list',
  'org-digest-detail',
  'org-digest-detail-share',
  'org-digest-preferences',
] as const;

export type DigestFlagSurface = (typeof DIGEST_FLAG_SURFACES)[number];

export async function isDigestsEnabled(
  contextKey: DigestFlagSurface = 'digest-backend',
): Promise<boolean> {
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_DIGESTS === '1'
  ) {
    return true;
  }
  return variation(DIGESTS_FLAG.key, {
    kind: 'user',
    key: contextKey,
    anonymous: true,
  });
}
