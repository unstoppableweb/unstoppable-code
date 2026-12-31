'use client';

import type { JSX } from 'react';
import { Button, EmptyStateRow, Skeleton } from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
} from '@canopy/ui-shared/components/settings/SettingsCard';

/**
 * The Recommended connectors card's loading state, light so the
 * organization Settings route skeleton can draw it before the page's
 * sections load.
 */

export const RECOMMENDED_CONNECTORS_TITLE = 'Recommended connectors';

/** The card's subtitle; a member's read-only view can't see project scope. */
export function recommendedConnectorsSubtitle(scopeKnown: boolean): string {
  return scopeKnown
    ? 'Each person connects their own account. Recommend a connector for every project or only the ones you choose.'
    : 'Each person connects their own account. These connectors are recommended by default across the organization.';
}

export const ADD_RECOMMENDED_CONNECTOR_NOTE =
  'Pick a connector, then choose which projects see the recommendation.';
export const ADD_RECOMMENDED_CONNECTOR_LABEL = 'Recommend connector';

/**
 * The list while it loads: one row, as tall as the empty list's line or a
 * first connector, then the add row an editor gets.
 */
function RecommendedConnectorsSample({
  canEdit,
}: {
  readonly canEdit: boolean;
}): JSX.Element {
  return (
    <>
      <EmptyStateRow title="No connectors are recommended yet" />
      {canEdit ? (
        <div className={SETTINGS_CARD_ROW_CLASS}>
          <p className="text-xs text-pretty fg-secondary">
            {ADD_RECOMMENDED_CONNECTOR_NOTE}
          </p>
          <Button variant="secondary" size="compact">
            {ADD_RECOMMENDED_CONNECTOR_LABEL}
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function RecommendedConnectorsSkeleton({
  canEdit,
}: {
  readonly canEdit: boolean;
}): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading recommended connectors"
      testId="organization-recommended-connectors-loading"
      className="w-full"
    >
      <RecommendedConnectorsSample canEdit={canEdit} />
    </Skeleton>
  );
}

/** The whole card before the page loads. */
export function RecommendedConnectorsCardSkeleton({
  canEdit,
}: {
  readonly canEdit: boolean;
}): JSX.Element {
  return (
    <SettingsCard
      title={RECOMMENDED_CONNECTORS_TITLE}
      subtitle={recommendedConnectorsSubtitle(canEdit)}
    >
      <RecommendedConnectorsSkeleton canEdit={canEdit} />
    </SettingsCard>
  );
}
