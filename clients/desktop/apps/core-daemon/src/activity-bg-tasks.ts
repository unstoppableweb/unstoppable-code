import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreActivityBgTasksModule,
  type CoreActivityBgTasksHost,
} from '@canopy/core-runtime/node/activity/bg-tasks';

export interface DaemonActivityBgTasksOptions {
  readonly getHost: () => CoreActivityBgTasksHost | undefined;
  readonly os?: PlatformOperatingSystem | null;
}

/**
 * Composes the daemon's live background-task host for core-daemon (CAN-9912):
 * `core.activity.bgProcess.stop`, `core.activity.liveBgTasks.list`,
 * `core.activity.taskOutput.read`, and the peer-bound
 * `core.activity.bgTasks.hostRequests` bridge. Without an in-process agent
 * session host (`getHost` answers `undefined`, as on every build until #12932
 * moves agent sessions here), the module asks the launching desktop's agent
 * session host over that bridge.
 */
export function createDaemonActivityBgTasksModule(
  options: DaemonActivityBgTasksOptions,
): RuntimeModule {
  return createCoreActivityBgTasksModule({
    getHost: options.getHost,
    os: options.os !== undefined ? options.os : hostOperatingSystem(),
  });
}
