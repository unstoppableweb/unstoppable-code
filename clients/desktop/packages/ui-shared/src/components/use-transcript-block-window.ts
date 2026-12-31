'use client';

import { useMemo, type RefCallback } from 'react';

// Only independently scrolling blocks already clip their contents. Containing
// the prose itself would clip the Copy control, focus rings and link menus.
const CODE_BLOCKS = ':scope > .markdown-code-copy-host > pre';
const BLOCKS = `:scope > .canopy-markdown-table, ${CODE_BLOCKS}`;
const sizes = new WeakMap<
  object,
  { text: string; width: number; heights: number[] }
>();

/**
 * Let the browser skip offscreen tables and code in long replies. Keep real
 * nodes for selection, find, keyboard and accessibility. An unseen reply
 * lays out naturally before the first measurement. An exact revision can
 * reuse those measurements on remount.
 */
export function useTranscriptBlockWindow(
  revision: object | undefined,
  text: string,
): RefCallback<HTMLDivElement> | undefined {
  return useMemo(() => {
    if (
      !revision ||
      text.length < 16_000 ||
      typeof ResizeObserver === 'undefined'
    )
      return undefined;
    return (root: HTMLDivElement | null) => {
      if (!root) return;
      // Markdown images may still be text placeholders when we measure.
      // Keep tables in natural layout if this reply can contain an image.
      const selector = text.includes('![') ? CODE_BLOCKS : BLOCKS;
      const blocks = Array.from(root.querySelectorAll<HTMLElement>(selector));
      if (!blocks.length) return;
      const last = sizes.get(revision);
      let measured =
        last?.text === text && last.heights.length === blocks.length
          ? last
          : undefined;
      const reset = (): void => {
        for (const block of blocks) {
          block.style.removeProperty('content-visibility');
          block.style.removeProperty('contain-intrinsic-block-size');
        }
      };
      const apply = (heights: number[]): void => {
        blocks.forEach((block, index) => {
          if (!heights[index]) return;
          block.style.containIntrinsicBlockSize = `auto ${heights[index]}px`;
          block.style.contentVisibility = 'auto';
        });
      };
      if (measured) apply(measured.heights);
      const heights = new Map<Element, number>();
      let width = 0;
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === root) {
            width = entry.contentRect.width;
          } else if (entry.contentRect.height > 0) {
            heights.set(entry.target, entry.contentRect.height);
          }
        }
        if (width <= 0) return;
        if (measured && width !== measured.width) {
          // A different wrap width needs natural layout. Don't record the
          // old placeholders as new measurements.
          reset();
          observer.disconnect();
          sizes.delete(revision);
          return;
        }
        if (heights.size !== blocks.length) return;
        if (measured) return;
        // A classic horizontal scrollbar takes space outside contentRect.
        // Keep overflowing blocks laid out. Batch reads before style writes.
        const natural = blocks.map((block) =>
          block.scrollWidth > block.clientWidth ? 0 : (heights.get(block) ?? 0),
        );
        measured = { text, width, heights: natural };
        apply(natural);
        sizes.set(revision, measured);
        for (const block of blocks) observer.unobserve(block);
      });
      observer.observe(root);
      if (!measured) {
        for (const block of blocks) observer.observe(block);
      }
      return () => {
        observer.disconnect();
        if (measured) reset();
      };
    };
  }, [revision, text]);
}
