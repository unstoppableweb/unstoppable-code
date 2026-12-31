import { ProductPreviewGlow } from '@canopy/ui-shared/components/ProductPreviewParts';
import type { JSX } from 'react';

const GLYPHS = '{}[]()<>/$#%*+=;:.|~^';

function seededRandom(seed: number): () => number {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
}

const HERO_MASK =
  '[mask-image:radial-gradient(ellipse_70%_70%_at_30%_35%,transparent_25%,black_75%)]';

export function GlyphBackdrop({
  glyphClassName = 'fg-primary/10',
  maskClassName = HERO_MASK,
  glow = false,
  rows = 30,
}: {
  glyphClassName?: string;
  maskClassName?: string;
  glow?: boolean;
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
