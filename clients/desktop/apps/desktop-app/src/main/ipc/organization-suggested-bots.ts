import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { MemberSuggestedBotsView } from '@canopy/desktop-shared/lib/organization-capabilities';
import {
  RemoteSuggestedBotsRequestSchema,
  type RemoteSuggestedBotsReply,
} from '@canopy/protocol/remote-control/suggested-bots';
import {
  listOrganizationSuggestedBots,
  listSuggestedBotsForBrowser,
} from '../organization-capabilities/suggested-bots-host';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { registerIpcHandler } from './register';

/**
 * The Bots the selected organization suggests (CAN-9817), as the member's
 * Bots list shows them (CAN-9818): a read only. The list changes are pushed
 * on `organizationSuggestedBotsChanged`. The member's Hide is
 * `core.catalog.suggestedBots.hide` on the renderer relay. A remote caller
 * (web Remote Control's Bots list, CAN-9877) gets ids and names only.
 */
export function registerOrganizationSuggestedBotsHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.organizationSuggestedBotsList,
    (
      event,
      request: unknown,
    ): Promise<MemberSuggestedBotsView | RemoteSuggestedBotsReply> =>
      isRemoteBridgeSender(event.sender)
        ? listSuggestedBotsForBrowser(
            RemoteSuggestedBotsRequestSchema.parse(request),
          )
        : listOrganizationSuggestedBots(),
  );
}
