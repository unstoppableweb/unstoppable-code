import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  isDesktopPeerCaller,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreConfigEnvironmentModule,
  createEnvironmentConfigFileStore,
  ENVIRONMENT_CONFIG_FILE_NAME,
} from '@canopy/core-runtime/node/user-environment';
import { CONFIG_GRANTS } from '@canopy/protocol/canopy-core';

/*
 * `core.config.environment.save` on core-daemon (CAN-9905): the sole writer of
 * `<secure>/environments.json` (and best-effort cleanup of the legacy
 * `<data>/environments.json` file after a legacy migration commits).
 *
 * Restricted to the launching desktop's proven peer holding `core.config.write`
 * (checked by the dispatcher grant gate and again inside the module handler).
 */

export function createDaemonEnvironmentConfigModule(options: {
  readonly secureDataRoot: string;
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
}): RuntimeModule {
  const store = createEnvironmentConfigFileStore({
    filePath: join(options.secureDataRoot, ENVIRONMENT_CONFIG_FILE_NAME),
    legacyDataFilePath: join(options.dataRoot, ENVIRONMENT_CONFIG_FILE_NAME),
    platform: {
      os: options.os,
      flushDirectory: (directory) =>
        flushDirectory(directory, { os: options.os }),
    },
  });
  return createCoreConfigEnvironmentModule({
    store,
    authorize: (context) => {
      if (
        !isDesktopPeerCaller(context.caller) ||
        !context.caller.grants.includes(CONFIG_GRANTS.write)
      ) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message:
            'Environment configuration saves are restricted to the launching desktop peer.',
          retry: { kind: 'never' },
        });
      }
    },
  });
}
