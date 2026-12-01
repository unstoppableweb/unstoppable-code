'use client';

import type { JSX } from 'react';
import Image from 'next/image';
import {
  DisplayAvatar,
  type DisplayAvatarImageProps,
  type DisplayAvatarSize,
} from '@canopy/ui-shared/primitives/DisplayAvatar';

/**
 * `DisplayAvatar` always asks for an unoptimized image, because a member's
 * URL may come from any host. These photos are the site's own files, so they
 * keep the Next image optimizer.
 */
function OptimizedImage({
  alt,
  ...image
}: DisplayAvatarImageProps): JSX.Element {
  return <Image alt={alt} {...image} unoptimized={false} />;
}

export interface MarketingPhotoAvatarProps {
  /** Whose photo it is; a failed photo falls back to these initials. */
  readonly name: string;
  /** A path under `public/`. */
  readonly src: string;
  readonly size: DisplayAvatarSize;
}

/**
 * A person's photo on a marketing page: the shared avatar with the site's own
 * image handling. It is client code because the image component is a function
 * prop, which a server page cannot pass.
 */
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
