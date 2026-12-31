import type { KnownSettingsError } from '../../errors';

export const STATISTICS_ERROR_SCOPE = 'settings.organization.statistics';

export const USAGE_KNOWN_LOAD_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 403,
    copy: 'Usage statistics aren’t available to your role in this organization.',
  },
];
