'use client';

import { useRef, type JSX, type MouseEvent, type ReactNode } from 'react';

const OPEN_MS = 360;
const CLOSE_MS = 280;
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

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
