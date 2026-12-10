import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { OrganizationSuggestedBotsView } from '@canopy/desktop-shared/lib/organization-capabilities';
import { listOrganizationSuggestedBots } from '../organization-capabilities/suggested-bots-host';
import { registerIpcHandler } from './register';

/**
 * The Bots the selected organization suggests (CAN-9817): a read only. The
 * list changes are pushed on `organizationSuggestedBotsChanged`.
 */
export function registerOrganizationSuggestedBotsHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.organizationSuggestedBotsList,
    (): Promise<OrganizationSuggestedBotsView> =>
      listOrganizationSuggestedBots(),
  );
}
