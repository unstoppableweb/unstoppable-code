import type { KnownSettingsError } from '../errors/settings-error-copy';

export const GITHUB_PICKER_ERROR_COPY = {
  'github-not-connected': 'Connect GitHub first.',
  'github-installation-suspended':
    'The GitHub installation is suspended. Reconnect GitHub first.',
  'github-installation-unavailable':
    "Couldn't use the GitHub installation. Reconnect GitHub first.",
  'github-rate-limited': 'GitHub rate limit reached. Try again in a minute.',
  'github-unavailable': "Couldn't reach GitHub. Try again.",
} as const satisfies Record<string, string>;

export const GITHUB_PICKER_NOT_ADMIN_COPY =
  'Only organization owners and admins can pick repositories.';

export const GITHUB_CONNECT_ERROR_COPY = {
  'github-app-not-configured':
    "GitHub App isn't configured for this environment.",
  'github-unavailable': "Couldn't reach GitHub. Try again.",
  'github-installation-not-found':
    "Couldn't find that GitHub installation. Install the app again.",
  'github-installation-suspended':
    'The GitHub installation is suspended. Unsuspend it on GitHub, then reconnect.',
  'github-sign-in-required': 'Log in with GitHub, then reconnect.',
  'github-installation-not-administered':
    "Your GitHub account doesn't administer that installation. Install the app as an owner of that GitHub account or organization.",
  'github-installation-already-connected':
    'That GitHub installation is already connected to another organization.',
} as const satisfies Record<string, string>;

function knownByCode(
  table: Readonly<Record<string, string>>,
): readonly KnownSettingsError[] {
  return Object.entries(table).map(([serverCode, copy]) => ({
    serverCode,
    copy,
  }));
}

export const GITHUB_PICKER_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  ...knownByCode(GITHUB_PICKER_ERROR_COPY),
  { status: 403, copy: GITHUB_PICKER_NOT_ADMIN_COPY },
];

export const GITHUB_CONNECT_KNOWN_ERRORS: readonly KnownSettingsError[] =
  knownByCode(GITHUB_CONNECT_ERROR_COPY);
