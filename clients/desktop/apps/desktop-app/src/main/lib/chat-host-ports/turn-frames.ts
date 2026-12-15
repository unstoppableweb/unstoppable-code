import type { ChatTurnFrameSink } from '@canopy/core-runtime/node/chat/host/turn-frames';
import type { ChatStateService } from '../../services/chat-state-service';

/**
 * The desktop's turn frame sink (CAN-6995): its chat state service as it is.
 * The service satisfies the port structurally, so this adds no wrapper and
 * changes nothing about how it ingests provider events; it is what an agent
 * host composed against the port receives on desktop.
 */
export function desktopChatTurnFrameSink(
  service: ChatStateService,
): ChatTurnFrameSink {
  return service;
}
