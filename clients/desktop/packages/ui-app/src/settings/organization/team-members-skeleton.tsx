'use client';

import type { JSX } from 'react';
import type {
  OrganizationMember,
  SettingsRoute,
} from '@canopy/protocol/settings';
import {
  DetailMoreMenu,
  Skeleton,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import { SETTINGS_GROUP_GRID_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { MEMBER_LIST_COLUMNS_CLASS, TeamMemberRow } from './team-member-row';

/** Plain sample members: a name and an email, no teams. */
const SAMPLE_MEMBERS: readonly OrganizationMember[] = [
  {
    id: 'sample-member-1',
    name: 'Sample member',
    email: 'member@example.com',
    image: null,
    role: 'OWNER',
    subTeamIds: [],
  },
  {
    id: 'sample-member-2',
    name: 'Another member',
    email: 'another@example.com',
    image: null,
    role: 'MEMBER',
    subTeamIds: [],
  },
  {
    id: 'sample-member-3',
    name: 'Third member',
    email: 'third@example.com',
    image: null,
    role: 'MEMBER',
    subTeamIds: [],
  },
];

const noop = (): void => undefined;

/**
 * The ⋯ menu's sample. The viewer's own row always has one (Leave), so the
 * list always has the menu column; one sample row holds it, so the roles sit
 * where the loaded list draws them.
 */
const SAMPLE_MENU_ITEMS: readonly DetailMoreMenuItem[] = [
  {
    id: 'sample',
    label: 'Leave organization',
    icon: null,
    testId: 'sample-member-menu-item',
    onSelect: noop,
  },
];

/**
 * The `organization.members` route's loading body: the Members section's
 * list with sample members in the real rows, measured by `Skeleton`, so the
 * section replaces it in place.
 */
export function OrganizationMembersLoadingBody(
  route: SettingsRoute,
): JSX.Element {
  const orgId = route.scope === 'organization' ? route.organizationId : '';
  return (
    <section className="flex flex-col gap-6">
      <Skeleton
        loading
        label="Loading members"
        testId="settings-skeleton-list"
        className="w-full"
      >
        <ul
          className={`${SETTINGS_GROUP_GRID_CLASS} ${MEMBER_LIST_COLUMNS_CLASS}`}
        >
          {SAMPLE_MEMBERS.map((member, index) => (
            <TeamMemberRow
              key={member.id}
              orgId={orgId}
              member={member}
              isViewer={false}
              teamNames={[]}
              menu={
                index === 0 ? (
                  <DetailMoreMenu
                    name="this member"
                    items={SAMPLE_MENU_ITEMS}
                    variant="ghost"
                    placement="bottom-right"
                    // Not the loaded row's ids, so a test never finds the sample.
                    triggerTestId="team-member-more-sample"
                    menuTestId="team-member-more-menu-sample"
                  />
                ) : undefined
              }
            />
          ))}
        </ul>
      </Skeleton>
    </section>
  );
}
