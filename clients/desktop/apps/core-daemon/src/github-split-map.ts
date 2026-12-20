import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCorePullRequestSplitMapModule,
  createSplitMapReader,
} from '@canopy/core-runtime/node/github/split-map-read';
import { CORE_PULL_REQUEST_SPLIT_MAP_GRANTS } from '@canopy/protocol/canopy-core';

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS = [
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read,
] as const;

/**
 * The legacy PR split map read (CAN-9912 row 21, `github:split-pr-get-map`):
 * core-daemon reads `workspace_split_maps` on macOS, Linux and Windows and
 * never writes it; Electron main's split executor stays the writer.
 */
export function createDaemonGitHubSplitMapModule(options: {
  readonly dataRoot: string;
}): RuntimeModule {
  return createCorePullRequestSplitMapModule(
    createSplitMapReader({ dataRoot: options.dataRoot }),
  );
}
