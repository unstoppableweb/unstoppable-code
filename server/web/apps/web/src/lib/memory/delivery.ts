import {
  MEMORY_DELIVERY_CLIENT_CHAT_ID_MAX_CHARS,
  MEMORY_DELIVERY_CLIENT_ELAPSED_MAX_MS,
  type MemoryDeliveryOutcome,
  type MemoryDropReason,
} from '@canopy/protocol';
import { prisma } from '@/lib/prisma';

export interface RecordMemoryDeliveryInput {
  organizationId: number;
  userId: number;
  searchId: string;
  /** Absent means a legacy client; treated as 'delivered'. */
  outcome?: MemoryDeliveryOutcome;
  dropReason?: MemoryDropReason;
  clientElapsedMs?: number;
  clientChatId?: string;
}

export interface RecordMemoryDeliveryResult {
  recorded: boolean;
}

function clampClientElapsedMs(value: number | undefined): number | null {
  if (value === undefined) return null;
  return Math.min(
    MEMORY_DELIVERY_CLIENT_ELAPSED_MAX_MS,
    Math.max(0, Math.round(value)),
  );
}

function clampClientChatId(value: string | undefined): string | null {
  if (value === undefined) return null;
  return value.slice(0, MEMORY_DELIVERY_CLIENT_CHAT_ID_MAX_CHARS);
}

/**
 * Records the client delivery ack for a search's injected memories with a
 * guarded update, so the write stays idempotent: repeats — and unknown or
 * cross-organization search ids — match zero rows and report
 * `recorded: false`, indistinguishable from one another by design.
 *
 * Precedence rule: `delivered` wins over `dropped`, never the reverse.
 * - A delivered ack matches any row not yet delivered (`deliveredAt: null`
 *   also holds for previously dropped rows, so a delivered ack overwrites a
 *   dropped outcome — this covers ack reordering with the client's retry —
 *   and clears the superseded drop reason). `delivered_at` is set only here
 *   and remains set-once.
 * - A dropped ack matches only rows with no recorded outcome at all: it never
 *   overwrites an existing delivered row (including legacy delivered rows
 *   that carry `delivered_at` without an outcome) or an earlier drop.
 */
export async function recordMemoryDelivery(
  input: RecordMemoryDeliveryInput,
): Promise<RecordMemoryDeliveryResult> {
  const outcome: MemoryDeliveryOutcome = input.outcome ?? 'delivered';
  const deliveryClientMs = clampClientElapsedMs(input.clientElapsedMs);
  const deliveredChatId = clampClientChatId(input.clientChatId);
  const updated =
    outcome === 'delivered'
      ? await prisma.memorySearchLog.updateMany({
          where: {
            id: input.searchId,
            organizationId: input.organizationId,
            userId: input.userId,
            deliveredAt: null,
          },
          data: {
            deliveredAt: new Date(),
            deliveryOutcome: 'delivered',
            deliveryReason: null,
            deliveryClientMs,
            deliveredChatId,
          },
        })
      : await prisma.memorySearchLog.updateMany({
          where: {
            id: input.searchId,
            organizationId: input.organizationId,
            userId: input.userId,
            deliveredAt: null,
            deliveryOutcome: null,
          },
          data: {
            deliveryOutcome: 'dropped',
            deliveryReason: input.dropReason ?? null,
            deliveryClientMs,
            deliveredChatId,
          },
        });
  return { recorded: updated.count > 0 };
}
