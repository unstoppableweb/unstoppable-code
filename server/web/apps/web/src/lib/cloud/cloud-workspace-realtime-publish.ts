// ---------------------------------------------------------------------------
// Cloud workspace realtime publishing.
//
// The cloud chat create and fork services call this once a chat is settled,
// whoever created it (the browser, the API, or an agent action), so every
// open client of the owner learns a chat it does not hold exists and
// reloads its projection. The signal carries identifiers only; the projection
// is refetched over its own read path.
//
// Best-effort: publishing must never fail or roll back the create it reports,
// so the entry point logs and swallows its own errors.
//
// SERVER-ONLY.
// ---------------------------------------------------------------------------

import type { CloudWorkspaceRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { RealtimeEventFilter } from '@/lib/realtime/sse-core';

const logger = loggerFor('cloud/workspace-realtime-publish');

/**
 * The owner's cloud stream carries chat creations and, since CAN-5656, chat
 * attention. The stream and the listing's head position must use the same
 * filter, or a resumed stream replays rows the listing already covered.
 */
export const CLOUD_WORKSPACE_STREAM_FILTER = {
  type: ['cloud.workspace', 'cloud.attention'],
} as const satisfies RealtimeEventFilter;

/**
 * Tell the owner's clients a chat now exists in one of their workspaces. The
 * event id is the chat's, so a retried create re-publishes as a no-op.
 */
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
