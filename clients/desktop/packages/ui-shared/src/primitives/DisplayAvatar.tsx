'use client';

import {
  useState,
  type ComponentType,
  type ImgHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import type { IconSize } from '../icons/icon-size';
import { displayInitials } from '../lib/display-avatar';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

export type DisplayAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';

export const DISPLAY_AVATAR_SIZE_PX: Readonly<
  Record<DisplayAvatarSize, number>
> = {
  xs: 16,
  sm: 20,
  md: 24,
  lg: 32,
  xl: 40,
  '2xl': 72,
};

export const DISPLAY_AVATAR_GLYPH_SIZE: Readonly<
  Record<DisplayAvatarSize, IconSize>
> = {
  xs: 'xs',
  sm: 'xs',
  md: 'sm',
  lg: 'md',
  xl: 'xl',
  '2xl': '2xl',
};

export interface DisplayAvatarImageProps {
  readonly src: string;
  readonly alt: string;
  readonly width?: number;
  readonly height?: number;
  readonly className?: string;
  readonly unoptimized?: boolean;
  readonly referrerPolicy?: ImgHTMLAttributes<HTMLImageElement>['referrerPolicy'];
  readonly onError?: () => void;
  readonly 'data-testid'?: string;
}

export type DisplayAvatarImageComponent =
  ComponentType<DisplayAvatarImageProps>;

export interface DisplayAvatarProps {
  readonly name: string;
  readonly image?: string | null;
  readonly size?: DisplayAvatarSize;
  readonly alt?: string;
  readonly className?: string;
  readonly testId?: string;
  readonly subject?: 'person' | 'group';
  readonly replayBlocked?: boolean;
  readonly glyph?: ReactNode;
  readonly initials?: 'auto' | 'one';
  readonly imageComponent?: DisplayAvatarImageComponent;
  readonly onImageError?: (image: string) => void;
  readonly [dataAttribute: `data-${string}`]: string | undefined;
}

const SIZE_CLASS_NAMES: Readonly<Record<DisplayAvatarSize, string>> = {
  xs: 'h-4 w-4 text-3xs',
  sm: 'h-5 w-5 text-3xs',
  md: 'h-6 w-6 text-2xs',
  lg: 'h-8 w-8 text-xs',
  xl: 'h-10 w-10 text-xs',
  '2xl': 'h-18 w-18 text-m',
};

function shapeClassName(
  subject: 'person' | 'group',
  size: DisplayAvatarSize,
): string {
  if (subject === 'person') return 'rounded-full';
  return size === 'xs' || size === 'sm' ? 'rounded' : 'rounded-md';
}

function avatarInitials(
  name: string,
  size: DisplayAvatarSize,
  initials: 'auto' | 'one',
): string {
  const letters = displayInitials(name);
  return size === 'xs' || initials === 'one' ? letters.slice(0, 1) : letters;
}

function HostImage({
  Image,
  ...props
}: DisplayAvatarImageProps & {
  readonly Image: DisplayAvatarImageComponent;
}): JSX.Element {
  return <Image {...props} />;
}

export function DisplayAvatar({
  name,
  image,
  size = 'md',
  alt = '',
  className = '',
  testId,
  subject = 'person',
  replayBlocked = subject === 'person',
  glyph,
  initials = 'auto',
  imageComponent,
  onImageError,
  ...data
}: DisplayAvatarProps): JSX.Element {
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const shape = shapeClassName(subject, size);
  const box = `${SIZE_CLASS_NAMES[size]} ${shape} inline-flex shrink-0 select-none items-center justify-center overflow-hidden`;
  const replay = replayBlocked ? `${REPLAY_BLOCK_CLASS} ` : '';

  if (image && failedImage !== image) {
    const px = DISPLAY_AVATAR_SIZE_PX[size];
    const imageClassName = `${replay}${SIZE_CLASS_NAMES[size]} ${shape} shrink-0 object-cover outline-solid outline-[length:var(--border-hairline)] -outline-offset-[length:var(--border-hairline)] outline-line-base ${className}`;
    const handleError = (): void => {
      setFailedImage(image);
      onImageError?.(image);
    };
    return imageComponent === undefined ? (
      <img
        {...data}
        data-testid={testId}
        src={image}
        alt={alt}
        width={px}
        height={px}
        referrerPolicy="no-referrer"
        className={imageClassName}
        onError={handleError}
      />
    ) : (
      <HostImage
        Image={imageComponent}
        data-testid={testId}
        src={image}
        alt={alt}
        width={px}
        height={px}
        unoptimized
        referrerPolicy="no-referrer"
        className={imageClassName}
        onError={handleError}
      />
    );
  }

  const label =
    alt === '' ? { 'aria-hidden': true } : { role: 'img', 'aria-label': alt };
  if (glyph !== undefined) {
    return (
      <span
        {...data}
        {...label}
        data-testid={testId}
        className={`${box} bg-muted fg-secondary ${className}`}
      >
        {glyph}
      </span>
    );
  }
  return (
    <span
      {...data}
      {...label}
      data-testid={testId}
      className={`${replay}${box} bg-muted font-medium fg-secondary ${className}`}
    >
      {avatarInitials(name, size, initials)}
    </span>
  );
}
