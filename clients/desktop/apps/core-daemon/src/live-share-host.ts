import type { RuntimeModule } from '@canopy/core-runtime';
import type { FilesystemScopeResolver } from '@canopy/core-runtime/node';
import type { ReadOnlyDirectoryInputs } from '@canopy/core-runtime/node/filesystem/read-only-directory-inputs';
import {
  createLiveShareFileScope,
  createLiveShareHostGrantStore,
  createLiveShareHostModule,
} from '@canopy/core-runtime/node/live-share';
import {
  createDaemonFilesystemWatch,
  type DaemonFilesystemWatchOptions,
} from './filesystem-watch';

/**
 * The daemon's live-share host (CAN-10120, docs/live-share.md): the
 * `live_share_host_grants` namespace under this data root, viewer
 * admission, and a viewer's file reads through the live-share scope over
 * the daemon's own trusted filesystem scope readers and watch.
 */
export function createDaemonLiveShareHostModule(options: {
  readonly dataRoot: string;
  readonly resolveScope: FilesystemScopeResolver;
  readonly directoryInputs: ReadOnlyDirectoryInputs;
  readonly watch?: DaemonFilesystemWatchOptions;
  readonly coworkManagedDirName: string;
}): RuntimeModule {
  return createLiveShareHostModule({
    store: createLiveShareHostGrantStore({ dataRoot: options.dataRoot }),
    files: createLiveShareFileScope({
      resolveScope: options.resolveScope,
      directoryInputs: options.directoryInputs,
      watch: createDaemonFilesystemWatch(options.resolveScope, options.watch),
      coworkManagedDirName: options.coworkManagedDirName,
    }),
  });
}
