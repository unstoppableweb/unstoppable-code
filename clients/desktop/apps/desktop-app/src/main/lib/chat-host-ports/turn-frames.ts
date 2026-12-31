import type { ChatTurnFrameSink } from '@canopy/core-runtime/node/chat/host/turn-frames';
import type { ChatStateService } from '../../services/chat-state-service';

export function desktopChatTurnFrameSink(
  service: ChatStateService,
): ChatTurnFrameSink {
  return service;
}
