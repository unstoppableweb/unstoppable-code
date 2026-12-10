'use client';

import { Badge } from '@canopy/ui-shared/primitives/Badge';
import type { JSX, ReactNode } from 'react';
import type { MemberProfileHeader } from '@canopy/protocol/team';
import { Heading, Surface, TextLink } from '@canopy/ui-shared/components';
import { useSettingsPrivacy } from '../../host';
import { joinClassNames } from '../join-class-names';
import { MemberAvatar } from '../MemberAvatar';
import { ROLE_LABEL } from '../team-role-label';
import type { ProfileEditTarget } from './use-profile-editor';

/** What an editable header draws in place of its avatar and name. */
export interface ProfileHeaderEditor {
  readonly mode: ProfileEditTarget['mode'];
  /** The avatar and name controls, around the role badge and the meta. */
  readonly render: (parts: {
    readonly roleBadge: ReactNode;
    readonly meta: ReactNode;
  }) => ReactNode;
}

function formatMemberSince(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return 'Unknown';
  }
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/**
 * The member profile's header as display only: large avatar, display name,
 * role chip, and "Member since {date}". Kept apart from `ProfileHeader`, which
 * supplies the `editor`, so the route's loading body draws the same header
 * without loading the editor and its requests. The optional `bio`/`links`
 * fields stay read-only forward-compat hooks.
 */
export function ProfileHeaderView({
  member,
  editor = null,
}: {
  readonly member: MemberProfileHeader;
  readonly editor?: ProfileHeaderEditor | null;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const links = member.links ?? [];
  const roleBadge = <Badge>{ROLE_LABEL[member.role]}</Badge>;

  const meta: ReactNode = (
    <>
      <p
        className={joinClassNames(
          'truncate text-s fg-secondary',
          blockClassName,
        )}
      >
        {member.email}
      </p>
      <p className="text-xs fg-secondary">
        Member since{' '}
        <time dateTime={member.memberSinceIso}>
          {formatMemberSince(member.memberSinceIso)}
        </time>
      </p>
      {member.bio && <p className="pt-1 text-s fg-primary">{member.bio}</p>}
      {links.length > 0 && (
        <ul className="pt-1 flex flex-wrap gap-3 text-s">
          {links.map((link) => (
            <li key={`${link.label}:${link.url}`}>
              <TextLink href={link.url} target="_blank" rel="noreferrer">
                {link.label}
              </TextLink>
            </li>
          ))}
        </ul>
      )}
    </>
  );

  return (
    <Surface
      as="header"
      variant="elevated"
      corner="16"
      padding="roomy"
      data-testid="profile-header"
      data-editable={editor === null ? 'false' : 'true'}
      data-edit-mode={editor?.mode ?? 'none'}
    >
      <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
        {editor === null ? (
          <>
            <MemberAvatar name={member.name} image={member.image} size="2xl" />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <Heading level={1} variant="page" truncate>
                  <span
                    className={
                      blockClassName === '' ? undefined : blockClassName
                    }
                  >
                    {member.name}
                  </span>
                </Heading>
                {roleBadge}
              </div>
              {meta}
            </div>
          </>
        ) : (
          editor.render({ roleBadge, meta })
        )}
      </div>
    </Surface>
  );
}
