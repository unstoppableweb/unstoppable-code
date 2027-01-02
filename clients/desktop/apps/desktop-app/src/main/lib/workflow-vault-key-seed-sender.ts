import { BRAND } from '@canopy/brand/current';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';

const RELEASE_BUILDS: readonly string[] = Object.freeze([
  'internal',
  'rc',
  'stable',
]);

function readableBuild(): string | null {
  try {
    return compiledBuildIdentity(BRAND.id).build;
  } catch {
    return null;
  }
}

const BUILD = readableBuild();

export const COPILOT_VAULT_BUILD: boolean =
  BUILD !== null && RELEASE_BUILDS.includes(BUILD);

export const WORKFLOW_VAULT_KEY_SEED_SENDER: boolean = BUILD !== null;
