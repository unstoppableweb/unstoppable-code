import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostChatSummary,
  HostTaskSummary,
  HostTaskWaitInput,
  HostTaskWaitResult,
} from '../../host-wire/task-chat';
import { toolError } from '../../tool-errors';
import { taskActivityFingerprint } from '../remote/read-support';
import { resolveCloudTask } from './task-identities';
import { readManagedTask } from './task-read';
import { waitForManagedSummary } from './wait-helpers';
export const managedTaskWaitRoute: ManagedHostRoute<
  HostTaskWaitInput,
  HostTaskWaitResult
> = {
  managed: async (input, context) => {
    try {
      const target = await resolveCloudTask(context, input, {
        includeArchived: true,
      });
      if (!target.ok) return target;
      const chatsOf = new WeakMap<HostTaskSummary, HostChatSummary[]>();
      const result = await waitForManagedSummary(
        async () => {
          const current = await resolveCloudTask(context, input, {
            includeArchived: true,
          });
          if (!current.ok) throw new Error('The task could not be read.');
          const read = await readManagedTask(context, current);
          chatsOf.set(read.task, read.chats);
          return read.task;
        },
        input,
        // As on a paired desktop, a change to any of the task's chats counts.
        (task) => taskActivityFingerprint(task, chatsOf.get(task) ?? []),
      );
      return {
        ok: true,
        output: {
          host: 'linux-managed',
          task: result.value,
          changed: result.changed,
          timedOut: result.timedOut,
        },
        text: 'Read task activity.',
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'Task activity could not be read.'),
      };
    }
  },
};
