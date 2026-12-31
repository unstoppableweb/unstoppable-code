'use client';

import {
  isValidElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
  type ReactNode,
} from 'react';
import { Button } from '../primitives/Button';
import { BubbleCopyBadge } from './BubbleCopyBadge';
import './markdown-overflow.css';

const CODE_COPY_FAILED_ANNOUNCEMENT = "Couldn't copy the code";

// Keep long generated files plain, and wait for streaming updates to settle
// before paying for the grammar chunk and the highlighted spans.
const MAX_HIGHLIGHT_LENGTH = 16_384;
function useHighlightedCode(
  language: string | undefined,
  source: string | undefined,
): ReactNode {
  const [result, setResult] = useState<{
    language: string;
    source: string;
    tokens: ReactNode;
  }>();
  useEffect(() => {
    if (!language || !source || source.length > MAX_HIGHLIGHT_LENGTH) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void import('./markdown-code-highlight')
        .then(({ highlightCode }) => {
          if (cancelled) return;
          const tokens = highlightCode(language, source);
          if (tokens) setResult({ language, source, tokens });
        })
        .catch(() => {
          // A missing chunk or unsupported grammar leaves literal code intact.
        });
    }, 120);
    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [language, source]);
  return result && result.source === source && result.language === language
    ? result.tokens
    : null;
}

/**
 * Shared fenced/indented code-block chrome for markdown surfaces that do not
 * supply a specialized transcript renderer. Inline code never renders through
 * `pre`, so it does not receive a copy affordance.
 *
 * The same badge sits in the header of an assistant's code block and on
 * the corner of other blocks. Keep the language outside the copied text.
 */
export function MarkdownCodeBlock({
  children,
  ...props
}: ComponentPropsWithoutRef<'pre'>): JSX.Element {
  const preRef = useRef<HTMLPreElement>(null);
  // markdown-to-jsx puts the fence language on the child, including when
  // the transcript supplies its own code element for mention handling.
  const code = isValidElement<{ className?: unknown; children?: ReactNode }>(
    children,
  )
    ? children.props
    : undefined;
  const codeClass = code?.className;
  const language =
    typeof codeClass === 'string'
      ? /(?:^|\s)lang(?:uage)?-([\w.+#-]+)(?:\s|$)/i.exec(codeClass)?.[1]
      : undefined;
  const source = typeof code?.children === 'string' ? code.children : undefined;
  const [visible, setVisible] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [wrapped, setWrapped] = useState(false);

  useEffect(() => {
    const pre = preRef.current;
    if (!pre?.closest('[data-role="assistant"] .canopy-transcript-prose'))
      return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        setVisible(true);
      },
      { rootMargin: '200px' },
    );
    observer.observe(pre);
    return (): void => observer.disconnect();
  }, []);

  const tokens = useHighlightedCode(
    visible ? language?.toLowerCase() : undefined,
    source,
  );
  useEffect(() => {
    const pre = preRef.current;
    if (!visible || !pre || wrapped) return;
    const observer = new ResizeObserver(() => {
      setOverflowing(pre.scrollWidth > pre.clientWidth);
    });
    observer.observe(pre);
    if (pre.firstElementChild) observer.observe(pre.firstElementChild);
    return (): void => observer.disconnect();
  }, [visible, wrapped, tokens]);

  // Read at click time: the rendered text is what the person sees.
  const readCode = useCallback(
    (): string => preRef.current?.textContent ?? '',
    [],
  );
  return (
    <div
      className="markdown-code-copy-host relative overflow-visible"
      data-wrapped={wrapped || undefined}
    >
      <span
        data-language={language}
        className="markdown-code-copy-control pointer-events-none absolute -right-2 -top-2 z-30 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100"
      >
        {(wrapped || overflowing) && (
          <Button
            variant="ghost"
            size="compact"
            aria-pressed={wrapped}
            aria-label="Wrap code"
            onClick={() => setWrapped(!wrapped)}
          >
            Wrap
          </Button>
        )}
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
        {tokens ? (
          <code
            className={typeof codeClass === 'string' ? codeClass : undefined}
          >
            {tokens}
          </code>
        ) : (
          children
        )}
      </pre>
    </div>
  );
}
