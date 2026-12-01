import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { variation } from './server';

const DIGESTS_FLAG = CLIENT_FEATURE_FLAGS.canopyDigestsEnabled;

/**
 * The closed set of LaunchDarkly context keys this flag may be evaluated with.
 *
 * Two separate reasons this is a union of constants rather than `string`:
 *
 * 1. **Capability tokens must never reach LaunchDarkly.** `Digest.shareSlug` is
 *    the bearer capability for the complete anonymous report — anyone holding
 *    it can read org contributor names and per-person spend. LaunchDarkly's SDK
 *    transmits and retains evaluation-event context keys, so passing a slug (or
 *    any other secret) as a context key exports that capability to a
 *    third-party system. A closed union makes that a type error rather than a
 *    convention.
 *
 * 2. **Per-entity keys grow LD context cardinality without bound** — one
 *    context per digest and per share-page view. A fixed surface list is
 *    bounded.
 *
 * KNOWN LIMITATION: these are still 13 *distinct* keys, so under a percentage
 * rollout each surface buckets independently — `digest-fanout` can be on while
 * `digest-list` is off, i.e. a digest generated and emailed but invisible in
 * the UI. Collapsing to one key plus a `surface` custom attribute would fix
 * that, but it changes how the flag is targeted and must land together with the
 * LaunchDarkly-side rule change or the flag stops matching mid-rollout. Until
 * then, roll this flag out as a boolean on/off rather than a percentage.
 *
 * Because of that independent bucketing, a *destination* must evaluate the same
 * key as the *navigation* that reaches it. `digest-page` used to exist here as a
 * page-only key that no tab strip and no API route ever evaluated, which meant
 * every digest page could bucket away from its own entry point. It was removed
 * rather than kept-but-unused so it cannot be reached for again;
 * `requireDigestPageViewer` now takes the surface as a required argument.
 *
 * Adding a surface here is deliberate: prefer reusing an existing key over
 * minting a near-duplicate, so the flag stays consistent across the generation,
 * delivery, UI, and share paths.
 */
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
  // Test-only reachability seam, paired so neither variable can accidentally
  // enable the feature on its own. The portal harness has no LaunchDarkly
  // connection and both production defaults deliberately fail closed.
  //
  // Gated on NODE_ENV as well, so this cannot become a kill-switch bypass in a
  // deployed environment. Two env vars are a weak lock: this feature's own Helm
  // values are exactly the kind of file where a stray `CANOPY_PORTAL_E2E`
  // could be pasted, and the failure mode is silent — generation, delivery, and
  // every share surface turn on while `canopy-digests-enabled` still reads
  // false.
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
