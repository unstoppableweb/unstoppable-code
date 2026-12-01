'use client';

import { useRef, type JSX, type ReactNode } from 'react';
import { useEffect } from 'react';

/** Give each step an equal share of the grid's travel past the reading line. */
export function FrontierInteractions({
  children,
  className,
}: {
  children: ReactNode;
  className: string;
}): JSX.Element {
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const cards = Array.from(
      section.querySelectorAll<HTMLElement>('[data-frontier-card]'),
    );
    let frame: number | null = null;
    let activeIndex = -1;
    const setReading = (card: Element, reading: boolean): void => {
      if (reading) card.setAttribute('data-reading', 'true');
      else card.removeAttribute('data-reading');
    };
    const updateReadingStep = (): void => {
      frame = null;
      const first = cards[0];
      const last = cards.at(-1);
      if (!first || !last) return;
      const top = first.getBoundingClientRect().top;
      const height = last.getBoundingClientRect().bottom - top;
      const progress = (window.innerHeight / 3 - top) / height;
      const nextIndex =
        height > 0 && progress >= 0 && progress < 1
          ? Math.floor(progress * cards.length)
          : -1;
      if (nextIndex === activeIndex) return;
      activeIndex = nextIndex;
      cards.forEach((card, index) => setReading(card, index === activeIndex));
    };
    const schedule = (): void => {
      if (frame === null)
        frame = window.requestAnimationFrame(updateReadingStep);
    };
    // Two layout reads per scroll frame, no React renders or idle animation loop.
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(schedule)
        : null;
    observer?.observe(section);
    schedule();
    return () => {
      observer?.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
      for (const card of cards) card.removeAttribute('data-reading');
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);
  return (
    <section
      ref={sectionRef}
      aria-labelledby="home-frontier-heading"
      className={className}
      data-testid="home-frontier-section"
    >
      {children}
    </section>
  );
}
