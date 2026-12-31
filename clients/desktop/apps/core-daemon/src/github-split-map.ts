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

export const CORE_PULL_REQUEST_SPLIT_MAP_CALLER_GRANTS = [
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write,
] as const;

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
