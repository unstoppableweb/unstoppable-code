'use client';

import type { JSX } from 'react';
import type { MemberProfileHeader } from '@canopy/protocol/team';
import { ProfileHeaderView } from './profile-header-view';
import { ProfileIdentityEditor } from './ProfileIdentityEditor';
import type { ProfileEditTarget } from './use-profile-editor';

interface ProfileHeaderProps {
  member: MemberProfileHeader;
  /**
   * When non-null, the avatar and display name render edit affordances writing
   * to this target: `{ mode: 'self' }` edits the viewer's own global identity,
   * `{ mode: 'org-member', … }` edits this member's org-scoped override. `null`
   * (the default) renders a read-only header.
   */
  editContext?: ProfileEditTarget | null;
}

/**
 * The GitHub-profile-style header for a member, {@link ProfileHeaderView}.
 * When `editContext` is non-null, the avatar and name become editable via
 * {@link ProfileIdentityEditor} against that target (self vs org-member
 * override); the meta column below is identical in both modes.
 */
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
