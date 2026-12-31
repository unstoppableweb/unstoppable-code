'use client';

import type { JSX, ReactNode } from 'react';
import {
  Button,
  Chip,
  FilterDropdown,
  PageSearchControls,
  PageSearchField,
  PageSearchRow,
} from '@canopy/ui-shared/components';
import type { FeedItemType } from '@canopy/protocol';
import { FEED_ITEM_TYPES } from '@canopy/protocol';
import type { OrganizationMember } from '@canopy/protocol/settings/organization';
import { useSettingsPrivacy } from '../host';

/** Friendly labels for the activity-type filter chips. */
const FEED_TYPE_LABELS: Record<FeedItemType, string> = {
  pr_opened: 'PR opened',
  pr_merged: 'PR merged',
  plan_approved: 'Plan started',
  plan_shared: 'Plan shared',
  plan_updated: 'Plan updated',
  run_shared: 'Session shared',
  worktree_started: 'Worktree started',
  worktree_updated: 'Worktree updated',
  agent_session: 'Agent session',
  pipeline_run: 'Workflow run',
  run_failed: 'Run failed',
};

export interface TeamFeedToolbarProps {
  readonly searchInput: string;
  readonly onSearchChange: (value: string) => void;
  /** Members the member filter offers; empty hides the filter. */
  readonly members: readonly OrganizationMember[];
  /** The filtered member's id, or `''` for everyone. */
  readonly selectedMember: string;
  readonly onMemberChange: (memberId: string) => void;
  readonly selectedTypes: ReadonlySet<FeedItemType>;
  readonly onToggleType: (type: FeedItemType) => void;
  readonly hasActiveFilters: boolean;
  readonly onClearFilters: () => void;
  /** Drawn first: the section's page-header actions. */
  readonly children?: ReactNode;
}

/**
 * The Timeline's toolbar: search, the member filter and the activity-type
 * chips. Kept apart from `TeamFeedSection` so the route's loading body draws
 * the same toolbar without loading the section.
 */
export function TeamFeedToolbar({
  searchInput,
  onSearchChange,
  members,
  selectedMember,
  onMemberChange,
  selectedTypes,
  onToggleType,
  hasActiveFilters,
  onClearFilters,
  children,
}: TeamFeedToolbarProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <div className="flex flex-col gap-3" data-testid="team-feed-header">
      {children}
      <PageSearchRow>
        <PageSearchField
          value={searchInput}
          onValueChange={onSearchChange}
          placeholder="Search activity"
          aria-label="Search activity"
          data-testid="team-feed-search"
          clearTestId="team-feed-search-clear"
        />
        {members.length > 0 && (
          <PageSearchControls>
            <FilterDropdown<string>
              title="Member"
              label={
                members.find((member) => member.id === selectedMember)?.name ??
                'All members'
              }
              anyLabel="All members"
              options={members.map((member) => ({
                value: member.id,
                label: member.name,
              }))}
              selected={selectedMember === '' ? [] : [selectedMember]}
              onToggle={(memberId): void =>
                onMemberChange(memberId === selectedMember ? '' : memberId)
              }
              onClear={(): void => onMemberChange('')}
              testId="team-feed-member-filter"
              replayPrivacy={{ blockClassName }}
            />
          </PageSearchControls>
        )}
        {hasActiveFilters && (
          <span className="shrink-0 whitespace-nowrap text-s">
            <Button
              onClick={onClearFilters}
              data-testid="team-feed-clear-filters"
              variant="link"
              data-settings-control="link"
            >
              Clear filters
            </Button>
          </span>
        )}
      </PageSearchRow>

      <div
        className="flex flex-wrap gap-1.5"
        data-testid="team-feed-type-filter"
        role="group"
        aria-label="Filter by activity type"
      >
        {FEED_ITEM_TYPES.map((type) => (
          <Chip
            key={type}
            onClick={() => onToggleType(type)}
            selected={selectedTypes.has(type)}
            actionTestId={`team-feed-type-${type}`}
          >
            {FEED_TYPE_LABELS[type]}
          </Chip>
        ))}
      </div>
    </div>
  );
}
