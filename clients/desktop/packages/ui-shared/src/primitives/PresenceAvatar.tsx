'use client';

import type { JSX } from 'react';
import { Dot } from './Badge';
import {
  DISPLAY_AVATAR_SIZE_PX,
  DisplayAvatar,
  type DisplayAvatarImageComponent,
} from './DisplayAvatar';

export type AvatarPresence = 'here' | 'away';

export interface PresenceAvatarProps {
  readonly name: string;
  readonly image?: string | null;
  readonly size?: 'sm' | 'md' | 'lg' | 'xl';
  readonly presence: AvatarPresence | null;
  readonly presenceLabel?: string;
  readonly imageComponent?: DisplayAvatarImageComponent;
  readonly testId?: string;
}

const GAP_PX = 2;
const DOT_RADIUS_PX = 3;
const DOT_OUTSET_PX = 2;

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
