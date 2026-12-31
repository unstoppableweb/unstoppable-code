import type { JSX } from 'react';
import type { HighlightSegment } from '@/lib/markdown-content/content-search';

export interface HighlightedTextProps {
  segments: readonly HighlightSegment[];
  markClassName?: string;
}

export function HighlightedText({
  markClassName,
  segments,
}: HighlightedTextProps): JSX.Element {
  return (
    <>
      {segments.map((segment, index) =>
        segment.match ? (
          <mark className={markClassName} key={index}>
            {segment.text}
          </mark>
        ) : (
          segment.text
        ),
      )}
    </>
  );
}
