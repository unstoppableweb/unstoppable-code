'use client';

import type { JSX, ReactNode } from 'react';
import type { OrganizationMember } from '@canopy/protocol/settings';
import { SETTINGS_GROUP_GRID_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { SettingsLink, useSettingsPrivacy } from '../host';
import { joinClassNames } from './join-class-names';
import { MemberAvatar } from './MemberAvatar';
import { memberProfileHref } from './profile-links';
import { ROLE_LABEL } from './team-role-label';

/**
 * The members and pending invitations lists: the person, then from `sm` a
 * role column and an action column, each as wide as its widest entry.
 */
export const MEMBER_LIST_COLUMNS_CLASS =
  'grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-x-2';

export interface TeamMemberRowProps {
  readonly orgId: string;
  readonly member: OrganizationMember;
  /** The viewer's own row, marked "You". */
  readonly isViewer: boolean;
  /** The member's teams, after the email. */
  readonly teamNames: readonly string[];
  /** Id of the name, for a role control labelled by it. */
  readonly nameId?: string;
  /** A control that changes the role; omitted, the role shows as text. */
  readonly roleControl?: ReactNode;
  /** The row's ⋯ menu. */
  readonly menu?: ReactNode;
}

/**
 * One member of the organization's Members list, linking to their profile.
 * Kept apart from `TeamMembersSection` so the route's loading body draws the
 * same row without loading the section.
 */
export function TeamMemberRow({
  orgId,
  member,
  isViewer,
  teamNames,
  nameId,
  roleControl,
  menu,
}: TeamMemberRowProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <li data-testid="team-member-row" className={SETTINGS_GROUP_GRID_ROW_CLASS}>
      <SettingsLink
        href={memberProfileHref(orgId, member.id)}
        data-testid="member-profile-link"
        className="flex min-h-10 min-w-0 items-center gap-3 rounded-md transition-colors hover:bg-secondary/40"
      >
        <span className={joinClassNames('shrink-0', blockClassName)}>
          <MemberAvatar name={member.name} image={member.image} />
        </span>
        {/* Two lines at most: the name, then the email and the member's
            teams. A team every member belongs to says nothing about this
            one, so it is left out; the rest give way to the email when the
            line runs out. */}
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              id={nameId}
              className={joinClassNames(
                'truncate text-s font-medium fg-primary',
                blockClassName,
              )}
            >
              {member.name}
            </span>
            {isViewer && (
              <span className="shrink-0 text-xs fg-tertiary">You</span>
            )}
          </span>
          <span
            className={joinClassNames(
              'truncate text-xs fg-secondary',
              blockClassName,
            )}
          >
            {[member.email, ...teamNames].join(' · ')}
          </span>
        </span>
      </SettingsLink>

      {/* Phone width: one right-aligned line under the member. From `sm`,
          the role and the ⋯ menu are the list grid's own columns. */}
      <div className="flex items-center justify-end gap-2 sm:contents">
        {/* The role column is right-aligned against the ⋯ menu, so the
            roles end on one line (Daniil, 2026-11-30). */}
        <div className="flex items-center justify-end">
          {roleControl ?? (
            // Plain text where the role cannot change, inset like a quiet
            // dropdown's edge so the roles end on one line.
            <span className="px-3 text-xs fg-secondary">
              {ROLE_LABEL[member.role]}
            </span>
          )}
        </div>
        <div className="flex items-center justify-end">{menu}</div>
      </div>
    </li>
  );
}
