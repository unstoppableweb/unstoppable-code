export type { BrandBuildIdentity } from '@canopy/protocol/brand';
import type { ProductBuild } from '@canopy/protocol/brand';
import type { PlatformPermissionCause } from '../platform/platform-services';

export type InternalRootStartupState =
  | 'fresh'
  | 'required'
  | 'stable-owned'
  | 'incomplete'
  | 'complete'
  | 'unsupported';

export type BuildStorageRefusalReason =
  | 'internal-migration-required'
  | 'internal-migration-stable-owned'
  | 'internal-migration-incomplete'
  | 'internal-migration-unsupported'
  | 'secure-relocation-required'
  | 'secure-relocation-conflict'
  | 'secure-relocation-unsafe'
  | 'data-folder-setting-unusable';

export class BuildStorageStartupRefused extends Error {
  override readonly name = 'BuildStorageStartupRefused';
  constructor(
    readonly reason: BuildStorageRefusalReason,
    recovery: string,
    readonly privacy?: PlatformPermissionCause,
  ) {
    super(recovery);
  }
}

export const buildStorageRefusalDiagnostic = (
  error: BuildStorageStartupRefused,
): string =>
  error.privacy === undefined
    ? ''
    : `Diagnostic: ${error.reason}, a folder or file is not private (${error.privacy}).\n`;

export function assertBuildStorageStartup(options: {
  readonly build: ProductBuild;
  readonly internalState: InternalRootStartupState;
  readonly migrationCommand?: string;
}): void {
  if (options.build !== 'internal') return;
  const state = options.internalState;
  if (state === 'fresh' || state === 'complete') return;
  if (!options.migrationCommand) {
    throw new BuildStorageStartupRefused(
      `internal-migration-${state}`,
      state === 'stable-owned'
        ? "Couldn't start the internal build because secure storage belongs to the stable build. Keep both installations unchanged and contact support with this message."
        : state === 'required'
          ? 'This install needs an internal data migration; contact support with this message.'
          : `This install has ${state} internal migration data; contact support with this message.`,
    );
  }
  const freshStartCommand = `${options.migrationCommand.replace(/ --apply(?: --declare-internal)?$/, '')} --skip-migration`;
  if (state === 'stable-owned')
    throw new BuildStorageStartupRefused(
      'internal-migration-stable-owned',
      `Couldn't start the internal build because secure storage belongs to the stable build. Keep both installations unchanged and ask a teammate for assisted recovery, or run ${freshStartCommand} to start with an empty internal folder. See docs/internal-root-migration.md.`,
    );
  const reason =
    state === 'required'
      ? 'required'
      : state === 'incomplete'
        ? 'incomplete'
        : 'unsupported';
  throw new BuildStorageStartupRefused(
    `internal-migration-${reason}`,
    `Internal data migration is ${reason}. Quit all app, CLI and daemon processes, then run ${options.migrationCommand}. To start with an empty internal folder instead, run ${freshStartCommand} (only before a migration starts). See docs/internal-root-migration.md.`,
  );
}

export function assertDaemonSecureStorageReady(options: {
  readonly historicalPresent: boolean;
  readonly nestedPresent: boolean;
}): void {
  if (!options.historicalPresent) return;
  throw new BuildStorageStartupRefused(
    options.nestedPresent
      ? 'secure-relocation-conflict'
      : 'secure-relocation-required',
    options.nestedPresent
      ? 'Both secure folders exist. Quit all app, CLI and daemon processes and resolve the conflict explicitly; neither folder was changed.'
      : 'Secure storage must move before the daemon can start. Quit all app, CLI and daemon processes, then start the app or CLI first.',
  );
}
