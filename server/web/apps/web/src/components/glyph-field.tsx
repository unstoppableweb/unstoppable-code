import { ProductPreviewGlow } from '@canopy/ui-shared/components/ProductPreviewParts';
import type { JSX } from 'react';

const GLYPHS = '{}[]()<>/$#%*+=;:.|~^';

/**
 * Deterministic LCG so the glyph field is stable across renders: identical
 * SSR and hydration output, and reproducible render tests.
 */
function seededRandom(seed: number): () => number {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
}

/** The landing hero's off-center fade: clear where the headline sits. */
const HERO_MASK =
  '[mask-image:radial-gradient(ellipse_70%_70%_at_30%_35%,transparent_25%,black_75%)]';

/**
 * Shared decorative backdrop: a sparse full-bleed field of faint terminal
 * glyphs that gently twinkle (CSS-only `glyph-twinkle` animation defined in
 * globals.css, static under prefers-reduced-motion). Rows are generated wide
 * enough (~3100px of monospace text) to cover ultrawide viewports; overflow
 * clipping keeps character size fixed as the window resizes — no stretching.
 *
 * This is the one source of the glyph theme. Surfaces tune it via props
 * instead of reimplementing it: the landing hero uses the defaults plus
 * `glow`, the login page clears the center for its card, and the dashboard
 * runs it fainter with a downward fade.
 */
export function GlyphBackdrop({
  glyphClassName = 'fg-primary/10',
  maskClassName = HERO_MASK,
  glow = false,
  rows = 30,
}: {
  /** Tailwind color/opacity utilities for the glyph text. */
  glyphClassName?: string;
  /** Arbitrary-value mask utility controlling where the field fades. */
  maskClassName?: string;
  /** Brand glow pinned to the content column's top-right corner. */
  glow?: boolean;
  /** Row count (24px line height each); raise for taller surfaces. */
  rows?: number;
}): JSX.Element {
  const rand = seededRandom(1337);
  const rendered = [];
  for (let row = 0; row < rows; row++) {
    const chunks = [];
    for (let chunk = 0; chunk < 36; chunk++) {
      let text = '';
      for (let i = 0; i < 12; i++) {
        text +=
          rand() < 0.78 ? ' ' : GLYPHS[Math.floor(rand() * GLYPHS.length)];
      }
      chunks.push(
        <span
          key={chunk}
          className="glyph-twinkle"
          style={{
            animationDelay: `${(rand() * 8).toFixed(2)}s`,
            animationDuration: `${(4 + rand() * 7).toFixed(2)}s`,
          }}
        >
          {text}
        </span>,
      );
    }
    rendered.push(
      <div key={row} className="whitespace-pre">
        {chunks}
      </div>,
    );
  }
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 select-none overflow-hidden"
    >
      <div
        className={`absolute inset-0 font-mono text-xs leading-6 ${glyphClassName} ${maskClassName}`}
      >
        {rendered}
      </div>
      {glow && (
        <div className="relative mx-auto h-full w-full max-w-6xl">
          <ProductPreviewGlow />
        </div>
      )}
    </div>
  );
}
