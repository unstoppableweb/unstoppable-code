import type { ServicePlatform } from '@canopy/core-runtime/node/service/backend';
import { LINKED_LAST_GOOD } from '@canopy/core-runtime/node/service/layout';
import { assertPosixFolderPrivate } from '../posix-folders';
import type { ServiceCommandRunner } from '../system-commands';
import { linuxFolderLookups } from './accounts';
import { linuxCommandRunner } from './command';
import { LINUX_PROCESSES } from './process';
import { createSystemdUserManager } from './systemd-user';
import { LINUX_SERVICE_WORDS } from './words';

export function createLinuxServicePlatform(options: {
  readonly run: ServiceCommandRunner;
  readonly home: string;
  readonly refusalExitCodes: readonly number[];
}): ServicePlatform {
  const run = linuxCommandRunner(options.run);
  const lookups = linuxFolderLookups(run);
  return {
    ...createSystemdUserManager({
      run,
      home: options.home,
      refusalExitCodes: options.refusalExitCodes,
    }),
    layout: { program: 'current', commandLink: true, stateFolder: false },
    lastGood: LINKED_LAST_GOOD,
    folders: {
      assertPrivate: (folder, home) =>
        assertPosixFolderPrivate(folder, home, lookups),
    },
    processes: LINUX_PROCESSES,
    words: LINUX_SERVICE_WORDS,
    statusJson: (ref, state, startup) => ({
      unit: { name: ref.name, ...state.native },
      ...startup.native,
    }),
  };
}
