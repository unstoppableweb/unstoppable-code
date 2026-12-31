import { BRAND } from '@canopy/brand/current';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';

function internalBuild(): boolean {
  try {
    return compiledBuildIdentity(BRAND.id).build === 'internal';
  } catch {
    return false;
  }
}

/**
 * CAN-10549 (WF-1b): whether macOS and Linux builds seal the workflow data
 * keys into the daemon vault. On only for internal builds (CAN-10604), on
 * every architecture internal-release.yml packages there: the seal is a key
 * derived from the spawn secret, with no architecture-specific code. Windows
 * follows the device key's sender instead. Read from the bundled build
 * identity, never an environment variable. The single owner of this flavor
 * gate: callers add only their operating-system check. Its own module, so
 * importers read `boolean`.
 */
export const WORKFLOW_VAULT_KEY_SEED_SENDER: boolean = internalBuild();
