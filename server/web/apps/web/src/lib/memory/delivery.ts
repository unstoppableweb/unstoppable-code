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
