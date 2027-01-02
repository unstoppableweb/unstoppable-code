import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import {
  createFilesystemScopeResolver,
  readNativeRootIdentity,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '@canopy/protocol/canopy-core';
import { getElectronDaemonFilesContext } from './electron-daemon-access';

let resolver: Promise<FilesystemScopeResolver> | undefined;

export function getDaemonScopeResolver(): Promise<FilesystemScopeResolver> {
  if (resolver) return resolver;
  const pending = getElectronDaemonFilesContext().then((host) =>
    createFilesystemScopeResolver({
      canonicalDataRoot: host.canonicalDataRoot,
      authorityId: host.authorityId,
      targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      coworkManagedDirName: BRAND.storage.projectConfigDirNames[0] ?? '',
      paths: { join, resolve, isAbsolute, sep, basename },
      rootIdentity: readNativeRootIdentity,
    }),
  );
  resolver = pending;
  void pending.catch(() => {
    if (resolver === pending) resolver = undefined;
  });
  return pending;
}
