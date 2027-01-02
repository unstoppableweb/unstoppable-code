import type { JSX } from 'react';
import type { ReleaseHighlight } from '@canopy/protocol/release-notes';

export interface ReleaseHighlightsListProps {
  readonly highlights: readonly ReleaseHighlight[];
  readonly className?: string;
  readonly dataTestId?: string;
  readonly size?: 'compact' | 'reading';
}

export function ReleaseHighlightsList({
  highlights,
  className = '',
  dataTestId,
  size = 'compact',
}: ReleaseHighlightsListProps): JSX.Element {
  const textClassName = size === 'reading' ? 'text-m' : 'text-s';
  return (
    <ul
      className={`flex flex-col ${size === 'reading' ? 'gap-6' : 'gap-3'} ${className}`}
      data-testid={dataTestId}
    >
      {highlights.map((highlight, index) => (
        <li
          key={`${index}:${highlight.title}`}
          className={`flex flex-col ${size === 'reading' ? 'gap-1' : 'gap-0.5'}`}
        >
          <span className={`${textClassName} font-medium fg-primary`}>
            {highlight.title}
          </span>
          {highlight.description ? (
            <span className={`${textClassName} fg-secondary`}>
              {highlight.description}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
