'use client';

import {
  useCallback,
  useRef,
  type ComponentPropsWithoutRef,
  type JSX,
} from 'react';
import { BubbleCopyBadge } from './BubbleCopyBadge';
import './markdown-overflow.css';

const CODE_COPY_FAILED_ANNOUNCEMENT = "Couldn't copy the code";

/**
 * Shared fenced/indented code-block chrome for markdown surfaces that do not
 * supply a specialized transcript renderer. Inline code never renders through
 * `pre`, so it does not receive a copy affordance.
 *
 * Its Copy is the message bubble's corner badge, on the same corner, so a
 * reply's code and the prompt above it copy the same way.
 */
export function MarkdownCodeBlock({
  children,
  ...props
}: ComponentPropsWithoutRef<'pre'>): JSX.Element {
  const preRef = useRef<HTMLPreElement>(null);
  // Read at click time: the rendered text is what the person sees.
  const readCode = useCallback(
    (): string => preRef.current?.textContent ?? '',
    [],
  );
  return (
    <div className="markdown-code-copy-host relative overflow-visible">
      {/* The hover-reveal + corner positioning live on this span (the
          `.markdown-code-copy-host > .markdown-code-copy-control` rule needs
          a direct child), so the badge inside it keeps its own geometry. */}
      <span className="markdown-code-copy-control pointer-events-none absolute -right-2 -top-2 z-30 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100">
        <BubbleCopyBadge
          copyText={readCode}
          failureAnnouncement={CODE_COPY_FAILED_ANNOUNCEMENT}
        />
      </span>
      <pre
        {...props}
        ref={preRef}
        tabIndex={props.tabIndex ?? 0}
        role={props.role ?? 'group'}
        aria-label={props['aria-label'] ?? 'Code'}
      >
        {children}
      </pre>
    </div>
  );
}
