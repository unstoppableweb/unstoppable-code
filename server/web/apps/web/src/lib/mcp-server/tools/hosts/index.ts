import type { ToolDefinition } from '../../types';
import { HOST_CONTENT_TOOLS } from './content-tools';
import { HOST_DISCOVERY_TOOLS } from './discovery-tools';
import { HOST_TASK_TOOLS } from './task-tools';

export { taskGet } from './task-get';
export { taskHookList } from './task-hook-list';
export { taskHookPauseSet } from './task-hook-pause-set';

export const HOST_TOOLS: readonly ToolDefinition[] = [
  ...HOST_DISCOVERY_TOOLS,
  ...HOST_TASK_TOOLS,
  ...HOST_CONTENT_TOOLS,
];
