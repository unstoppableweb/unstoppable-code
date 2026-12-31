import type { JSX } from 'react';

export type ThemeSwatchDotProps =
  | {
      /** A named theme: the dot scopes that theme's tokens to itself. */
      readonly theme: string;
      /** Draw the theme's dark mode accent. */
      readonly dark: boolean;
      readonly color?: undefined;
    }
  | {
      /**
       * A literal accent, for a theme with no scope of its own: the default
       * theme is the page without `data-theme`, so its color comes from the
       * brand's swatch.
       */
      readonly color: string;
      readonly theme?: undefined;
      readonly dark?: undefined;
    };

/** The swatch: a filled 8px circle in the current ink. */
const SWATCH = <circle cx="4" cy="4" r="4" fill="currentColor" />;

/**
 * A theme's accent as an 8px swatch, before the theme's name in a picker. It
 * lives with the desktop's Appearance page, not in the shared components:
 * it scopes a named theme with `data-theme`, and only the desktop ships every
 * named theme's tokens (`check-web-theme-usage` rejects it in shared code). A
 * color sample, not a status marker, so it is a small picture rather than
 * the shared `Dot`. Decorative: the name beside it says which theme it is.
 */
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
