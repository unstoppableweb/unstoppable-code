import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsWriteMap,
  SettingsWriteName,
} from '@canopy/protocol/settings';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/**
 * Wraps the Settings client so saving or removing an API key in Cloud chats
 * reads cloud chats' models again: the own-key models a key lists appear or
 * go without a restart. Only a write that resolved reloads; a failed one
 * changed nothing. A key changed on another host is picked up by the next
 * read, not by an open picker.
 */
export function withProviderKeyModelReload(
  client: AccountOrganizationSettingsClient,
): AccountOrganizationSettingsClient {
  return {
    read: (operation, input) => client.read(operation, input),
    async write<K extends SettingsWriteName>(
      operation: K,
      input: SettingsWriteMap[K]['input'],
    ): Promise<SettingsWriteMap[K]['result']> {
      const result = await client.write(operation, input);
      if (
        operation === 'account.settings.model-providers.save' ||
        operation === 'account.settings.model-providers.remove'
      )
        // Loaded on demand: the chat store stays out of the Settings chunk.
        void import('@/stores/chat/web-core')
          .then((webCore) => webCore.reloadAllWebCoreModels())
          .catch(reportClientAppError);
      return result;
    },
    subscribe: (scope, listener) => client.subscribe(scope, listener),
  };
}
