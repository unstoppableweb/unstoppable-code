import { useCallback, useId, useRef, type JSX } from 'react';
import { useContinuousMotion } from '../../lib/continuous-motion';
import type { ShapeChoice } from './bot-shapes';

const traces = new WeakMap<ShapeChoice['shape'], Keyframe[]>();

interface BotShapeMarkProps extends ShapeChoice {
  readonly working?: boolean;
}

export function BotShapeMark({
  shape,
  stroke,
  working = false,
}: BotShapeMarkProps): JSX.Element {
  const gradient = useId();
  const path = useRef<SVGPathElement>(null);
  const marker = useRef<SVGCircleElement>(null);
  const start = useCallback((): Animation | undefined => {
    const route = path.current;
    const point = marker.current;
    if (!route?.getTotalLength || !point?.animate) return;
    let frames = traces.get(shape);
    if (!frames) {
      const length = route.getTotalLength();
      const steps = 96;
      frames = Array.from({ length: steps + 1 }, (_, step) => {
        const { x, y } = route.getPointAtLength((length * step) / steps);
        return { transform: `translate(${x}px, ${y}px)` };
      });
      traces.set(shape, frames);
    }
    return point.animate(frames, {
      duration: shape.loop ? 4000 : 2000,
      direction: shape.loop ? 'normal' : 'alternate',
      easing: shape.loop ? 'linear' : 'ease-in-out',
      iterations: Infinity,
    });
  }, [shape]);
  const motion = useContinuousMotion<HTMLSpanElement>(working, start);
  const [restX, restY] = shape.dots[0] ?? [0, 0];
  return (
    <span ref={motion} className="inline-flex size-full" aria-hidden="true">
      <svg
        viewBox="-20 -20 40 40"
        className="size-full"
        data-bot-shape={shape.label.toLowerCase()}
        fill="none"
        strokeWidth={stroke * 1.25}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <defs>
          <linearGradient
            id={gradient}
            gradientUnits="userSpaceOnUse"
            x1="-10"
            y1="13"
            x2="8"
            y2="-12"
          >
            <stop stopColor="currentColor" stopOpacity=".56" />
            <stop offset="1" stopColor="currentColor" />
          </linearGradient>
        </defs>
        <path d={shape.path} stroke={`url(#${gradient})`} />
        {shape.secondaryPath && (
          <path d={shape.secondaryPath} stroke="currentColor" opacity=".72" />
        )}
        {shape.dots.map(([cx, cy]) => (
          <circle
            key={`${cx}/${cy}`}
            cx={cx}
            cy={cy}
            r={1.8}
            fill="currentColor"
          />
        ))}
        {working && (
          <>
            <path ref={path} d={shape.route ?? shape.path} />
            <circle
              ref={marker}
              r={2.5}
              transform={`translate(${restX} ${restY})`}
              fill="var(--fg-primary)"
            />
          </>
        )}
      </svg>
    </span>
  );
}
