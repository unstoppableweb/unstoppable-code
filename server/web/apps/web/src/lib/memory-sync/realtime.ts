import {
  MEMORY_SYNC_REALTIME_EVENT_TYPE,
  type MemorySyncRealtimeSignal,
} from '@canopy/protocol/memory-sync';
import { loggerFor } from '@/lib/logger';
import { publishRealtimeEvent } from '@/lib/realtime/publish';

/*
 * The `memory.scope` nudge (CAN-5184, contract section 9.4): after a scope's
 * write commits, its account's devices are told to pull. The signal names the
 * scope and its feed position, never content. Publishing is best effort and
 * never fails the write that triggered it; devices also pull on a timer.
 */

const logger = loggerFor('memory-sync-realtime');

export interface MemoryScopeSignalInput {
  readonly userId: number;
  readonly scopeId: string;
  readonly seq: bigint | string;
  readonly reason: MemorySyncRealtimeSignal['reason'];
  readonly at?: Date;
}

export async function publishMemoryScopeSignal(
  input: MemoryScopeSignalInput,
): Promise<void> {
  const occurredAt = input.at ?? new Date();
  const payload: MemorySyncRealtimeSignal = {
    scopeId: input.scopeId,
    seq: input.seq.toString(),
    reason: input.reason,
  };
  try {
    await publishRealtimeEvent(
      { kind: 'owner', ownerType: 'USER', ownerUserId: input.userId },
      {
        type: MEMORY_SYNC_REALTIME_EVENT_TYPE,
        eventId: `${MEMORY_SYNC_REALTIME_EVENT_TYPE}:${input.scopeId}:${payload.seq}:${input.reason}@${occurredAt.toISOString()}`,
        occurredAt,
        payload,
      },
    );
  } catch (error) {
    logger.error('memory_sync.realtime.publish_failed', {
      reason: input.reason,
      error,
    });
  }
}

/** Nudges every scope of the account, for a change that affects them all. */
export async function publishMemoryScopeSignals(
  userId: number,
  scopes: readonly { readonly scopeId: string; readonly seq: bigint }[],
  reason: MemorySyncRealtimeSignal['reason'],
): Promise<void> {
  const at = new Date();
  for (const scope of scopes) {
    await publishMemoryScopeSignal({
      userId,
      scopeId: scope.scopeId,
      seq: scope.seq,
      reason,
      at,
    });
  }
}
