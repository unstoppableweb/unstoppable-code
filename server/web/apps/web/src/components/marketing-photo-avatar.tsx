'use client';

import type { JSX } from 'react';
import Image from 'next/image';
import {
  DisplayAvatar,
  type DisplayAvatarImageProps,
  type DisplayAvatarSize,
} from '@canopy/ui-shared/primitives/DisplayAvatar';

function OptimizedImage({
  alt,
  ...image
}: DisplayAvatarImageProps): JSX.Element {
  return <Image alt={alt} {...image} unoptimized={false} />;
}

export interface MarketingPhotoAvatarProps {
  readonly name: string;
  readonly src: string;
  readonly size: DisplayAvatarSize;
}

export function MarketingPhotoAvatar({
  name,
  src,
  size,
}: MarketingPhotoAvatarProps): JSX.Element {
  return (
    <DisplayAvatar
      name={name}
      image={src}
      size={size}
      imageComponent={OptimizedImage}
    />
  );
}
