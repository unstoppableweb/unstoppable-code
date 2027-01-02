import { CORE_WORKSPACE_TASK_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  createProjectTaskLookup,
  type ProjectTaskLookupOptions,
} from './project-task-lookup';

export function createCoreWorkspaceTaskModule(
  options: ProjectTaskLookupOptions,
): RuntimeModule {
  const lookup = createProjectTaskLookup(options);
  return defineRuntimeModule({
    name: 'core.workspace.task',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_WORKSPACE_TASK_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.task.get': ({ workspaceId, taskId }, context) =>
          lookup({ projectId: workspaceId, taskId }, context.signal),
      },
      instructions: {},
      streams: {},
    },
  });
}
