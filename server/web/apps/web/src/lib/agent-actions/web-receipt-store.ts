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

/**
 * How long a committed result answers retries. Retries come from the same
 * parent turn, normally within minutes; the window leaves a wide margin past
 * the hourly limit window before the row is pruned.
 */
export const AGENT_ACTION_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a claim keeps other attempts of its key out. Longer than any one
 * write (a fork posts its follow-up turn too), so only an attempt that
 * stopped without recording or abandoning loses its claim.
 */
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

/**
 * A host whose calls run as one web user, the owner its receipts are kept
 * under: a cloud chat's owner, or a pipeline run's owner.
 */
export interface WebReceiptHost {
  readonly user: { readonly id: number };
}

/**
 * Agent action results in `cloud_agent_action_receipts`, scoped to the
 * calling chat's owner (or a pipeline run's), with the single-flight claim of the attempt writing
 * each key. Every operation runs in one transaction under a per-user
 * advisory lock, so of several web instances claiming one key exactly one
 * gets it.
 *
 * A row is claimed (a live claim), uncertain (`uncertainAt`: an attempt's
 * write may have happened), or committed (`committedAt` and `result`), and
 * keeps the request's fingerprint in every state.
 *
 * - `claim` answers `conflict` when the key's row (a recorded result, a
 *   claim, or an uncertain mark) carries another fingerprint. Otherwise it
 *   returns a committed result inside the retention window unchanged, or
 *   reports another attempt's live claim (`in_progress`), or claims the key
 *   for the attempt, reporting whether it is uncertain. A claim whose lease
 *   expired becomes an uncertain mark as it is taken over: that attempt may
 *   have written.
 * - `record` keeps the first result recorded for a key, with the
 *   fingerprint the key was claimed under, ends the claim, and clears the
 *   uncertain mark. The write has already committed when its result is
 *   recorded, so a failure to store is logged rather than reported.
 * - `abandon` ends a claim only for the attempt that owns it and only while
 *   nothing is recorded; the row goes only when the key is not uncertain.
 * - `markUncertain` marks the key uncertain with its fingerprint and ends
 *   the attempt's own claim; a recorded result is left as it is.
 *
 * Rows untouched for the retention window are pruned as results are
 * recorded, and a result or uncertain mark older than it answers nothing.
 */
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
          // An expired claim leaves its fingerprint as an uncertain mark.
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
            // A result or mark past retention (or an unreadable result)
            // answers nothing: the key starts over as a new write.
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
            // The key covers another request, recorded, claimed, or uncertain.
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
        // The write definitely did not happen; an earlier attempt's may have,
        // so an uncertain key keeps its row and loses only the claim.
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
            // Only the attempt's own claim ends; a takeover keeps its claim.
            ...(row.claimAttemptId === input.attemptId
              ? { claimAttemptId: null, claimExpiresAt: null }
              : {}),
          },
        });
      });
    },
  };
}

/** Whether a key's write is uncertain: an earlier attempt may have written. */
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

/**
 * The record a retried post reads: a key the receipts hold as uncertain had
 * an attempt whose write (a start, a post, or a fork's follow-up) may have
 * happened, so its post asks to recover the turn Core may have accepted.
 */
export const receiptPostOutcomes: WebPostOutcomes = {
  wasUnknown: (host, idempotencyKey) =>
    isAgentActionKeyUncertain({ userId: host.user.id, idempotencyKey }),
};

/** The most receipts one run's steer reads to find the input it queued. */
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

/** A recorded send, or a created chat whose first message was queued. */
const recordedQueuedInputSchema = z.object({
  ok: z.literal(true),
  result: z.union([queuedInputSchema, z.object({ input: queuedInputSchema })]),
});

/**
 * Whether one of a pipeline run's own recorded sends queued
 * `queuedMessageId` in the chat at `address`: a run steers only an input it
 * queued itself. Its receipts are keyed `pipeline:<executionId>:<step key>`
 * under the run owner (`dispatchWebPipelineProjectAction`).
 */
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
