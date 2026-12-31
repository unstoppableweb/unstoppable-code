'use client';

import { useEffect, useRef, type JSX } from 'react';
import styles from './home-open.module.css';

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
  const dotScale = Math.min(1.4, spacing / 9.4);
  const count = Math.ceil((reach / spacing) ** 2);
  const rise = Math.max(reach * RISE - DROP, reach - (height - FOOT));
  const paths = Array.from({ length: INK_STEPS }, () => new Path2D());
  const accents: { path: Path2D; light: number; share: number }[] = [];
  for (let index = 1; index <= count; index++) {
    const radius = spacing * Math.sqrt(index);
    const angle = index * GOLDEN_ANGLE + time * 0.02;
    const y = Math.sin(angle) * radius - rise;
    if (y < -4 || y > height + 4) continue;
    const x = reach + Math.cos(angle) * radius;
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
    const context = canvas?.getContext('2d', { colorSpace: 'display-p3' });
    if (!canvas || !context) return undefined;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let width = 0;
    let height = 0;
    let frame = 0;
    let visible = false;
    const start = performance.now();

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
