import type { JSX } from 'react';
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  CircleStopIcon,
  CircleXIcon,
  GitMergeIcon,
  QuestionMarkIcon,
  type AppIcon,
} from '../icons/AppIcons';
import {
  STATUS_GLYPHS,
  type StatusGlyphShape,
  type StatusGlyphState,
} from '../lib/status-glyph';
import { ThinkingSpinner } from './ThinkingSpinner';

export type StatusGlyphSize = 12 | 14 | 20;

const STROKE_PX = 1.5;

const BOX_CLASS: Readonly<Record<StatusGlyphSize, string>> = {
  12: 'h-3 w-3',
  14: 'h-3.5 w-3.5',
  20: 'h-5 w-5',
};

const DOT_CLASS: Readonly<Record<StatusGlyphSize, string>> = {
  12: 'h-1.5 w-1.5',
  14: 'h-1.5 w-1.5',
  20: 'h-2 w-2',
};

const ICONS: Readonly<
  Record<Exclude<StatusGlyphShape, 'spinner' | 'dot'>, AppIcon>
> = {
  'circle-help': QuestionMarkIcon,
  'circle-dashed': CircleDashedIcon,
  'circle-check': CircleCheckIcon,
  'git-merge': GitMergeIcon,
  'circle-x': CircleXIcon,
  'circle-pause': CirclePauseIcon,
  'circle-stop': CircleStopIcon,
};

const SPINNER_PX: Readonly<Record<StatusGlyphSize, number>> = {
  12: 11,
  14: 13,
  20: 18,
};

export interface StatusGlyphProps {
  readonly state: StatusGlyphState;
  readonly size?: StatusGlyphSize;
  readonly spinnerSize?: number;
  readonly label?: string;
  readonly className?: string;
  readonly dataTestId?: string;
}

export function StatusGlyph({
  state,
  size = 14,
  spinnerSize,
  label,
  className = '',
  dataTestId,
}: StatusGlyphProps): JSX.Element {
  const spec = STATUS_GLYPHS[state];
  const box = BOX_CLASS[size];
  const spinnerPx = spinnerSize ?? SPINNER_PX[size];
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center ${box} ${spec.ink} ${className}`}
      data-status-glyph={state}
      data-testid={dataTestId}
      {...(label === undefined
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': label })}
    >
      {renderShape(spec.shape, size, spinnerPx)}
    </span>
  );
}

function renderShape(
  shape: StatusGlyphShape,
  size: StatusGlyphSize,
  spinnerSize: number,
): JSX.Element {
  switch (shape) {
    case 'spinner':
      return <ThinkingSpinner sizePx={spinnerSize} tone="secondary" />;
    case 'dot':
      return <span className={`${DOT_CLASS[size]} rounded-full bg-current`} />;
    default: {
      const Icon = ICONS[shape];
      return (
        <Icon
          size={size}
          exactSize={size === 12}
          drawnStrokeWidth={STROKE_PX}
          aria-hidden
        />
      );
    }
  }
}
