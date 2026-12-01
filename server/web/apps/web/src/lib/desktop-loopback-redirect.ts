// Keep the legacy path for installed desktop releases; new releases use the
// brand-neutral landing path. Both remain exact loopback-only callbacks.
const LOOPBACK_CALLBACK_PATH =
  '(?:/desktop-connect|/canopy-cloud/oauth/callback)';
const LOOPBACK_REDIRECT_URI_PATTERN = new RegExp(
  `^http://127\\.0\\.0\\.1:([1-9][0-9]{0,4})${LOOPBACK_CALLBACK_PATH}$`,
);

export function validateLoopbackRedirectUri(uri: string): boolean {
  const match = LOOPBACK_REDIRECT_URI_PATTERN.exec(uri);
  if (!match) {
    return false;
  }

  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
