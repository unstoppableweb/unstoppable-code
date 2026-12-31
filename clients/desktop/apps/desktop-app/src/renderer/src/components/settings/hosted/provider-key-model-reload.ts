import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsWriteMap,
  SettingsWriteName,
} from '@canopy/protocol/settings';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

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
        void import('@/stores/chat/web-core')
          .then((webCore) => webCore.reloadAllWebCoreModels())
          .catch(reportClientAppError);
      return result;
    },
    subscribe: (scope, listener) => client.subscribe(scope, listener),
  };
}
