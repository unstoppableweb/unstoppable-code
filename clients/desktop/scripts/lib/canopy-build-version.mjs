/**
 * The build stamp the core daemon and the CLI bundle share, as the desktop
 * app's `__CANOPY_APP_VERSION__` (electron.vite.config.ts), so a host can tell
 * another build's daemon (CAN-4729, CAN-8121).
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} packageVersion  The root package.json version.
 * @returns {string}
 */
export function canopyBuildVersion(env, packageVersion) {
  return env.CANOPY_VERSION?.trim() || packageVersion;
}
