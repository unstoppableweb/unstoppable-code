import {
  sameBrowserProfileName,
  type BrowserProfileRecord,
} from '@canopy/protocol/browser-profiles';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';

export const TASK_ONLY_PROFILE_LABEL = 'This task only';

export const UNAVAILABLE_PROFILE_LABEL = 'Unavailable profile';

export function browserProfileDisplayName(
  snapshot: Pick<BrowserSessionSnapshot, 'profile' | 'profileInfo'>,
): string {
  if (snapshot.profile?.selection.kind !== 'named')
    return TASK_ONLY_PROFILE_LABEL;
  return snapshot.profileInfo?.displayName ?? UNAVAILABLE_PROFILE_LABEL;
}

export function compareProfileNames(
  a: BrowserProfileRecord,
  b: BrowserProfileRecord,
): number {
  return (
    a.displayName.localeCompare(b.displayName, undefined, {
      sensitivity: 'base',
    }) || a.profileId.localeCompare(b.profileId)
  );
}

const ID_QUALIFIER_LENGTH = 6;

export function collidingProfileNames(
  profiles: readonly BrowserProfileRecord[],
): ReadonlySet<string> {
  const named = profiles.filter((profile) => profile.kind === 'named');
  const colliding = new Set<string>();
  for (const [index, profile] of named.entries())
    for (const other of named.slice(index + 1))
      if (sameBrowserProfileName(profile.displayName, other.displayName)) {
        colliding.add(profile.profileId);
        colliding.add(other.profileId);
      }
  return colliding;
}

export function profileNameQualifier(
  profile: BrowserProfileRecord,
  colliding: ReadonlySet<string>,
): string | undefined {
  if (profile.kind !== 'named') return undefined;
  return colliding.has(profile.profileId)
    ? profile.profileId.slice(0, ID_QUALIFIER_LENGTH)
    : undefined;
}
