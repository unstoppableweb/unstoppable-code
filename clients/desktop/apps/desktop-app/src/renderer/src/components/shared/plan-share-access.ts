import { useEffect, useMemo, useState } from 'react';
import type {
  CanopyCloudAccountPublicState,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  SHARED_ORGANIZATION_FALLBACK_NAME,
  SHARED_TEAM_FALLBACK_NAME,
  shareAccessButtonState,
  type ShareAccess,
} from '@canopy/ui-app/sharing';
import type { ShareActionState } from '@canopy/ui-shared/components';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';

/**
 * A plan share's audience names and General access (CAN-5904, CAN-8226),
 * from the cached cloud account, which names the share's team and
 * organization without a network read.
 */

export type AccountDirectory = Pick<
  CanopyCloudAccountPublicState,
  'teams' | 'organizations'
>;

interface PlanShareAudienceNames {
  readonly target: { id: string; name: string; secondaryLabel?: string };
}

function planShareAudienceNames(
  share: NonNullable<TrackedPlanData['share']>,
  directory: AccountDirectory | null,
): PlanShareAudienceNames | undefined {
  if (share.shareScope === 'team' && share.teamId) {
    const team = directory?.teams?.find((entry) => entry.id === share.teamId);
    const organizationName =
      team?.organization.name ??
      directory?.organizations?.find(
        (entry) => entry.id === share.organizationId,
      )?.name;
    const name = team?.name ?? SHARED_TEAM_FALLBACK_NAME;
    return {
      target: {
        id: share.teamId,
        name,
        ...(organizationName ? { secondaryLabel: organizationName } : {}),
      },
    };
  }
  if (share.shareScope === 'organization' && share.organizationId) {
    const name =
      directory?.organizations?.find(
        (entry) => entry.id === share.organizationId,
      )?.name ?? SHARED_ORGANIZATION_FALLBACK_NAME;
    return { target: { id: share.organizationId, name } };
  }
  return undefined;
}

/**
 * The cached account directory for audience names, read once per window and
 * read again after the account changes (sign-in, sign-out, a new team).
 */
let directoryRead: Promise<AccountDirectory | null> | null = null;
let directoryGeneration = 0;
if (typeof window !== 'undefined')
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (): void => {
    directoryRead = null;
    directoryGeneration += 1;
  });

function readAccountDirectory(): Promise<AccountDirectory | null> {
  directoryRead ??= window.api
    .loadCanopyCloudAccount()
    .then(
      (account): AccountDirectory => ({
        teams: account.teams ?? [],
        organizations: account.organizations ?? [],
      }),
    )
    .catch((error: unknown) => {
      // The generic audience names stay in place; try again next time.
      reportClientAppError(error);
      directoryRead = null;
      return null;
    });
  return directoryRead;
}

/** The account directory, read again after the account changes. */
export function useAccountDirectory(): AccountDirectory | null {
  const [directory, setDirectory] = useState<AccountDirectory | null>(null);
  const [generation, setGeneration] = useState(directoryGeneration);
  useEffect(() => {
    const onChange = (): void => setGeneration(directoryGeneration);
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, onChange);
    return (): void =>
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, onChange);
  }, []);
  useEffect(() => {
    let cancelled = false;
    void readAccountDirectory().then((next) => {
      if (!cancelled) setDirectory(next);
    });
    return (): void => {
      cancelled = true;
    };
  }, [generation]);
  return directory;
}

export function planShareAccess(
  share: TrackedPlanData['share'],
  directory: AccountDirectory | null,
): ShareAccess {
  if (!share || share.shareScope === 'private') return { kind: 'none' };
  const names = planShareAudienceNames(share, directory);
  // A share stored without its team or organization id is still shared: it
  // keeps a generic audience, so the panel stays locked and offers Stop
  // sharing instead of a picker.
  if (names === undefined)
    return share.shareScope === 'team'
      ? {
          kind: 'team',
          target: { id: share.teamId ?? '', name: SHARED_TEAM_FALLBACK_NAME },
        }
      : {
          kind: 'organization',
          target: {
            id: share.organizationId ?? '',
            name: SHARED_ORGANIZATION_FALLBACK_NAME,
          },
        };
  return share.shareScope === 'team'
    ? {
        kind: 'team',
        target: {
          ...names.target,
          ...(share.organizationId === undefined
            ? {}
            : { organizationId: share.organizationId }),
        },
      }
    : { kind: 'organization', target: names.target };
}

/**
 * The plan Share button's glyph and tooltip (CAN-8226): the label stays
 * Share, the glyph shows the audience and the tooltip names it.
 */
export function usePlanShareButtonState(
  share: TrackedPlanData['share'],
): ShareActionState {
  const directory = useAccountDirectory();
  return useMemo(
    () => shareAccessButtonState(planShareAccess(share, directory)),
    [directory, share],
  );
}
