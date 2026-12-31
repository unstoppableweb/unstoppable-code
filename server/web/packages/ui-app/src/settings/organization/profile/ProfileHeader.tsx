'use client';

import type { JSX } from 'react';
import type { MemberProfileHeader } from '@canopy/protocol/team';
import { ProfileHeaderView } from './profile-header-view';
import { ProfileIdentityEditor } from './ProfileIdentityEditor';
import type { ProfileEditTarget } from './use-profile-editor';

interface ProfileHeaderProps {
  member: MemberProfileHeader;
  editContext?: ProfileEditTarget | null;
}

export function ProfileHeader({
  member,
  editContext = null,
}: ProfileHeaderProps): JSX.Element {
  return (
    <ProfileHeaderView
      member={member}
      editor={
        editContext === null
          ? null
          : {
              mode: editContext.mode,
              render: ({ roleBadge, meta }) => (
                <ProfileIdentityEditor
                  initialName={member.name}
                  initialImage={member.image}
                  roleBadge={roleBadge}
                  target={editContext}
                >
                  {meta}
                </ProfileIdentityEditor>
              ),
            }
      }
    />
  );
}
