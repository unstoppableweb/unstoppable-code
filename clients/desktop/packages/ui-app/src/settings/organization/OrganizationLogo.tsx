'use client';

import type { JSX } from 'react';
import {
  DisplayAvatar,
  type DisplayAvatarSize,
} from '@canopy/ui-shared/components';
import { useAvatarImage } from './MemberAvatar';

interface OrganizationLogoProps {
  name: string;
  logoUrl: string | null;
  size?: DisplayAvatarSize;
}

export function OrganizationLogo({
  name,
  logoUrl,
  size = 'xl',
}: OrganizationLogoProps): JSX.Element {
  const { Image } = useAvatarImage();
  return (
    <DisplayAvatar
      name={name}
      image={logoUrl}
      size={size}
      subject="group"
      alt={name ? `${name} logo` : 'Organization logo'}
      testId="org-logo"
      replayBlocked
      imageComponent={Image}
    />
  );
}
