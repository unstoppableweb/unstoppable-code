/**
 * The two widths a control in a Settings row takes (Daniil, 2026-11-25), so
 * the controls down a page line up on one of two right-aligned columns:
 *
 * - `compact`, 144px: a dropdown of short choices, a number, a short code.
 * - `wide`, 288px (two compact columns): a text field (a name, a path, a
 *   token), a text area, and a dropdown whose choices are long.
 *
 * A dropdown inside a sentence (`fit`) and a control that fills a column the
 * caller sizes (`fill`) are the exceptions, set where they are used.
 */
export type SettingsControlWidth = 'compact' | 'wide';

export const SETTINGS_CONTROL_WIDTH_CLASS: Readonly<
  Record<SettingsControlWidth, string>
> = {
  compact: 'w-36',
  wide: 'w-72',
};
