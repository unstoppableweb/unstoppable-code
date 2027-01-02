import type { BotId } from '@canopy/protocol/chat-targets';
import type { LoadedSharedBot } from '@canopy/core-runtime/node/bots/share/inspect-import';
import { provenance as sharedBotProvenance } from '@canopy/core-runtime/node/bots/share/routine-install';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import type { BotInstalledFrom } from '../bot-settings';

export {
  sharedBotCloudId,
  type FetchedSharedBot,
  type SharedBotPluginsOnComputer,
} from '@canopy/core-runtime/node/bots/share/inspect-import';

export function provenance(
  botId: BotId,
  loaded: Pick<LoadedSharedBot, 'source' | 'document' | 'contentHash'>,
  installedName: string,
  installedAt: Date,
): BotInstalledFrom {
  return sharedBotProvenance(botId, loaded, installedName, installedAt, {
    validateCreateRequest: validateAutomationCreateRequest,
    localPromptModelFields,
  });
}
