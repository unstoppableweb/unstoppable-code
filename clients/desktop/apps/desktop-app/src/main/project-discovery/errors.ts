import { DiscoveryError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';

export {
  DiscoveryError,
  TaskChatSettingsUnservedError,
} from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';

export class UnreadProjectError extends DiscoveryError {
  public constructor() {
    super('not_found', 'Project was not found.');
  }
}
