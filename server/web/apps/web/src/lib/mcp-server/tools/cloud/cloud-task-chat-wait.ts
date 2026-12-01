import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskChatWaitInput,
  HostTaskChatWaitResult,
} from '../../host-wire/task-chat';
import { toolError } from '../../tool-errors';
import { resolveCloudTaskChat } from './task-identities';
import { readManagedChat } from './task-read';
import { waitForManagedSummary } from './wait-helpers';
export const managedTaskChatWaitRoute: ManagedHostRoute<
  HostTaskChatWaitInput,
  HostTaskChatWaitResult
> = {
  managed: async (input, context) => {
    try {
      const target = await resolveCloudTaskChat(context, input, {
        includeArchived: true,
      });
      if (!target.ok) return target;
      const result = await waitForManagedSummary(
        async () => (await readManagedChat(context, target, input.chatId)).chat,
        input,
      );
      return {
        ok: true,
        output: {
          host: 'linux-managed',
          chat: result.value,
          changed: result.changed,
          timedOut: result.timedOut,
        },
        text: 'Read chat activity.',
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'Chat activity could not be read.'),
      };
    }
  },
};
