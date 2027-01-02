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

export function ProfileDigestsSection({
  orgId,
  userId,
  memberName,
  isOwnProfile,
}: ProfileDigestsSectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MEMBER_PROFILE_ERROR_SCOPE);
  const [reloadToken, setReloadToken] = useState(0);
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
        if (active)
          setResult({ key, items: null, error: errorCopy.loadFailure(err) });
      }
    })();
    return (): void => {
      active = false;
    };
  }, [client, orgId, userId, key, errorCopy, reloadToken]);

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
