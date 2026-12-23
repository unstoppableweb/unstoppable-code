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

/**
 * The daemon's live-share host (CAN-10120, docs/live-share.md): the
 * `live_share_host_grants` namespace under this data root, viewer
 * admission, and a viewer's file reads through the live-share scope over
 * the daemon's own trusted filesystem scope readers and watch. Its comment
 * store (`live_share_comments`, CAN-10119) and, where the daemon hosts chat
 * storage, a viewer's chats (`core.liveShareTranscript.*`) admit viewers the
 * same way.
 */
export function createDaemonLiveShareHostModules(options: {
  readonly dataRoot: string;
  readonly resolveScope: FilesystemScopeResolver;
  readonly directoryInputs: ReadOnlyDirectoryInputs;
  readonly watch?: DaemonFilesystemWatchOptions;
  readonly coworkManagedDirName: string;
  /** The comment store, shared with the chat send route's quotes. */
  readonly comments: LiveShareCommentStore;
  readonly warn?: (message: string, details?: unknown) => void;
  /**
   * The owner's chat reads, where this daemon hosts chat storage (CAN-6995):
   * then `core.liveShareTranscript.*` runs here too, admitted by the same
   * grant list (CAN-10172).
   */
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
