'use client';

import type { JSX } from 'react';
import { Dot } from './Badge';
import {
  DISPLAY_AVATAR_SIZE_PX,
  DisplayAvatar,
  type DisplayAvatarImageComponent,
} from './DisplayAvatar';

/** Green: here now, or a computer online. Grey: a computer offline. */
export type AvatarPresence = 'here' | 'away';

export interface PresenceAvatarProps {
  readonly name: string;
  readonly image?: string | null;
  /** 20, 24, 32 or 40px. Default `md`. */
  readonly size?: 'sm' | 'md' | 'lg' | 'xl';
  /** `null`: the plain avatar, with no dot and no cut. */
  readonly presence: AvatarPresence | null;
  /** What the dot means here, for assistive technology. */
  readonly presenceLabel?: string;
  readonly imageComponent?: DisplayAvatarImageComponent;
  readonly testId?: string;
}

/** The clear gap between the dot and the avatar. */
const GAP_PX = 2;
/** The shared `Dot` is 6px. */
const DOT_RADIUS_PX = 3;
/** How far the dot's box hangs past the avatar's corner (`-right-0.5`). */
const DOT_OUTSET_PX = 2;

/**
 * A person's avatar with their presence on its corner: the shared `Dot`,
 * green for `here`, grey for `away`. The avatar is cut away in a circle
 * around the dot with a mask, so whatever is behind it (a hovered or
 * selected row) shows through the gap. Only the mask's alpha matters, which
 * is why it takes a literal black.
 */
export function PresenceAvatar({
  name,
  image,
  size = 'md',
  presence,
  presenceLabel,
  imageComponent,
  testId,
}: PresenceAvatarProps): JSX.Element {
  const centre = DISPLAY_AVATAR_SIZE_PX[size] + DOT_OUTSET_PX - DOT_RADIUS_PX;
  const radius = DOT_RADIUS_PX + GAP_PX;
  const mask = `radial-gradient(circle at ${centre}px ${centre}px, transparent ${radius}px, #000 ${radius + 0.5}px)`;
  return (
    <span className="relative inline-flex shrink-0" data-testid={testId}>
      <span
        className="inline-flex"
        style={
          presence === null
            ? undefined
            : { maskImage: mask, WebkitMaskImage: mask }
        }
      >
        <DisplayAvatar
          name={name}
          image={image}
          size={size}
          {...(imageComponent !== undefined && { imageComponent })}
        />
      </span>
      {presence !== null && (
        <Dot
          tone={presence === 'here' ? 'success' : 'pending'}
          className="absolute -right-0.5 -bottom-0.5"
          {...(presenceLabel !== undefined && { label: presenceLabel })}
        />
      )}
    </span>
  );
}
