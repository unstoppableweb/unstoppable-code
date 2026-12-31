'use client';

import { useEffect, useRef, type JSX } from 'react';
import styles from '../home/provider-blocks.module.css';
import altStyles from './unstoppable-home-alt.module.css';

const NEAR_VIEWPORT_MARGIN = '100% 0px';

export function ProviderBlocks({
  textId,
  marksId,
}: {
  textId: string;
  marksId: string;
}): JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    let stop: (() => void) | undefined;
    let cancelled = false;
    const begin = (): void => {
      const text = document.getElementById(textId);
      const marks = document.getElementById(marksId);
      const grid = text?.parentElement?.parentElement;
      if (!grid || !text || !marks) return;
      void import('./provider-blocks-engine-alt').then((engine) => {
        if (cancelled) return;
        stop = engine.mountProviderBlocks({
          box,
          grid,
          text,
          marks: [...marks.children].filter(
            (child): child is HTMLElement => child instanceof HTMLElement,
          ),
          classes: {
            tile: styles.tile ?? '',
            body: styles.body ?? '',
            shape: styles.shape ?? '',
            mark: styles.mark ?? '',
            lines: styles.lines ?? '',
            label: altStyles.blocksLabel ?? '',
          },
          reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)')
            .matches,
        });
      });
    };
    const near = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        near.disconnect();
        begin();
      },
      { rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    near.observe(box);
    return (): void => {
      cancelled = true;
      near.disconnect();
      stop?.();
    };
  }, [textId, marksId]);
  return (
    <div
      ref={boxRef}
      className={`${styles.box ?? ''} ${altStyles.blocks ?? ''} ${altStyles.blocksStrip ?? ''}`}
      aria-hidden="true"
      data-landing-guide-block=""
    />
  );
}
