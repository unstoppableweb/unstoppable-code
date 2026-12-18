import type { JSX, ReactNode } from 'react';

/**
 * A QR code's dark modules, for a surface that draws the code itself: `size`
 * modules a side, and `modules` row by row, `1` for dark and `0` for light.
 * Encoding stays with the host (the web server, the desktop renderer), so
 * this package never ships an encoder.
 */
export interface QrMatrix {
  readonly size: number;
  readonly modules: string;
}

/** Modules cleared around `center`, and the mark's size inside them. */
const CENTER_CLEARING = 7;
const CENTER_MARK = 5.5;

/**
 * A QR code drawn as the brand's own mark (Daniil, 2026-12-02: "stylize qr
 * code, like on my reference"): dots in `currentColor`, rounded finder
 * squares, and an optional mark in a cleared centre. Encode at error
 * correction Q when passing `center`: the 7-module clearing stays under 6% of
 * the code, and dots are 0.46 of a module (a decode harness read every Q code
 * at 1x, 1.5x and 2x). Without `className` it fills its parent, which
 * sets the size.
 *
 * `center` is drawn in a 24-unit box (the brand marks' own grid).
 */
export function StyledQrCode({
  matrix,
  label,
  center,
  className,
  'data-testid': dataTestId,
}: {
  readonly matrix: QrMatrix;
  readonly label: string;
  readonly center?: ReactNode;
  readonly className?: string;
  readonly 'data-testid'?: string;
}): JSX.Element {
  const n = matrix.size;
  const dark = (x: number, y: number): boolean =>
    matrix.modules.charCodeAt(y * n + x) === 49;
  const inFinder = (x: number, y: number): boolean =>
    (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  const c0 = Math.floor((n - CENTER_CLEARING) / 2);
  const inCenter = (x: number, y: number): boolean =>
    center !== undefined &&
    x >= c0 &&
    x < c0 + CENTER_CLEARING &&
    y >= c0 &&
    y < c0 + CENTER_CLEARING;
  const dots: JSX.Element[] = [];
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (dark(x, y) && !inFinder(x, y) && !inCenter(x, y)) {
        dots.push(
          <circle cx={x + 0.5} cy={y + 0.5} key={`${x}-${y}`} r={0.46} />,
        );
      }
    }
  }
  const finder = (fx: number, fy: number): JSX.Element => (
    <g key={`f-${fx}-${fy}`}>
      <rect
        fill="none"
        height={6}
        rx={1.75}
        stroke="currentColor"
        strokeWidth={1}
        width={6}
        x={fx + 0.5}
        y={fy + 0.5}
      />
      <rect height={3} rx={0.9} width={3} x={fx + 2} y={fy + 2} />
    </g>
  );
  const offset = c0 + (CENTER_CLEARING - CENTER_MARK) / 2;
  return (
    <svg
      aria-label={label}
      className={className ?? 'block size-full'}
      data-testid={dataTestId}
      fill="currentColor"
      role="img"
      viewBox={`0 0 ${n} ${n}`}
    >
      {dots}
      {finder(0, 0)}
      {finder(n - 7, 0)}
      {finder(0, n - 7)}
      {center !== undefined && (
        <g
          transform={`translate(${offset} ${offset}) scale(${CENTER_MARK / 24})`}
        >
          {center}
        </g>
      )}
    </svg>
  );
}
