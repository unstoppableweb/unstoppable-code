import type { RuntimeModule } from '@canopy/core-runtime';
import type { FilesystemScopeResolver } from '@canopy/core-runtime/node';
import type { ReadOnlyDirectoryInputs } from '@canopy/core-runtime/node/filesystem/read-only-directory-inputs';
import {
  type LiveShareChatSource,
  type LiveShareCommentStore,
  createLiveShareAdmission,
  createLiveShareCommentModule,
  createLiveShareFileScope,
  createLiveShareHostGrantStore,
  createLiveShareHostModule,
  createLiveShareTranscriptModule,
} from '@canopy/core-runtime/node/live-share';
import {
  createDaemonFilesystemWatch,
  type DaemonFilesystemWatchOptions,
} from './filesystem-watch';

export function createDaemonLiveShareHostModules(options: {
  readonly dataRoot: string;
  readonly resolveScope: FilesystemScopeResolver;
  readonly directoryInputs: ReadOnlyDirectoryInputs;
  readonly watch?: DaemonFilesystemWatchOptions;
  readonly coworkManagedDirName: string;
  readonly comments: LiveShareCommentStore;
  readonly warn?: (message: string, details?: unknown) => void;
  readonly chats?: LiveShareChatSource;
}): {
  readonly host: RuntimeModule;
  readonly comments: RuntimeModule;
  readonly transcript?: RuntimeModule;
} {
  const store = createLiveShareHostGrantStore({
    dataRoot: options.dataRoot,
    ...(options.warn && { log: options.warn }),
  });
  const files = createLiveShareFileScope({
    resolveScope: options.resolveScope,
    directoryInputs: options.directoryInputs,
    watch: createDaemonFilesystemWatch(options.resolveScope, options.watch),
    coworkManagedDirName: options.coworkManagedDirName,
  });
  const admit = createLiveShareAdmission({ store, files });
  return {
    host: createLiveShareHostModule({ store, files, admit }),
    comments: createLiveShareCommentModule({
      admit,
      grants: store,
      comments: options.comments,
    }),
    ...(options.chats && {
      transcript: createLiveShareTranscriptModule({
        admit,
        chats: options.chats,
      }),
    }),
  };
}
