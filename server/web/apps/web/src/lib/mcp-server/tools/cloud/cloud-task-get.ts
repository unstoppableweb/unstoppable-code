import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskGetInput,
  HostTaskGetResult,
} from '../../host-wire/task-chat';
import { toolError, toolSuccessResult } from '../../tool-errors';
import { resolveCloudTask } from './task-identities';
import { readManagedTask } from './task-read';
export const managedTaskGetRoute: ManagedHostRoute<
  HostTaskGetInput,
  HostTaskGetResult
> = {
  managed: async (input, context) => {
    try {
      const target = await resolveCloudTask(context, input, {
        includeArchived: true,
      });
      if (!target.ok) return target;
      const result = await readManagedTask(context, target);
      const chats = result.chats.slice(0, 50);
      while (
        chats.length > 0 &&
        toolSuccessResult(
          {
            host: 'linux-managed',
            task: result.task,
            chats,
            chatsTruncated: true,
          },
          'Loaded the task.',
        ).isError
      )
        chats.pop();
      return {
        ok: true,
        output: {
          host: 'linux-managed',
          task: result.task,
          chats,
          chatsTruncated: result.chats.length > chats.length,
        },
        text: 'Loaded the task.',
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'The task could not be loaded.'),
      };
    }
  },
};
