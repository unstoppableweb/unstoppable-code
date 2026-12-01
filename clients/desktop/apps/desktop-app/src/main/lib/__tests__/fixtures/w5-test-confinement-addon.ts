import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * win32: the owned-child addon a real daemon stages beside its commit-log
 * worker for confined capture reads (CAN-5530); without it every capture
 * refuses with `confinement-unavailable`. Matches the native CI addon
 * override and build-owned-child.mjs's default output.
 */
export const W5_TEST_CONFINEMENT_ADDON: string | undefined =
  process.platform === 'win32'
    ? resolve(
        __dirname,
        '../../../../../../..',
        process.env.CANOPY_OWNED_CHILD_ADDON ||
          `.cache/native-owned-child/win32-${process.arch}/core-owned-child.node`,
      )
    : undefined;

/** Fails a suite that captures on win32 at once when the addon is missing. */
export function requireW5TestConfinementAddon(): void {
  if (
    W5_TEST_CONFINEMENT_ADDON !== undefined &&
    !existsSync(W5_TEST_CONFINEMENT_ADDON)
  )
    throw new Error(
      `Missing ${W5_TEST_CONFINEMENT_ADDON}: run pnpm run build:owned-child first`,
    );
}
