import '../lib/chat-host-ports/workspace';
import '../lib/chat-host-ports/repository';
import '../lib/chat-host-ports/diagnostics';
// The moved repository imports core-runtime directly, so this shim loads the
// desktop host installers its old desktop-path imports used to load.
import '../lib/chat-storage-host-ports';
import '@canopy/desktop-shared/node/delegation/core-host-ports';
import './chat-transcript-rewrite-diagnostics';
export * from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
// Legacy migration reaches the repository port, so desktop reaches it only
// through this module, whose port installers above run first (CAN-9199).
export {
  loadLegacyChatMigrationSource,
  migrateLegacyChatScope,
} from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-migration';
