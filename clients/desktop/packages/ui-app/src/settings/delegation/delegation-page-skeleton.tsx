'use client';

import type { JSX } from 'react';
import {
  DEFAULT_CLOUD_DELEGATION_MAX_CONCURRENT,
  DEFAULT_CLOUD_DELEGATION_MAX_DEPTH,
} from '@canopy/protocol/settings/account-delegation';
import { Skeleton } from '@canopy/ui-shared/components';
import { DelegationCard } from './cloud-chats-card';

const noop = (): void => undefined;

/** The Helper agents card with the default limits, measured into bars. */
export function DelegationSettingsSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading helper agent settings"
      testId="settings-skeleton-form"
    >
      <DelegationCard
        value={{
          maxDepth: DEFAULT_CLOUD_DELEGATION_MAX_DEPTH,
          maxConcurrent: DEFAULT_CLOUD_DELEGATION_MAX_CONCURRENT,
        }}
        onChange={noop}
        error={null}
        saving={null}
      />
    </Skeleton>
  );
}

/** `/account/delegation` while its route loads: the page's one card. */
export function DelegationPageSkeleton(): JSX.Element {
  // The page's own wrapper (`DelegationPage`).
  return (
    <div className="flex flex-col gap-6">
      <DelegationSettingsSkeleton />
    </div>
  );
}
