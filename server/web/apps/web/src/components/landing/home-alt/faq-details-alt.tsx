'use client';

import { useRef, type JSX, type MouseEvent, type ReactNode } from 'react';

/** Opening takes longer than closing; both on one soft ease-out. */
const OPEN_MS = 360;
const CLOSE_MS = 280;
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

/**
 * A FAQ question that opens and closes by its own height (Daniil,
 * 2026-12-03: "the line and other items aren't being animated when I expand
 * one"). The row grows and shrinks, so the line under it and the questions
 * below glide with it in every browser; the CSS-only height (`::details-content`
 * to `auto`) moves them only where the browser can interpolate to `auto`,
 * and elsewhere they jump.
 *
 * It stays a native `<details>`: without script, or with reduced motion, a
 * click toggles it at once. While it closes it carries `data-closing`, so
 * the sheet can fade the answer and turn the icon back from the start.
 * A click mid-way turns it round from where it is.
 */
export function FaqDetails({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDetailsElement | null>(null);
  const running = useRef<Animation | null>(null);

  const onClick = (event: MouseEvent<HTMLDetailsElement>): void => {
    const details = ref.current;
    const summary = details?.querySelector('summary');
    if (!details || !summary) return;
    if (!(event.target instanceof Node) || !summary.contains(event.target))
      return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    event.preventDefault();

    const closing = details.open && !details.hasAttribute('data-closing');
    // Where it stands now, mid-animation or not; then its resting height.
    const from = details.getBoundingClientRect().height;
    running.current?.cancel();
    let to: number;
    if (closing) {
      details.setAttribute('data-closing', '');
      to = summary.getBoundingClientRect().height;
    } else {
      details.removeAttribute('data-closing');
      details.open = true;
      to = details.getBoundingClientRect().height;
    }
    details.style.overflow = 'clip';
    const animation = details.animate(
      { height: [`${String(from)}px`, `${String(to)}px`] },
      { duration: closing ? CLOSE_MS : OPEN_MS, easing: EASE },
    );
    running.current = animation;
    animation.onfinish = (): void => {
      if (closing) {
        details.open = false;
        details.removeAttribute('data-closing');
      }
      details.style.overflow = '';
      running.current = null;
    };
  };

  return (
    <details ref={ref} className={className} onClick={onClick}>
      {children}
    </details>
  );
}
