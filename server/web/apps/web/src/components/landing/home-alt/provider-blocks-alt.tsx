'use client';

import { useEffect, useRef, type JSX } from 'react';
import styles from '../home/provider-blocks.module.css';
import altStyles from './unstoppable-home-alt.module.css';

/** How far ahead of the viewport the blocks' code starts loading. */
const NEAR_VIEWPORT_MARGIN = '100% 0px';

/**
 * The providers' blocks under "Bring your own subscriptions"
 * (`./provider-blocks-engine-alt.ts`): a strip as wide as the layout, at
 * every width (four blocks across on a phone). Nothing of the engine loads
 * until the strip is within a screen of the viewport. The marks come from
 * the server, hidden, in `marksId`'s element; the engine copies them into
 * the blocks.
 */
export function ProviderBlocks({
  textId,
  marksId,
}: {
  /**
   * The section's title. It sits in a landing cell of the grid row the
   * blocks align to.
   */
  textId: string;
  /** The hidden element holding one mark per provider. */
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
      // The text's cell, then the grid row that holds it.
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
      // One block to the dev spacing guide, not a block per tile.
      data-landing-guide-block=""
    />
  );
}
