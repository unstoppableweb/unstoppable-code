'use client';

import { useEffect, useState, type JSX } from 'react';
import { useSettingsClient } from '../../host';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import type { DigestArchiveItem } from '@canopy/protocol/settings';
import { useSettingsErrorCopy, type SettingsFailure } from '../../errors';
import { fetchMemberProfileDigests } from './profile-api';
import {
  ProfileDigestsSkeleton,
  ProfileDigestsView,
  type ProfileDigestsViewProps,
} from './profile-lists';
import { MEMBER_PROFILE_ERROR_SCOPE } from './use-member-paged-resource';

type ProfileDigestsSectionProps = ProfileDigestsViewProps;

/**
 * The Digests tab body on an organization member profile.
 *
 * Fetches lazily (the tab only mounts this when selected) and renders whatever
 * the server decided the viewer may see. It deliberately does NO filtering of
 * its own: for the owner the route returns their complete archive, and for any
 * other member it returns only the READY digests explicitly featured for THIS
 * organization. Duplicating that rule here would create a second, drift-prone
 * definition of who can see what.
 *
 * There are no feature controls on these rows. Sharing is managed from the
 * digest detail Share popover, so this surface stays a read view.
 */
export function ProfileDigestsSection({
  orgId,
  userId,
  memberName,
  isOwnProfile,
}: ProfileDigestsSectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MEMBER_PROFILE_ERROR_SCOPE);
  // Bumped by Retry to fetch again.
  const [reloadToken, setReloadToken] = useState(0);
  // The result carries the subject it belongs to rather than being reset by the
  // effect. Two reasons: clearing state from an effect body is a cascading
  // render (`react-hooks/set-state-in-effect`), and stamping the key makes a
  // response from a PREVIOUS org/member unusable rather than merely late — the
  // profile shell keeps this component mounted across those prop changes.
  const [result, setResult] = useState<
    | { key: string; items: DigestArchiveItem[] }
    | { key: string; items: null; error: SettingsFailure }
    | null
  >(null);
  const key = `${orgId}:${userId}`;

  useEffect(() => {
    let active = true;
    void (async (): Promise<void> => {
      try {
        const items = await fetchMemberProfileDigests(client, orgId, userId);
        if (active) setResult({ key, items });
      } catch (err: unknown) {
        // The route answers 404 for every authorization failure, so a specific
        // message here would be a guess. The generic load copy covers it.
        if (active)
          setResult({ key, items: null, error: errorCopy.loadFailure(err) });
      }
    })();
    return (): void => {
      active = false;
    };
  }, [client, orgId, userId, key, errorCopy, reloadToken]);

  // A result for a different subject reads as "still loading" for this one.
  const current = result?.key === key ? result : null;
  const digests = current?.items ?? null;

  if (current !== null && current.items === null) {
    return (
      <div data-testid="profile-digests-error">
        <ErrorBanner
          errorSource="profile-digests-section-current"
          error={current.error.copy}
          details={current.error.details}
          onRetry={() => {
            // Back to the loading placeholder while the fetch runs again.
            setResult(null);
            setReloadToken((token) => token + 1);
          }}
        />
      </div>
    );
  }

  if (digests === null) {
    return (
      <div data-testid="profile-digests-loading">
        <DelayedLoadingPlaceholder>
          <ProfileDigestsSkeleton
            orgId={orgId}
            userId={userId}
            memberName={memberName}
            isOwnProfile={isOwnProfile}
          />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }

  return (
    <ProfileDigestsView
      digests={digests}
      orgId={orgId}
      userId={userId}
      memberName={memberName}
      isOwnProfile={isOwnProfile}
    />
  );
}
