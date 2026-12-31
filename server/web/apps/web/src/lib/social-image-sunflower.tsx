import type { ReactElement } from 'react';

const GOLDEN_ANGLE = 2.399963;
const SPACING = 13;
const FULL_REACH = 600;
const MIN_SPACING = 7;
const RISE = 0.3;
const DROP = 16;
const FOOT = 16;
const INK_STEPS = 8;
const STILL_TIME = 2;
const ACCENT_EVERY = 100;
const ACCENT_FULL = 0.8;

function isAccent(index: number): boolean {
  return (Math.imul(index, 2654435761) >>> 8) % ACCENT_EVERY === 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export function SocialImageSunflower({
  span,
  depth,
  visibleSpan,
  ink,
  accent,
  left,
  top,
}: {
  span: number;
  depth: number;
  visibleSpan: number;
  ink: string;
  accent: string;
  left: number;
  top: number;
}): ReactElement {
  const reach = span / 2;
  const spacing = Math.max(MIN_SPACING, (SPACING * reach) / FULL_REACH);
  const dotScale = Math.min(1.4, spacing / 9.4);
  const count = Math.ceil((reach / spacing) ** 2);
  const rise = Math.max(reach * RISE - DROP, reach - (depth - FOOT));
  const cut = (span - visibleSpan) / 2;
  const dots: ReactElement[] = [];
  for (let index = 1; index <= count; index++) {
    const radius = spacing * Math.sqrt(index);
    const angle = index * GOLDEN_ANGLE + STILL_TIME * 0.02;
    const along = reach + Math.cos(angle) * radius - cut;
    const across = Math.sin(angle) * radius - rise;
    if (across < -4 || across > depth + 4) continue;
    if (along < -4 || along > visibleSpan + 4) continue;
    const wave =
      (0.5 +
        0.5 *
          Math.sin((radius * 0.035 * SPACING) / spacing - STILL_TIME * 0.8)) **
      2;
    const size = round((1.1 + 1.9 * wave) * dotScale);
    const cx = round(depth - across);
    const cy = round(along);
    if (isAccent(index)) {
      const light = 0.22 + 0.78 * wave;
      const share = Math.min(1, wave / ACCENT_FULL);
      dots.push(
        <circle
          key={`${index}-ink`}
          cx={cx}
          cy={cy}
          r={size}
          fill={ink}
          fillOpacity={round(light * (1 - share))}
        />,
        <circle
          key={`${index}-accent`}
          cx={cx}
          cy={cy}
          r={size}
          fill={accent}
          fillOpacity={round(light * share)}
        />,
      );
      continue;
    }
    const step = Math.min(INK_STEPS - 1, Math.floor(wave * INK_STEPS));
    dots.push(
      <circle
        key={index}
        cx={cx}
        cy={cy}
        r={size}
        fill={ink}
        fillOpacity={round(0.22 + 0.78 * ((step + 0.5) / INK_STEPS))}
      />,
    );
  }
  return (
    <svg
      width={depth}
      height={visibleSpan}
      viewBox={`0 0 ${depth} ${visibleSpan}`}
      style={{ position: 'absolute', left: `${left}px`, top: `${top}px` }}
    >
      {dots}
    </svg>
  );
}
