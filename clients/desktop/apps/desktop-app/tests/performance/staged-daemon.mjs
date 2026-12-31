import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { daemonName } from '../../../../packages/protocol/src/brand.ts';
import { loadBrand } from '../../../../scripts/brand/load-brand.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);

export function stagedDaemonLaunchEnv(buildRoot = repoRoot) {
  const brand = loadBrand(process.env.CANOPY_BRAND ?? 'canopy');
  const executable = path.join(
    buildRoot,
    '.cache',
    'e2e-core-daemon-build',
    `${daemonName(brand)}${process.platform === 'win32' ? '.exe' : ''}`,
  );
  if (!existsSync(executable))
    throw new Error(
      `This scenario needs the E2E core daemon at ${executable}. Run \`CANOPY_E2E_BUILD=1 pnpm run build:core-daemon\` in that checkout first.`,
    );
  return { CANOPY_E2E_STAGED_CORE_DAEMON: '1' };
}
