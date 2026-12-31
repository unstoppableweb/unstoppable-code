'use client';

import type { JSX, ReactNode } from 'react';
import type { OrganizationMember } from '@canopy/protocol/settings';
import { SETTINGS_GROUP_GRID_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';
import { SettingsLink, useSettingsPrivacy } from '../host';
import { joinClassNames } from './join-class-names';
import { MemberAvatar } from './MemberAvatar';
import { memberProfileHref } from './profile-links';
import { ROLE_LABEL } from './team-role-label';

export const MEMBER_LIST_COLUMNS_CLASS =
  'grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-x-2';

export interface TeamMemberRowProps {
  readonly orgId: string;
  readonly member: OrganizationMember;
  readonly isViewer: boolean;
  readonly teamNames: readonly string[];
  readonly nameId?: string;
  readonly roleControl?: ReactNode;
  readonly menu?: ReactNode;
}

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
        className="flex min-h-10 min-w-0 items-center gap-3 rounded-md transition-colors hover:bg-subtle"
      >
        <span className={joinClassNames('shrink-0', blockClassName)}>
          <MemberAvatar name={member.name} image={member.image} />
        </span>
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

      <div className="flex items-center justify-end gap-2 sm:contents">
        <div className="flex items-center justify-end">
          {roleControl ?? (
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
