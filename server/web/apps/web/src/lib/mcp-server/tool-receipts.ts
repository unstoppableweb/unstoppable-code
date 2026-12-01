import { createHash } from 'node:crypto';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { lockAndLoadAgentConnection } from '@/lib/oauth-server/connection-lock';
import { canonicalJson } from './audit';
import { TOMBSTONE_RETENTION_MS } from './confirmation/values';
import type { ToolServiceOutcome } from './define-tool';
import { toolError, type ToolError } from './tool-errors';
import type { ServerAuthorizedToolContext } from './types';

/**
 * Replay receipts for MCP writes whose repeat is not naturally safe: keyed
 * creates (`idempotencyKey`), and revisioned writes run under confirmation
 * (keyed by the pending action). A receipt settles inside the service's own
 * commit through `onCommit`, so it is completed exactly when the effect is:
 * an unsettled claim means nothing committed and the service may run again,
 * and a second concurrent commit rolls back. Receipts hold identity only.
 */

export type ToolReceiptResource = { kind: string; externalId: string };

/** Run inside the transaction that commits the resource. */
export type ToolReceiptHook = (
  tx: Prisma.TransactionClient,
  resource: ToolReceiptResource,
) => Promise<void>;

/** Another call with the same receipt key committed first. */
export class ToolReceiptSettledError extends Error {
  constructor() {
    super('This tool receipt was already settled.');
    this.name = 'ToolReceiptSettledError';
  }
}

const HOUR_MS = 60 * 60 * 1000;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The receipt key for a revisioned write running under confirmation. */
export function confirmationReceiptKey(
  context: Pick<ServerAuthorizedToolContext, 'confirmation'>,
): string | null {
  const id = context.confirmation?.pendingActionId;
  return id === undefined ? null : `confirmation:${id}`;
}

type Claim =
  | { state: 'claimed'; receiptId: number }
  | { state: 'completed'; resource: ToolReceiptResource }
  | { state: 'refused'; error: ToolError };

async function claim(
  context: ServerAuthorizedToolContext,
  toolName: string,
  keyHash: string,
  argumentHash: string,
): Promise<Claim> {
  const emailTools = context.registry
    .filter((tool) => tool.markers.sendsEmail)
    .map((tool) => tool.name);
  const sendsEmail = emailTools.includes(toolName);
  return prisma.$transaction(async (tx) => {
    // The connection lock serializes claims, so the email allowance is exact.
    const connection = await lockAndLoadAgentConnection(
      tx,
      context.connection.id,
    );
    if (connection === null) {
      return {
        state: 'refused',
        error: toolError(
          'unavailable',
          'This connection is no longer available.',
        ),
      };
    }
    const existing = await tx.agentToolReceipt.findUnique({
      where: {
        agentConnectionId_toolName_receiptKeyHash: {
          agentConnectionId: connection.id,
          toolName,
          receiptKeyHash: keyHash,
        },
      },
    });
    if (existing !== null) {
      if (existing.argumentHash !== argumentHash) {
        return {
          state: 'refused',
          error: toolError(
            'idempotency_conflict',
            'This idempotency key was used with different arguments.',
          ),
        };
      }
      if (
        existing.status === 'COMPLETED' &&
        existing.resourceKind !== null &&
        existing.resourceExternalId !== null
      ) {
        return {
          state: 'completed',
          resource: {
            kind: existing.resourceKind,
            externalId: existing.resourceExternalId,
          },
        };
      }
      // Unsettled: nothing committed, so the service may run again.
      return { state: 'claimed', receiptId: existing.id };
    }
    if (sendsEmail) {
      const sent = await tx.agentToolReceipt.count({
        where: {
          agentConnectionId: connection.id,
          toolName: { in: emailTools },
          createdAt: { gt: new Date(context.now.getTime() - HOUR_MS) },
        },
      });
      if (sent >= context.policy.limits.emailPerHour) {
        return {
          state: 'refused',
          error: toolError(
            'email_rate_limited',
            'This connection has sent as many emails as it may this hour.',
          ),
        };
      }
    }
    const created = await tx.agentToolReceipt.create({
      data: {
        agentConnectionId: connection.id,
        toolName,
        receiptKeyHash: keyHash,
        argumentHash,
        createdAt: context.now,
      },
      select: { id: true },
    });
    return { state: 'claimed', receiptId: created.id };
  });
}

function hookFor(receiptId: number, now: Date): ToolReceiptHook {
  return async (tx, resource) => {
    const settled = await tx.agentToolReceipt.updateMany({
      where: { id: receiptId, status: 'IN_PROGRESS' },
      data: {
        status: 'COMPLETED',
        completedAt: now,
        resourceKind: resource.kind,
        resourceExternalId: resource.externalId,
      },
    });
    if (settled.count === 0) throw new ToolReceiptSettledError();
  };
}

async function readCompleted(
  connectionId: number,
  toolName: string,
  keyHash: string,
  argumentHash: string,
): Promise<ToolReceiptResource | null> {
  const row = await prisma.agentToolReceipt.findUnique({
    where: {
      agentConnectionId_toolName_receiptKeyHash: {
        agentConnectionId: connectionId,
        toolName,
        receiptKeyHash: keyHash,
      },
    },
  });
  // Another call that reused the key never reads this call's result.
  if (
    row === null ||
    row.argumentHash !== argumentHash ||
    row.status !== 'COMPLETED' ||
    row.resourceKind === null ||
    row.resourceExternalId === null
  ) {
    return null;
  }
  return { kind: row.resourceKind, externalId: row.resourceExternalId };
}

/**
 * Runs one write under a receipt. `run` gets the hook to call inside its
 * committing transaction; `rebuild` turns a settled resource back into the
 * tool's output for a replay. A definite refusal (`ok: false`) releases the
 * claim, so the key and the email allowance are not spent.
 */
export async function runWithToolReceipt<Output>(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; key: string; arguments: unknown },
  run: (onCommit: ToolReceiptHook) => Promise<ToolServiceOutcome<Output>>,
  rebuild: (
    resource: ToolReceiptResource,
  ) => Promise<ToolServiceOutcome<Output>>,
): Promise<ToolServiceOutcome<Output>> {
  const keyHash = sha256(input.key);
  const argumentHash = sha256(canonicalJson(input.arguments));
  const claimed = await claim(context, input.toolName, keyHash, argumentHash);
  if (claimed.state === 'refused') return { ok: false, error: claimed.error };
  if (claimed.state === 'completed') return rebuild(claimed.resource);

  let outcome: ToolServiceOutcome<Output>;
  try {
    outcome = await run(hookFor(claimed.receiptId, context.now));
  } catch (error) {
    if (!(error instanceof ToolReceiptSettledError)) throw error;
    const settled = await readCompleted(
      context.connection.id,
      input.toolName,
      keyHash,
      argumentHash,
    );
    if (settled === null) throw error;
    return rebuild(settled);
  }
  if (!outcome.ok) {
    // A concurrent call with the same key may have committed first, and its
    // effect (a taken name, say) is why this one was refused: replay it.
    const settled = await readCompleted(
      context.connection.id,
      input.toolName,
      keyHash,
      argumentHash,
    );
    if (settled !== null) return rebuild(settled);
    await prisma.agentToolReceipt.deleteMany({
      where: { id: claimed.receiptId, status: 'IN_PROGRESS' },
    });
  }
  return outcome;
}

/**
 * The settled resource for this receipt key and these exact arguments, or
 * null while it is unsettled or the key was reused (unknown, never
 * permission to run again). For `tool.reconcile`.
 */
export async function readToolReceipt(
  context: ServerAuthorizedToolContext,
  toolName: string,
  key: string,
  args: unknown,
): Promise<ToolReceiptResource | null> {
  return readCompleted(
    context.connection.id,
    toolName,
    sha256(key),
    sha256(canonicalJson(args)),
  );
}

/**
 * Deletes receipts past the 90-day tombstone window, connection by
 * connection under the same lock order as claims. Returns the count.
 */
export async function scrubToolReceipts(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TOMBSTONE_RETENTION_MS);
  const due = await prisma.agentToolReceipt.findMany({
    where: { createdAt: { lte: cutoff } },
    distinct: ['agentConnectionId'],
    select: { agentConnectionId: true },
  });
  let count = 0;
  for (const { agentConnectionId } of due) {
    count += await prisma.$transaction(async (tx) => {
      await lockAndLoadAgentConnection(tx, agentConnectionId);
      const deleted = await tx.agentToolReceipt.deleteMany({
        where: { agentConnectionId, createdAt: { lte: cutoff } },
      });
      return deleted.count;
    });
  }
  return count;
}
