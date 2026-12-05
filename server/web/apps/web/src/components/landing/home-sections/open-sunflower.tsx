'use client';

/**
 * The open source band's picture (Daniil, 2026-12-03: "let's also try
 * sunflower", then "make it default over emission"): the round 6 lab's "Sunflower,
 * off-card" (`r6-geometry/src/g-g4.js`, `sunf` with `sc: 13`), its centre on
 * the band's source so the lower half of the disc fills the band. Points
 * seated on the golden angle, a wave of light running outward through them
 * and the whole disc turning slowly.
 *
 * A canvas, as in the lab: a thousand points a frame. It draws only while
 * the band is shown and on screen, and holds one still frame under reduced
 * motion. The ink is the element's own colour, so it follows the theme.
 */
import { useEffect, useRef, type JSX } from 'react';
import styles from './home-open.module.css';

/** The golden angle, in radians. */
const GOLDEN_ANGLE = 2.399963;
/** How far apart the seats are on the full band: the lab's `sc`. */
const SPACING = 13;
/** The band's full reach; a narrower band packs its seats closer, down to this. */
const FULL_REACH = 600;
const MIN_SPACING = 7;
/** The disc's centre stands this share of its reach over the band's top, so
 * the band crops it to a cap (Daniil, 2026-12-03: "crop it more (move
 * higher)"). */
const RISE = 0.3;
/** The cap then sits this much lower (Daniil, 2026-12-03: "move 16px
 * lower"). */
const DROP = 16;
/** The least room left under the cap's lowest point. */
const FOOT = 16;
/** Dots are drawn in this many steps of ink, one path each. */
const INK_STEPS = 8;
/** The frame shown when nothing moves. */
const STILL_TIME = 2;

/** One seat in this many takes the accent (Daniil, 2026-12-03: "add 1% of
 * dots to be blue"). */
const ACCENT_EVERY = 100;

/** An accent seat is all accent from this much of the wave up; under it the
 * accent leaves in step with the light, down to a plain grey point. */
const ACCENT_FULL = 0.8;

/** Whether a seat is an accent one: a fixed scatter, so the same seats keep
 * the colour from frame to frame and no spiral arm shows in them. */
function isAccent(index: number): boolean {
  return (Math.imul(index, 2654435761) >>> 8) % ACCENT_EVERY === 0;
}

function draw(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  ink: string,
  accent: string,
): void {
  context.clearRect(0, 0, width, height);
  const reach = width / 2;
  const spacing = Math.max(MIN_SPACING, (SPACING * reach) / FULL_REACH);
  // The lab's dot size for a spacing: `min(1.4, sc / 9.4)`.
  const dotScale = Math.min(1.4, spacing / 9.4);
  const count = Math.ceil((reach / spacing) ** 2);
  // Raised further where the band is low for its width (a wide phone), so
  // the cap's round edge always ends inside the band (Daniil, 2026-12-03:
  // "so it's not being cropped at the bottom").
  const rise = Math.max(reach * RISE - DROP, reach - (height - FOOT));
  const paths = Array.from({ length: INK_STEPS }, () => new Path2D());
  // An accent seat is lit and sized by the wave exactly as the others are:
  // large and bright on the crest, a small grey point in the trough. Only
  // its colour differs, the accent arriving with the light and leaving with
  // it (Daniil, 2026-12-03: "same behaviour just like white ones have,
  // including how they are being transformed back to grey small dots").
  const accents: { path: Path2D; light: number; share: number }[] = [];
  for (let index = 1; index <= count; index++) {
    const radius = spacing * Math.sqrt(index);
    const angle = index * GOLDEN_ANGLE + time * 0.02;
    const y = Math.sin(angle) * radius - rise;
    if (y < -4 || y > height + 4) continue;
    const x = reach + Math.cos(angle) * radius;
    // The wave keeps its count of crests across a narrower band.
    const wave =
      (0.5 +
        0.5 * Math.sin((radius * 0.035 * SPACING) / spacing - time * 0.8)) **
      2;
    const step = Math.min(INK_STEPS - 1, Math.floor(wave * INK_STEPS));
    const size = (1.1 + 1.9 * wave) * dotScale;
    if (isAccent(index)) {
      const dot = new Path2D();
      dot.arc(x, y, size, 0, Math.PI * 2);
      accents.push({
        path: dot,
        light: 0.22 + 0.78 * wave,
        share: Math.min(1, wave / ACCENT_FULL),
      });
      continue;
    }
    const path = paths[step];
    if (!path) continue;
    path.moveTo(x + size, y);
    path.arc(x, y, size, 0, Math.PI * 2);
  }
  context.fillStyle = ink;
  paths.forEach((path, step) => {
    // The lab's ink: 0.22 for the faintest point, 1 for the brightest.
    context.globalAlpha = 0.22 + 0.78 * ((step + 0.5) / INK_STEPS);
    context.fill(path);
  });
  for (const dot of accents) {
    context.fillStyle = ink;
    context.globalAlpha = dot.light * (1 - dot.share);
    context.fill(dot.path);
    context.fillStyle = accent;
    context.globalAlpha = dot.light * dot.share;
    context.fill(dot.path);
  }
  context.globalAlpha = 1;
}

export function OpenSunflower(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    // In Display P3 where the screen has it, so the accent is the real one
    // and not its sRGB stand-in; elsewhere the option is ignored.
    const context = canvas?.getContext('2d', { colorSpace: 'display-p3' });
    if (!canvas || !context) return undefined;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let width = 0;
    let height = 0;
    let frame = 0;
    let visible = false;
    const start = performance.now();

    // The canvas's own pixels follow the screen's density, checked on every
    // frame: zooming the page or moving the window to another screen changes
    // the density without resizing the box, and a canvas left at the old one
    // draws the disc too large and cuts it.
    const paint = (time: number): void => {
      if (width === 0 || height === 0) return;
      const ratio = window.devicePixelRatio || 1;
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const style = getComputedStyle(canvas);
      draw(
        context,
        width,
        height,
        time,
        style.color,
        style.textDecorationColor,
      );
    };

    const tick = (now: number): void => {
      paint(STILL_TIME + (now - start) / 1000);
      frame = requestAnimationFrame(tick);
    };

    const run = (): void => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!visible) return;
      if (reducedMotion.matches) paint(STILL_TIME);
      else frame = requestAnimationFrame(tick);
    };

    const resize = new ResizeObserver(() => {
      // The laid-out size, which page zoom and transforms leave alone.
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      if (frame === 0) paint(STILL_TIME);
    });
    resize.observe(canvas);

    const watch = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      run();
    });
    watch.observe(canvas);

    // A zoom reaches a still disc through the window's resize.
    const repaintStill = (): void => {
      if (frame === 0) paint(STILL_TIME);
    };
    window.addEventListener('resize', repaintStill);

    reducedMotion.addEventListener('change', run);
    return () => {
      window.removeEventListener('resize', repaintStill);
      cancelAnimationFrame(frame);
      resize.disconnect();
      watch.disconnect();
      reducedMotion.removeEventListener('change', run);
    };
  }, []);

  return (
    <span className={styles.sunflower}>
      <canvas ref={canvasRef} aria-hidden="true" />
    </span>
  );
}
