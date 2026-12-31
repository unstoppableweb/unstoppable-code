'use client';

import { useRef, type JSX } from 'react';

export interface SliderProps {
  readonly value: number;
  readonly stops: number;
  readonly label: string;
  readonly valueText?: string;
  readonly disabled?: boolean;
  readonly onChange: (next: number) => void;
  readonly onPreview?: (next: number) => void;
  readonly dataTestId?: string;
}

const THUMB_PX = 28;

function stopLeft(
  index: number,
  stops: number,
  span: '100%' | '100cqw' = '100%',
): string {
  const fraction = stops <= 1 ? 0 : index / (stops - 1);
  return `calc((${span} - ${THUMB_PX}px) * ${fraction})`;
}

export function Slider({
  value,
  stops,
  label,
  valueText,
  disabled = false,
  onChange,
  onPreview,
  dataTestId,
}: SliderProps): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragStopRef = useRef<number | null>(null);
  const clampStop = (next: number): number =>
    Math.min(stops - 1, Math.max(0, next));
  const stopAt = (clientX: number): number => {
    const track = trackRef.current;
    if (!track || stops <= 1) return 0;
    const rect = track.getBoundingClientRect();
    const usable = rect.width - THUMB_PX;
    const offset = clientX - rect.left - THUMB_PX / 2;
    return clampStop(Math.round((offset / usable) * (stops - 1)));
  };
  const land = (): void => {
    const landed = dragStopRef.current;
    dragStopRef.current = null;
    if (landed !== null) onChange(landed);
  };
  const thumbLeft = stopLeft(Math.max(0, value), stops, '100cqw');
  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, stops - 1)}
      aria-valuenow={Math.max(0, value)}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      data-testid={dataTestId}
      className="focus-ring @container relative h-7 w-full cursor-pointer touch-none rounded-full aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
      onPointerDown={(event): void => {
        if (disabled) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragStopRef.current = stopAt(event.clientX);
        onPreview?.(dragStopRef.current);
      }}
      onPointerMove={(event): void => {
        if (disabled) return;
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        dragStopRef.current = stopAt(event.clientX);
        onPreview?.(dragStopRef.current);
      }}
      onPointerUp={land}
      onPointerCancel={land}
      onKeyDown={(event): void => {
        if (disabled) return;
        const step =
          event.key === 'ArrowRight' || event.key === 'ArrowUp'
            ? 1
            : event.key === 'ArrowLeft' || event.key === 'ArrowDown'
              ? -1
              : 0;
        if (step !== 0) {
          event.preventDefault();
          onChange(clampStop(value + step));
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          onChange(event.key === 'Home' ? 0 : stops - 1);
        }
      }}
    >
      <span
        aria-hidden="true"
        className="absolute inset-x-0 top-1/2 h-5 -translate-y-1/2 rounded-full bg-muted"
      />
      <span
        aria-hidden="true"
        className="absolute inset-x-0 top-1/2 h-5 -translate-y-1/2 overflow-hidden rounded-full"
      >
        <span
          className="block h-full w-full rounded-full bg-accent transition-[translate] duration-150 ease-out motion-reduce:transition-none"
          style={{
            translate: `calc(${thumbLeft} + ${THUMB_PX / 2}px - 100%)`,
          }}
        />
      </span>
      {Array.from({ length: stops }, (_, stop) => (
        <span
          key={stop}
          aria-hidden="true"
          className={`absolute top-1/2 h-0.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${
            stop <= value ? 'bg-fg-emphasis/30' : 'bg-fg-tertiary/60'
          }`}
          style={{
            left: `calc(${stopLeft(stop, stops)} + ${THUMB_PX / 2}px)`,
          }}
        />
      ))}
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 h-7 w-7 rounded-full bg-fg-emphasis shadow-lg transition-[translate] duration-150 ease-out motion-reduce:transition-none"
        style={{ translate: thumbLeft }}
      />
    </div>
  );
}
