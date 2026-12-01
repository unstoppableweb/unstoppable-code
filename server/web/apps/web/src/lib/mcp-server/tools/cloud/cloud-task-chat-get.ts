import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskChatGetInput,
  HostTaskChatGetResult,
} from '../../host-wire/task-chat';
import { toolError } from '../../tool-errors';
import { resolveCloudTaskChat } from './task-identities';
import { readManagedChat } from './task-read';
import { fitPreviewQueue } from '../hosts/read-result-budget';
export const managedTaskChatGetRoute: ManagedHostRoute<
  HostTaskChatGetInput,
  HostTaskChatGetResult
> = {
  managed: async (input, context) => {
    try {
      const target = await resolveCloudTaskChat(context, input, {
        includeArchived: true,
      });
      if (!target.ok) return target;
      const result = await readManagedChat(context, target, input.chatId);
      const queue = fitPreviewQueue(
        { host: 'linux-managed', chat: result.chat },
        result.queue.slice(0, 100),
        'Loaded the chat.',
      );
      if (queue === null) {
        return {
          ok: false,
          error: toolError(
            'resource_exhausted',
            'The result is larger than this server returns in one call.',
          ),
        };
      }
      return {
        ok: true,
        output: { host: 'linux-managed', chat: result.chat, queue },
        text: 'Loaded the chat.',
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'The chat could not be loaded.'),
      };
    }
  },
};
