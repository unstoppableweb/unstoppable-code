// The moved backend imports core-runtime directly, so this shim loads the
// desktop host installers its old desktop-path imports used to load.
import '../lib/chat-storage-host-ports';
import '@canopy/desktop-shared/node/delegation/core-host-ports';
// Install diagnostics without loading the repository's workspace host graph:
// offline Node repair callers also use this backend shim.
import '../lib/chat-host-ports/diagnostics';
export * from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
