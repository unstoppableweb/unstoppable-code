import type { WebPostOutcomes } from './web-environment-port';
import type {
  AgentActionReceiptClaim,
  AgentActionReceiptStore,
  AgentActionToolResult,
} from '@canopy/agent-actions';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { WebAgentActionHost } from './host-context';

const logger = loggerFor('agent-actions/receipts');
const RECEIPT_LOCK = 3060;

export const AGENT_ACTION_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const AGENT_ACTION_CLAIM_LEASE_MS = 5 * 60 * 1000;

const toolResultSchema = z.object({
  text: z.string(),
  isError: z.boolean().optional(),
});

function toolResult(value: unknown): AgentActionToolResult | null {
  const parsed = toolResultSchema.safeParse(value);
  if (!parsed.success) return null;
  const { text, isError } = parsed.data;
  return isError === undefined ? { text } : { text, isError };
}

export interface WebReceiptHost {
  readonly user: { readonly id: number };
}

export function createWebAgentActionReceipts<
  H extends WebReceiptHost = WebAgentActionHost,
>(
  options: { now?: () => Date; leaseMs?: number } = {},
): AgentActionReceiptStore<H> {
  const now = options.now ?? ((): Date => new Date());
  const leaseMs = options.leaseMs ?? AGENT_ACTION_CLAIM_LEASE_MS;
  const retentionStart = (at: Date): Date =>
    new Date(at.getTime() - AGENT_ACTION_RECEIPT_RETENTION_MS);

  return {
    claim: (input, call): Promise<AgentActionReceiptClaim> => {
      const userId = call.host.user.id;
      return prisma.$transaction(
        async (tx): Promise<AgentActionReceiptClaim> => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RECEIPT_LOCK}, ${userId})`;
          const at = now();
          let row = await tx.cloudAgentActionReceipt.findFirst({
            where: { userId, idempotencyKey: input.idempotencyKey },
            select: {
              id: true,
              fingerprint: true,
              result: true,
              committedAt: true,
              claimAttemptId: true,
              claimExpiresAt: true,
              uncertainAt: true,
            },
          });
          const liveClaim = (): boolean =>
            row !== null &&
            row.claimAttemptId !== null &&
            row.claimExpiresAt !== null &&
            row.claimExpiresAt > at;
          const markedAt =
            row === null || row.committedAt !== null
              ? null
              : (row.uncertainAt ??
                (row.claimAttemptId !== null && !liveClaim()
                  ? row.claimExpiresAt
                  : null));
          const result =
            row?.committedAt != null && row.committedAt >= retentionStart(at)
              ? toolResult(row.result)
              : null;
          if (
            row !== null &&
            ((row.committedAt !== null && result === null) ||
              (markedAt !== null && markedAt < retentionStart(at)))
          ) {
            await tx.cloudAgentActionReceipt.deleteMany({
              where: { id: row.id },
            });
            row = null;
          }
          const claim = {
            claimAttemptId: input.attemptId,
            claimExpiresAt: new Date(at.getTime() + leaseMs),
            updatedAt: at,
          };
          if (row !== null) {
            if (row.fingerprint !== input.fingerprint) {
              return { status: 'conflict' };
            }
            if (result !== null) return { status: 'committed', result };
            if (liveClaim()) return { status: 'in_progress' };
            await tx.cloudAgentActionReceipt.updateMany({
              where: { id: row.id, committedAt: null },
              data: { ...claim, uncertainAt: markedAt },
            });
            return { status: 'claimed', uncertain: markedAt !== null };
          }
          await tx.cloudAgentActionReceipt.create({
            data: {
              userId,
              idempotencyKey: input.idempotencyKey,
              fingerprint: input.fingerprint,
              ...claim,
              createdAt: at,
            },
            select: { id: true },
          });
          return { status: 'claimed', uncertain: false };
        },
      );
    },
    record: async (input, call): Promise<void> => {
      const userId = call.host.user.id;
      const { text, isError } = input.result;
      const result = isError === undefined ? { text } : { text, isError };
      try {
        await prisma.$transaction(async (tx): Promise<void> => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RECEIPT_LOCK}, ${userId})`;
          const at = now();
          const committed = {
            result,
            committedAt: at,
            claimAttemptId: null,
            claimExpiresAt: null,
            uncertainAt: null,
            updatedAt: at,
          };
          const updated = await tx.cloudAgentActionReceipt.updateMany({
            where: {
              userId,
              idempotencyKey: input.idempotencyKey,
              committedAt: null,
            },
            data: committed,
          });
          if (updated.count === 0) {
            const exists = await tx.cloudAgentActionReceipt.count({
              where: { userId, idempotencyKey: input.idempotencyKey },
            });
            if (exists === 0) {
              await tx.cloudAgentActionReceipt.create({
                data: {
                  userId,
                  idempotencyKey: input.idempotencyKey,
                  fingerprint: input.fingerprint,
                  ...committed,
                  createdAt: at,
                },
                select: { id: true },
              });
            }
          }
          await tx.cloudAgentActionReceipt.deleteMany({
            where: { userId, updatedAt: { lt: retentionStart(at) } },
          });
        });
      } catch (error) {
        logger.warn('agent action result not recorded', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    abandon: async (input, call): Promise<void> => {
      const owned = {
        userId: call.host.user.id,
        idempotencyKey: input.idempotencyKey,
        claimAttemptId: input.attemptId,
        committedAt: null,
      };
      await prisma.$transaction(async (tx): Promise<void> => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RECEIPT_LOCK}, ${owned.userId})`;
        await tx.cloudAgentActionReceipt.deleteMany({
          where: { ...owned, uncertainAt: null },
        });
        await tx.cloudAgentActionReceipt.updateMany({
          where: owned,
          data: {
            claimAttemptId: null,
            claimExpiresAt: null,
            updatedAt: now(),
          },
        });
      });
    },
    markUncertain: async (input, call): Promise<void> => {
      const userId = call.host.user.id;
      await prisma.$transaction(async (tx): Promise<void> => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RECEIPT_LOCK}, ${userId})`;
        const at = now();
        const row = await tx.cloudAgentActionReceipt.findFirst({
          where: { userId, idempotencyKey: input.idempotencyKey },
          select: { id: true, committedAt: true, claimAttemptId: true },
        });
        if (row?.committedAt != null) return;
        if (row === null) {
          await tx.cloudAgentActionReceipt.create({
            data: {
              userId,
              idempotencyKey: input.idempotencyKey,
              fingerprint: input.fingerprint,
              uncertainAt: at,
              createdAt: at,
              updatedAt: at,
            },
            select: { id: true },
          });
          return;
        }
        await tx.cloudAgentActionReceipt.updateMany({
          where: { id: row.id, committedAt: null },
          data: {
            uncertainAt: at,
            updatedAt: at,
            ...(row.claimAttemptId === input.attemptId
              ? { claimAttemptId: null, claimExpiresAt: null }
              : {}),
          },
        });
      });
    },
  };
}

export async function isAgentActionKeyUncertain(input: {
  userId: number;
  idempotencyKey: string;
}): Promise<boolean> {
  const row = await prisma.cloudAgentActionReceipt.findFirst({
    where: {
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      committedAt: null,
    },
    select: { uncertainAt: true },
  });
  return row?.uncertainAt instanceof Date;
}

export const receiptPostOutcomes: WebPostOutcomes = {
  wasUnknown: (host, idempotencyKey) =>
    isAgentActionKeyUncertain({ userId: host.user.id, idempotencyKey }),
};

const PIPELINE_RECEIPT_SCAN = 500;

const queuedInputSchema = z.object({
  address: z.object({
    projectId: z.string(),
    taskId: z.string(),
    chatId: z.string(),
  }),
  disposition: z.literal('queued'),
  queuedMessageId: z.string(),
});

const recordedQueuedInputSchema = z.object({
  ok: z.literal(true),
  result: z.union([queuedInputSchema, z.object({ input: queuedInputSchema })]),
});

export async function isPipelineQueuedInput(input: {
  userId: number;
  executionId: string;
  address: { projectId: string; taskId: string; chatId: string };
  queuedMessageId: string;
  now?: Date;
}): Promise<boolean> {
  const at = input.now ?? new Date();
  const rows = await prisma.cloudAgentActionReceipt.findMany({
    where: {
      userId: input.userId,
      idempotencyKey: { startsWith: `pipeline:${input.executionId}:` },
      committedAt: {
        gte: new Date(at.getTime() - AGENT_ACTION_RECEIPT_RETENTION_MS),
      },
    },
    select: { result: true },
    take: PIPELINE_RECEIPT_SCAN,
  });
  return rows.some((row) => {
    const result = toolResult(row.result);
    if (result === null) return false;
    let json: unknown;
    try {
      json = JSON.parse(result.text);
    } catch {
      return false;
    }
    const recorded = recordedQueuedInputSchema.safeParse(json);
    if (!recorded.success) return false;
    const queued =
      'input' in recorded.data.result
        ? recorded.data.result.input
        : recorded.data.result;
    return (
      queued.queuedMessageId === input.queuedMessageId &&
      queued.address.projectId === input.address.projectId &&
      queued.address.taskId === input.address.taskId &&
      queued.address.chatId === input.address.chatId
    );
  });
}
