import { hostPlatformOperatingSystem } from '@canopy/core-platform';
/**
 * Whether RunWithSecrets can run here. It must end everything a command
 * started, so no process keeps the secrets after the call. POSIX gives the
 * command its own process group; Windows needs the command in a job object
 * the call owns (the owned-child backend), which it doesn't use yet, and
 * `taskkill` from an exited shell misses its descendants. Until then the
 * tool is not offered on Windows.
 */
export function isRunWithSecretsSupported(): boolean {
  return hostPlatformOperatingSystem() !== 'win32';
}
