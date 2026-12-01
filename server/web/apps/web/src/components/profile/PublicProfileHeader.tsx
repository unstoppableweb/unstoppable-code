import type { JSX } from 'react';
import { MemberAvatar } from '@/components/team/MemberAvatar';
import { platformMeta } from './platform-icons';
import type { PublicProfileIdentity } from '@canopy/protocol/profile';
import { Button } from '@canopy/ui-shared/primitives/Button';

interface PublicProfileHeaderProps {
  identity: PublicProfileIdentity;
}

/**
 * Public identity block: large avatar, display name, `@username`, one-line bio,
 * and a row of aria-labelled social-link buttons. Deliberately NOT reusing the
 * team `ProfileHeader` — this surface must never show email or role.
 */
export function PublicProfileHeader({
  identity,
}: PublicProfileHeaderProps): JSX.Element {
  return (
    <header
      className="flex flex-col items-center gap-4 text-center lg:items-start lg:text-left"
      data-testid="public-profile-header"
    >
      <MemberAvatar name={identity.name} image={identity.image} size="2xl" />
      <div className="flex flex-col items-center gap-1 lg:items-start">
        <h1 className="text-3xl font-semibold sm:text-4xl">{identity.name}</h1>
        <p className="text-s fg-secondary" data-testid="public-profile-handle">
          @{identity.username}
        </p>
      </div>
      {identity.bio && (
        <p className="max-w-md text-s fg-secondary">{identity.bio}</p>
      )}
      {identity.links.length > 0 && (
        <ul className="flex flex-wrap items-center justify-center gap-2 lg:justify-start">
          {identity.links.map((link) => {
            const meta = platformMeta(link.label);
            const Icon = meta.icon;
            return (
              <li key={`${link.label}:${link.url}`}>
                <Button
                  href={link.url}
                  variant="secondary"
                  iconOnly
                  target="_blank"
                  rel="noreferrer noopener nofollow"
                  aria-label={meta.label}
                >
                  <Icon size={16} aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </header>
  );
}
