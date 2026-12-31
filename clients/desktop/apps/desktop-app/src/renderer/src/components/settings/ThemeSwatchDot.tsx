import type { JSX } from 'react';

export type ThemeSwatchDotProps =
  | {
      readonly theme: string;
      readonly dark: boolean;
      readonly color?: undefined;
    }
  | {
      readonly color: string;
      readonly theme?: undefined;
      readonly dark?: undefined;
    };

const SWATCH = <circle cx="4" cy="4" r="4" fill="currentColor" />;

export function ThemeSwatchDot(props: ThemeSwatchDotProps): JSX.Element {
  if (props.color !== undefined) {
    return (
      <svg
        aria-hidden="true"
        width="8"
        height="8"
        viewBox="0 0 8 8"
        className="shrink-0"
        style={{ color: props.color }}
      >
        {SWATCH}
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      width="8"
      height="8"
      viewBox="0 0 8 8"
      data-theme={props.theme}
      className={`shrink-0 fg-accent${props.dark ? ' dark' : ''}`}
    >
      {SWATCH}
    </svg>
  );
}
