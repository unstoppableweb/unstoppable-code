import { existsSync } from 'node:fs';
import type {
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
  PlatformPowerServices,
} from '@canopy/core-runtime';
import { createExecutionProcessServices } from '../supervision/execution-process';
import { loadExecutionState } from '../supervision/owned-child';
import {
  createHelperPowerServices,
  DARWIN_POWER_HELPER,
  linuxPowerHelper,
} from './helper';
import { createWindowsPowerServices } from './windows';

export interface PowerHostOptions {
  readonly ownedChildPath?: string;
  readonly applicationName?: string;
}

const UNSTAGED = 'Owned child support is not staged on this host.';

export function createPowerServices(
  os: PlatformOperatingSystem,
  host: PowerHostOptions = {},
): PlatformPowerServices {
  if (os === 'win32') {
    const { ownedChildPath } = host;
    return Object.freeze(
      createWindowsPowerServices(() => {
        if (ownedChildPath === undefined) throw new Error(UNSTAGED);
        return loadExecutionState(os, ownedChildPath);
      }),
    );
  }
  let processes: PlatformExecutionProcessServices | undefined;
  const helperProcesses = (): PlatformExecutionProcessServices =>
    (processes ??= createExecutionProcessServices({ os }));
  return Object.freeze(
    createHelperPowerServices(
      os === 'darwin'
        ? DARWIN_POWER_HELPER
        : linuxPowerHelper({
            applicationName: host.applicationName ?? 'Core daemon',
            exists: existsSync,
          }),
      helperProcesses,
    ),
  );
}
