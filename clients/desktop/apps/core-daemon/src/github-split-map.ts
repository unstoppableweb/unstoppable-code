import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCorePullRequestSplitMapModule,
  createSplitMapReader,
  type SplitMapMutationRelease,
  type SplitMapReadTarget,
} from '@canopy/core-runtime/node/github/split-map-read';
import { CORE_PULL_REQUEST_SPLIT_MAP_GRANTS } from '@canopy/protocol/canopy-core';

/** Only the launching desktop's proven peer gets these grants (`connectionCaller`). */
export const CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS = [
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write,
] as const;

/**
 * Pull request split map store (`workspace_split_maps`, CAN-9912 L6):
 * core-daemon is the sole reader and writer on macOS, Linux and Windows.
 */
export function createDaemonGitHubSplitMapModule(options: {
  readonly dataRoot: string;
  readonly os?: PlatformOperatingSystem;
  readonly admitWrite?: (
    target: SplitMapReadTarget,
  ) => Promise<SplitMapMutationRelease> | SplitMapMutationRelease;
  readonly admitDelete?: (
    target: SplitMapReadTarget,
  ) => Promise<SplitMapMutationRelease> | SplitMapMutationRelease;
}): RuntimeModule {
  return createCorePullRequestSplitMapModule(
    createSplitMapReader({
      dataRoot: options.dataRoot,
      ...(options.os !== undefined ? { os: options.os } : {}),
      ...(options.admitWrite !== undefined
        ? { admitWrite: options.admitWrite }
        : {}),
      ...(options.admitDelete !== undefined
        ? { admitDelete: options.admitDelete }
        : {}),
    }),
  );
}
