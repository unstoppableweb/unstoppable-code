import { cloudItemGroups } from '@/lib/cloud/cloud-item-group-service';
import { CloudItemGroupConflictError } from '@/lib/cloud/cloud-item-group-model';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostProjectGroupListInput,
  HostProjectGroupListResult,
} from '../../host-wire/task-chat';
import { toolError } from '../../tool-errors';
import { truncateReadText } from '../hosts/read-result-budget';
import { mapCloudReadError, resolveCloudProjectById } from './common';

const MAX_GROUPS = 100;
const MAX_GROUP_NAME_CHARACTERS = 128;

export const managedProjectGroupListRoute: ManagedHostRoute<
  HostProjectGroupListInput,
  HostProjectGroupListResult
> = {
  managed: async (input, context) => {
    const project = await resolveCloudProjectById(context, input.projectId);
    if (!project.ok) return project;
    try {
      const state = await cloudItemGroups(
        context.user.id,
        project.workspace.externalId,
      );
      // Members are the project's live sidebar items, one per task.
      const groups = state.groups.slice(0, MAX_GROUPS).map((group) => ({
        name: truncateReadText(group.name, MAX_GROUP_NAME_CHARACTERS),
        color: group.color,
        taskCount: group.memberIds.length,
      }));
      return {
        ok: true,
        output: { host: input.host, groups },
        text: `Loaded ${groups.length} groups.`,
      };
    } catch (error) {
      if (error instanceof CloudItemGroupConflictError) {
        return {
          ok: false,
          error: toolError('unavailable', 'Groups could not be loaded.'),
        };
      }
      return {
        ok: false,
        error: mapCloudReadError(error, {
          notFound: 'This project was not found.',
          unavailable: 'Groups could not be loaded.',
        }),
      };
    }
  },
};
