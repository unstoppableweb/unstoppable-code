import { validateRemoteControlCatalogParam } from './plugin-detail-params';

/**
 * Route-param parsing for the portal skill detail route
 * (`/portal/plugins/skills/[skillId]`, PR 6 of
 * docs/planning/2026-08-27-portal-plugins-section/design.md).
 *
 * The single `[skillId]` segment carries the desktop's composite
 * `sourceId/name` skill key (the `skillKey` convention of the desktop Skills
 * tab). Next's App Router supplies the param as the RAW, still
 * percent-encoded URL segment (verified empirically against Next 16.1.6 in
 * dev and prod — see `plugin-detail-params`): `skillDetailPath` builds
 * `encodeURIComponent('sourceId/name')` and the param arrives exactly that
 * way, e.g. `github%3Aunstoppabledomains%3Aburrow%2Fburrow-cli`. The value
 * is split on the separator in either spelling (`%2F` for the raw arrival,
 * `/` in case a future router version decodes it), and each half is then
 * independently percent-decoded and validated as a plain catalog identifier
 * by `validateRemoteControlCatalogParam` (the desktop's `requirePlainId` caps EACH
 * identifier at 512 characters, not their concatenation). The DECODED
 * halves are returned — real source ids contain colons
 * (`github:owner:repo`, `builtin:app`) that must reach the
 * `portal.skills.read` payload decoded, and both halves must be plain
 * identifiers without path separators, so anything other than exactly two
 * valid segments is rejected.
 */

export interface RemoteControlSkillIdParts {
  sourceId: string;
  skillName: string;
}

export function parseRemoteControlSkillIdParam(
  value: string,
): RemoteControlSkillIdParts | null {
  // Split BEFORE decoding: in the raw param the only `%2F` sequences are the
  // encoded separator (a literal `%2F` inside an id half would arrive
  // double-encoded as `%252F`, which this split does not match).
  const segments = value.split(/\/|%2F/i);
  if (segments.length !== 2) {
    return null;
  }
  const sourceId = validateRemoteControlCatalogParam(segments[0]);
  const skillName = validateRemoteControlCatalogParam(segments[1]);
  if (sourceId === null || skillName === null) {
    return null;
  }
  return { sourceId, skillName };
}
