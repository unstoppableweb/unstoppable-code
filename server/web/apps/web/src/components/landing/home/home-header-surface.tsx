'use client';

import { useEffect } from 'react';

const HERO_GROUND_STOPS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0.25, 8],
  [0.5, 30],
  [0.75, 65],
  [1, 100],
];

function heroGroundMix(progress: number): number {
  for (let index = 1; index < HERO_GROUND_STOPS.length; index++) {
    const [u1, m1] = HERO_GROUND_STOPS[index] ?? [1, 100];
    const [u0, m0] = HERO_GROUND_STOPS[index - 1] ?? [0, 0];
    if (progress <= u1) return m0 + ((progress - u0) / (u1 - u0)) * (m1 - m0);
  }
  return 100;
}

export function HomeHeaderSurface(): null {
  useEffect(() => {
    const root = document.querySelector('[data-home-root]');
    const header = root?.querySelector('header');
    const hero = root?.querySelector('[data-home-hero]');
    const statement = root?.querySelector('#statement');
    const faq = root?.querySelector('#faq');
    if (!(header instanceof HTMLElement) || !hero || !statement || !faq) {
      return undefined;
    }
    let frame = 0;
    const read = (): void => {
      frame = 0;
      const section =
        parseFloat(
          getComputedStyle(statement).getPropertyValue('--landing-section'),
        ) || 0;
      const edge = header.getBoundingClientRect().bottom - 1;
      const bandStart = statement.getBoundingClientRect().top + section / 2;
      const bandEnd = faq.getBoundingClientRect().top + section;
      if (edge >= bandStart && edge < bandEnd) {
        header.style.setProperty('--uc-page-surface', 'var(--bg-depth)');
        return;
      }
      if (edge >= bandEnd) {
        header.style.removeProperty('--uc-page-surface');
        return;
      }
      const groundTop = -window.scrollY;
      const groundHeight = hero.getBoundingClientRect().bottom - groundTop;
      const progress = Math.min(
        1,
        Math.max(0, (edge - groundTop) / (groundHeight || 1)),
      );
      header.style.setProperty(
        '--uc-page-surface',
        `color-mix(in oklab, var(--bg-depth), var(--bg-primary) ${heroGroundMix(progress).toFixed(1)}%)`,
      );
    };
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return (): void => {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
      header.style.removeProperty('--uc-page-surface');
    };
  }, []);
  return null;
}
