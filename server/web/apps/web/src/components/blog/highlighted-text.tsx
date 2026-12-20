import type { JSX } from 'react';
import type { HighlightSegment } from '@/lib/markdown-content/content-search';

export interface HighlightedTextProps {
  segments: readonly HighlightSegment[];
  /** Class for each matched word's `<mark>`. */
  markClassName?: string;
}

/** Text with each matched word wrapped in `<mark>`; no HTML is injected. */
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
