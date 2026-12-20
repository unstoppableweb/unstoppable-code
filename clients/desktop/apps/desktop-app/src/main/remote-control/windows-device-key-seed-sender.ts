import { BRAND } from '@canopy/brand/current';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';

function internalX64Build(): boolean {
  try {
    return (
      compiledBuildIdentity(BRAND.id).build === 'internal' &&
      process.arch === 'x64'
    );
  } catch {
    return false;
  }
}

/**
 * CAN-5865 q-11 route B: whether Windows builds seal the Remote Control device
 * key into the daemon vault. On only for internal x64 builds (L10c), the one
 * Windows package internal-release.yml signs; widen it only after a signed
 * run on the Windows runner covers the new flavor or architecture. Read from
 * the bundled build identity and the binary's own architecture, never an
 * environment variable. The single owner of the flavor and architecture gate:
 * callers add only their operating-system check.
 */
export const WINDOWS_DEVICE_KEY_SEED_SENDER: boolean = internalX64Build();
