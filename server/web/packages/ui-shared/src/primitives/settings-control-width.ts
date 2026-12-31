export type SettingsControlWidth = 'compact' | 'wide';

export const SETTINGS_CONTROL_WIDTH_CLASS: Readonly<
  Record<SettingsControlWidth, string>
> = {
  compact: 'w-36',
  wide: 'w-72',
};
