'use client';

import type { JSX } from 'react';
import {
  DISPLAY_AVATAR_SIZE_PX,
  DisplayAvatar,
  type DisplayAvatarImageComponent,
} from './DisplayAvatar';

export interface AvatarStackPerson {
  readonly id: string;
  readonly name: string;
  readonly image?: string | null;
}

export interface AvatarStackProps {
  /** Unique by `id`: a caller with repeated people dedupes first. */
  readonly people: readonly AvatarStackPerson[];
  /** 16, 20 or 24px. Default `sm`. */
  readonly size?: 'xs' | 'sm' | 'md';
  /** Avatars shown before "+N". Default 3. */
  readonly max?: number;
  readonly imageComponent?: DisplayAvatarImageComponent;
  readonly testId?: string;
}

/** The clear gap between one avatar and the next. */
const GAP_PX = 2;
const OVERLAP_PX: Readonly<Record<'xs' | 'sm' | 'md', number>> = {
  xs: 4,
  sm: 6,
  md: 8,
};
const OVERLAP_CLASS: Readonly<Record<'xs' | 'sm' | 'md', string>> = {
  xs: '-ml-1',
  sm: '-ml-1.5',
  md: '-ml-2',
};

/**
 * Up to `max` people overlapped, then the rest as "+N" in plain text. Each
 * avatar after the first is cut away in a circle around the one before it
 * with a mask (only its alpha matters), so photos and initials never run
 * together and the first avatar reads as on top. An avatar with no photo
 * shows one initial: the next avatar sits where a second would.
 */
export function AvatarStack({
  people,
  size = 'sm',
  max = 3,
  imageComponent,
  testId,
}: AvatarStackProps): JSX.Element {
  const shown = people.slice(0, Math.max(1, max));
  const more = people.length - shown.length;
  const radius = DISPLAY_AVATAR_SIZE_PX[size] / 2;
  // The previous avatar's centre, measured from this one's left edge.
  const previousCentre = OVERLAP_PX[size] - radius;
  const mask = `radial-gradient(circle at ${previousCentre}px 50%, transparent ${radius + GAP_PX}px, #000 ${radius + GAP_PX + 0.5}px)`;
  return (
    <span className="inline-flex shrink-0 items-center" data-testid={testId}>
      {shown.map((person, index) => (
        <span
          key={person.id}
          className={`inline-flex ${index > 0 ? OVERLAP_CLASS[size] : ''}`}
          style={
            index > 0 ? { maskImage: mask, WebkitMaskImage: mask } : undefined
          }
        >
          <DisplayAvatar
            name={person.name}
            image={person.image}
            size={size}
            initials="one"
            {...(imageComponent !== undefined && { imageComponent })}
          />
        </span>
      ))}
      {more > 0 && (
        // Decorative, as the avatars are: a caller names the people.
        <span
          className="pl-1 text-xs fg-secondary tabular-nums"
          aria-hidden="true"
        >
          +{more}
        </span>
      )}
    </span>
  );
}
