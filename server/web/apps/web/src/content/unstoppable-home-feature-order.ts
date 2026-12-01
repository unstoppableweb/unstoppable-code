export const HOME_FEATURE_HEADING_LINES = [
  'Less to keep ',
  'in your head',
] as const;

/** Stable identities for the verbatim homepage feature rows. */
export const HOME_FEATURE_ORDER = [
  'tools',
  'review',
  'import',
  'memory',
  'mobile',
  'privacy',
  'ship',
] as const;

export type HomeFeatureId = (typeof HOME_FEATURE_ORDER)[number];
