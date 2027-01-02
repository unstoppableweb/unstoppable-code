import { BRAND } from '@canopy/brand/current';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';

const SENDER_BUILDS: readonly string[] = Object.freeze([
  'internal',
  'rc',
  'stable',
]);

function releaseX64Build(): boolean {
  try {
    return (
      SENDER_BUILDS.includes(compiledBuildIdentity(BRAND.id).build) &&
      process.arch === 'x64'
    );
  } catch {
    return false;
  }
}

export const WINDOWS_DEVICE_KEY_SEED_SENDER: boolean = releaseX64Build();
