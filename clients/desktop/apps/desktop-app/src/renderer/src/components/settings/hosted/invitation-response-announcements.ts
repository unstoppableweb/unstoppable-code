import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsWriteMap,
  SettingsWriteName,
} from '@canopy/protocol/settings';
import { announceCanopyCloudAccountChanged } from '@/lib/canopyCloudAccountChange';

export function withInvitationResponseAnnouncements(
  client: AccountOrganizationSettingsClient,
): AccountOrganizationSettingsClient {
  return {
    read: (operation, input) => client.read(operation, input),
    async write<K extends SettingsWriteName>(
      operation: K,
      input: SettingsWriteMap[K]['input'],
    ): Promise<SettingsWriteMap[K]['result']> {
      const result = await client.write(operation, input);
      if (operation === 'organization.invitations.respond')
        announceCanopyCloudAccountChanged('same-account-refresh');
      return result;
    },
    subscribe: (scope, listener) => client.subscribe(scope, listener),
  };
}
