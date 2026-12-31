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
