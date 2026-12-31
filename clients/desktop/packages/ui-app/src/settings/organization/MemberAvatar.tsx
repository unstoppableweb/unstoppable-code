'use client';

import type { JSX } from 'react';
import {
  DisplayAvatar,
  type DisplayAvatarSize,
} from '@canopy/ui-shared/components';
import { useOptionalSettingsHost, type SettingsImageComponent } from '../host';

export function useAvatarImage(): {
  readonly Image: SettingsImageComponent | undefined;
} {
  return { Image: useOptionalSettingsHost()?.Image };
}

interface MemberAvatarProps {
  name: string;
  image: string | null;
  size?: DisplayAvatarSize;
}

export function MemberAvatar({
  name,
  image,
  size = 'lg',
}: MemberAvatarProps): JSX.Element {
  const { Image } = useAvatarImage();
  return (
    <DisplayAvatar
      name={name}
      image={image}
      size={size}
      alt={name || 'Unknown member'}
      imageComponent={Image}
    />
  );
}
