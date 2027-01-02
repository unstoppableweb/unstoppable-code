import { existsSync } from 'node:fs';
import type {
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
  PlatformTrashServices,
} from '@canopy/core-runtime';
import { createExecutionProcessServices } from '../supervision/execution-process';
import { loadRecycleItem } from '../supervision/owned-child';
import { darwinTrashAttempt } from './darwin';
import { linuxTrashBackend } from './linux';
import {
  createTrashServices,
  type TrashAttempter,
  type TrashBackend,
} from './trash';
import { windowsTrashBackend } from './windows';

export interface NativeTrashOptions {
  readonly ownedChildPath?: string;
}

export function createNativeTrashServices(
  os: PlatformOperatingSystem,
  options: NativeTrashOptions = {},
): PlatformTrashServices {
  let processes: PlatformExecutionProcessServices | undefined;
  const helperProcesses = (): PlatformExecutionProcessServices =>
    (processes ??= createExecutionProcessServices({ os }));
  let backend: TrashBackend;
  if (os === 'darwin') {
    backend = (): TrashAttempter => (entry) =>
      darwinTrashAttempt(helperProcesses(), entry);
  } else if (os === 'linux') {
    backend = linuxTrashBackend({
      exists: existsSync,
      processes: helperProcesses,
      environment: () => process.env,
    });
  } else {
    const { ownedChildPath } = options;
    backend = windowsTrashBackend(
      ownedChildPath === undefined
        ? null
        : (): ((path: string) => Promise<unknown>) =>
            loadRecycleItem(os, ownedChildPath),
    );
  }
  return Object.freeze(createTrashServices(os, backend));
}
