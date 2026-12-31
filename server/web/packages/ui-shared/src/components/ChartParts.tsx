import type { JSX } from 'react';
import { hoverCardSurfaceClassName } from '../primitives/HoverCard';
import { Surface } from '../primitives/Surface';

export type ChartTooltipMarker = 'swatch' | 'line' | 'none';

export interface ChartTooltipEntry {
  readonly name: string;
  readonly value: number;
  readonly dataKey: unknown;
  readonly row: unknown;
}

export interface ChartTooltipProps {
  readonly active?: boolean;
  readonly accessibilityLayer?: boolean;
  readonly label?: unknown;
  readonly payload?: readonly unknown[];
  readonly marker?: ChartTooltipMarker;
  readonly formatValue: (value: number, entry: ChartTooltipEntry) => string;
  readonly formatLabel?: (label: string) => string;
}

function field(source: unknown, key: string): unknown {
  return typeof source === 'object' && source !== null
    ? Reflect.get(source, key)
    : undefined;
}

function markerColor(entry: unknown, marker: ChartTooltipMarker): unknown {
  if (marker === 'none') return undefined;
  return field(entry, marker === 'line' ? 'stroke' : 'color');
}

function labelText(label: unknown): string {
  if (typeof label === 'string') return label;
  return typeof label === 'number' ? String(label) : '';
}

export function ChartTooltip({
  active,
  accessibilityLayer,
  label,
  payload,
  marker = 'swatch',
  formatValue,
  formatLabel,
}: ChartTooltipProps): JSX.Element | null {
  if (!active || !payload || payload.length === 0) return null;
  const title = labelText(label);
  return (
    <div
      className={hoverCardSurfaceClassName({})}
      role={accessibilityLayer ? 'status' : undefined}
      aria-live={accessibilityLayer ? 'assertive' : undefined}
    >
      <div className="flex flex-col gap-1">
        {title ? (
          <div className="font-semibold">
            {formatLabel ? formatLabel(title) : title}
          </div>
        ) : null}
        {payload.map((entry, index) => {
          const name = field(entry, 'name');
          const value = Number(field(entry, 'value'));
          const color = markerColor(entry, marker);
          const row: ChartTooltipEntry = {
            name: typeof name === 'string' ? name : '',
            value: Number.isFinite(value) ? value : 0,
            dataKey: field(entry, 'dataKey'),
            row: field(entry, 'payload'),
          };
          return (
            <div
              key={index}
              className="flex items-center gap-2 whitespace-nowrap"
            >
              {typeof color === 'string' ? (
                <span
                  aria-hidden="true"
                  className={
                    marker === 'line'
                      ? 'inline-block h-0.5 w-3'
                      : 'inline-block h-2 w-2 rounded-sm'
                  }
                  style={{ backgroundColor: color }}
                />
              ) : null}
              <span className="fg-secondary">{row.name}</span>
              <span className="ml-auto pl-2 tabular-nums">
                {formatValue(row.value, row)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface ChartEmptyProps {
  readonly label: string;
  readonly heightPx: number;
  readonly size?: 'default' | 'small';
}

export function ChartEmpty({
  label,
  heightPx,
  size = 'default',
}: ChartEmptyProps): JSX.Element {
  return (
    <div
      className="flex w-full"
      style={{ height: heightPx }}
      data-testid="chart-empty"
    >
      <Surface
        variant="dashed"
        corner={size === 'small' ? '8' : '12'}
        className="w-full"
      >
        <div
          className={`flex h-full items-center justify-center px-4 fg-secondary ${size === 'small' ? 'text-xs' : 'text-s'}`}
        >
          {label}
        </div>
      </Surface>
    </div>
  );
}
