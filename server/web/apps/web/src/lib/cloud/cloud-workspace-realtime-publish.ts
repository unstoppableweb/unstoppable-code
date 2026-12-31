import type { CloudWorkspaceRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { RealtimeEventFilter } from '@/lib/realtime/sse-core';

const logger = loggerFor('cloud/workspace-realtime-publish');

export const CLOUD_WORKSPACE_STREAM_FILTER = {
  type: ['cloud.workspace', 'cloud.attention'],
} as const satisfies RealtimeEventFilter;

export async function publishCloudChatCreated(input: {
  readonly ownerUserId: number;
  readonly workspaceExternalId: string;
  readonly chatExternalId: string;
}): Promise<void> {
  const payload: CloudWorkspaceRealtimeSignal = {
    workspaceId: input.workspaceExternalId,
    chatId: input.chatExternalId,
  };
  try {
    await publishRealtimeEvent(
      { kind: 'owner', ownerType: 'USER', ownerUserId: input.ownerUserId },
      {
        type: 'cloud.workspace',
        eventId: `cloud.workspace:chat-created:${input.chatExternalId}`,
        payload,
      },
    );
  } catch (error) {
    logger.error('Failed to publish cloud.workspace', {
      chatExternalId: input.chatExternalId,
      error,
    });
  }
}
