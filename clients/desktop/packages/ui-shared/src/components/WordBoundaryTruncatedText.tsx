'use client';

import { memo, useRef, type HTMLAttributes, type JSX } from 'react';
import { useWordBoundaryTruncation } from '../lib/useWordBoundaryTruncation';

export interface WordBoundaryTruncatedTextProps extends Omit<
  HTMLAttributes<HTMLSpanElement>,
  'children' | 'title'
> {
  readonly text: string;
  readonly hoverTitle?: boolean;
  readonly maxWords?: number;
}

export const WordBoundaryTruncatedText = memo(
  function WordBoundaryTruncatedText({
    text,
    hoverTitle,
    maxWords,
    className = '',
    ...rest
  }: WordBoundaryTruncatedTextProps): JSX.Element {
    const ref = useRef<HTMLSpanElement | null>(null);
    useWordBoundaryTruncation(ref, text, { hoverTitle, maxWords });
    return (
      <span {...rest} ref={ref} className={`truncate ${className}`}>
        {text}
      </span>
    );
  },
);
