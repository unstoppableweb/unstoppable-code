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
  readonly people: readonly AvatarStackPerson[];
  readonly size?: 'xs' | 'sm' | 'md';
  readonly max?: number;
  readonly imageComponent?: DisplayAvatarImageComponent;
  readonly testId?: string;
}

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
