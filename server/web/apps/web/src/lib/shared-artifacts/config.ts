import { readBooleanSetting } from '@/lib/config/env';

/**
 * The shared artifact kill switches (CAN-8016, docs/shared-artifacts.md).
 * Each reads the environment on every call and accepts every true value the
 * env schema validates (`1`, `true`, `yes`, `on`, any case), so a value that
 * passes `web:env:check` never leaves a switch silently off. Flipping one is a
 * Helm values rollout with no image build. The release flag
 * `canopy-shared-artifacts` is the lever that needs no rollout at all.
 */

/**
 * Stops new publication: `stage`, the upload route, `commit` and
 * `republish` answer `publicationDisabled`. Reads, audience changes, unshare
 * and takedown keep working, so closing publication strands nothing.
 */
export function isSharedArtifactPublicationDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED');
}

/**
 * Pauses every public link: `publicSharingAllowed` reads false, so effective
 * public access ends without clearing any artifact's `public.enabled`.
 */
export function isSharedArtifactPublicLinksDisabled(): boolean {
  return readBooleanSetting('CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED');
}
