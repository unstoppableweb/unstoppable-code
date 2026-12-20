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
 * Composes `core.activity.bgProcess.stop`, `core.activity.liveBgTasks.list`,
 * and `core.activity.taskOutput.read` for core-daemon (CAN-9912; desktop IPC
 * wiring follows #12932 agent-host flip).
 */
export function createDaemonActivityBgTasksModule(
  options: DaemonActivityBgTasksOptions,
): RuntimeModule {
  return createCoreActivityBgTasksModule({
    getHost: options.getHost,
    os: options.os !== undefined ? options.os : hostOperatingSystem(),
  });
}
