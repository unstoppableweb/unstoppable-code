import {
  AGENT_ACTION_LIMITS,
  type AgentActionLimitReservation,
  type AgentActionLimitsPort,
  type AgentActionLimitValues,
} from '@canopy/agent-actions';
import { prisma } from '@/lib/prisma';

const HOUR_MS = 60 * 60 * 1000;
const RESERVATION_LOCK = 3059;

export const AGENT_ACTION_RESERVATION_RETENTION_MS = 25 * HOUR_MS;
const PRUNE_BATCH = 500;

type ReservationTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function pruneStaleReservations(
  tx: ReservationTx,
  userId: number,
  at: Date,
): Promise<void> {
  const cutoff = new Date(at.getTime() - AGENT_ACTION_RESERVATION_RETENTION_MS);
  const stale = await tx.cloudAgentActionReservation.findMany({
    where: { userId, createdAt: { lt: cutoff } },
    select: { id: true, parentChatExternalId: true, turnKey: true },
    orderBy: { id: 'asc' },
    take: PRUNE_BATCH,
  });
  if (stale.length === 0) return;
  const recent = await tx.cloudAgentActionReservation.findMany({
    where: { userId, createdAt: { gte: cutoff } },
    select: { parentChatExternalId: true, turnKey: true },
  });
  const turnOf = (row: {
    parentChatExternalId: string;
    turnKey: string;
  }): string => JSON.stringify([row.parentChatExternalId, row.turnKey]);
  const live = new Set(recent.map(turnOf));
  const ids = stale
    .filter((row) => !live.has(turnOf(row)))
    .map((row) => row.id);
  if (ids.length === 0) return;
  await tx.cloudAgentActionReservation.deleteMany({
    where: { id: { in: ids } },
  });
}

export async function commitAgentActionReservation(input: {
  userId: number;
  idempotencyKey: string;
  now?: Date;
}): Promise<void> {
  const at = input.now ?? new Date();
  await prisma.cloudAgentActionReservation.updateMany({
    where: {
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      committedAt: null,
    },
    data: { committedAt: at, updatedAt: at },
  });
}

type Refusal = Extract<AgentActionLimitReservation, { ok: false }>;

export function createWebLimitsPort(options: {
  userId: number;
  limits?: AgentActionLimitValues;
  now?: () => Date;
}): AgentActionLimitsPort {
  const limits = options.limits ?? AGENT_ACTION_LIMITS;
  const now = options.now ?? ((): Date => new Date());
  return {
    reserve: async (request): Promise<AgentActionLimitReservation> => {
      const spawns = request.kind === 'chat.create' || request.kind === 'fork';
      const outcome = await prisma.$transaction(
        async (
          tx,
        ): Promise<
          Refusal | { ok: true; id: number; owner: string; createdAt: Date }
        > => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RESERVATION_LOCK}, ${options.userId})`;
          const at = now();
          await pruneStaleReservations(tx, options.userId, at);
          const held = await tx.cloudAgentActionReservation.findFirst({
            where: {
              userId: options.userId,
              actorKey: request.actorKey,
              idempotencyKey: request.idempotencyKey,
            },
            select: {
              id: true,
              ownerAttemptId: true,
              committedAt: true,
              createdAt: true,
            },
          });
          if (held) {
            if (held.committedAt !== null) {
              return {
                ok: true,
                id: held.id,
                owner: held.ownerAttemptId ?? request.attemptId,
                createdAt: held.createdAt,
              };
            }
            const moved = await tx.cloudAgentActionReservation.updateMany({
              where: { id: held.id, committedAt: null },
              data: { ownerAttemptId: request.attemptId, updatedAt: at },
            });
            return {
              ok: true,
              id: held.id,
              owner:
                moved.count === 1
                  ? request.attemptId
                  : (held.ownerAttemptId ?? request.attemptId),
              createdAt: held.createdAt,
            };
          }
          if (spawns && request.parentDepth + 1 > limits.maxDepth) {
            return { ok: false, reason: 'depth', limit: limits.maxDepth };
          }
          const inTurn = await tx.cloudAgentActionReservation.count({
            where: {
              parentChatExternalId: request.parentChatId,
              turnKey: request.turnKey,
            },
          });
          if (inTurn >= limits.perParentTurn) {
            return {
              ok: false,
              reason: 'per_turn',
              limit: limits.perParentTurn,
            };
          }
          const inHour = await tx.cloudAgentActionReservation.count({
            where: {
              userId: options.userId,
              createdAt: { gt: new Date(at.getTime() - HOUR_MS) },
            },
          });
          if (inHour >= limits.perUserPerHour) {
            return {
              ok: false,
              reason: 'per_hour',
              limit: limits.perUserPerHour,
            };
          }
          const row = await tx.cloudAgentActionReservation.create({
            data: {
              userId: options.userId,
              parentChatExternalId: request.parentChatId,
              turnKey: request.turnKey,
              kind: request.kind,
              actorKey: request.actorKey,
              idempotencyKey: request.idempotencyKey,
              ownerAttemptId: request.attemptId,
              createdAt: at,
              updatedAt: at,
            },
            select: { id: true },
          });
          return {
            ok: true,
            id: row.id,
            owner: request.attemptId,
            createdAt: at,
          };
        },
      );
      if (!outcome.ok) return outcome;
      const { owner, createdAt } = outcome;
      const key = {
        userId: options.userId,
        actorKey: request.actorKey,
        idempotencyKey: request.idempotencyKey,
      };
      const settle = (mark: {
        committedAt: boolean;
        uncertain: boolean;
      }): Promise<void> =>
        prisma.$transaction(async (tx): Promise<void> => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RESERVATION_LOCK}, ${options.userId})`;
          const at = now();
          const data = {
            ...(mark.committedAt ? { committedAt: at } : {}),
            ...(mark.uncertain ? { uncertain: true } : {}),
            updatedAt: at,
          };
          const marked = await tx.cloudAgentActionReservation.updateMany({
            where: mark.committedAt ? { ...key, committedAt: null } : key,
            data,
          });
          if (marked.count > 0) return;
          const present = await tx.cloudAgentActionReservation.count({
            where: key,
          });
          if (present > 0) return;
          await tx.cloudAgentActionReservation.create({
            data: {
              ...key,
              parentChatExternalId: request.parentChatId,
              turnKey: request.turnKey,
              kind: request.kind,
              ownerAttemptId: request.attemptId,
              committedAt: mark.committedAt ? at : null,
              uncertain: mark.uncertain,
              createdAt,
              updatedAt: at,
            },
          });
        });
      return {
        ok: true,
        ownerAttemptId: owner,
        commit: (): Promise<void> =>
          settle({ committedAt: true, uncertain: false }),
        markUncertain: (): Promise<void> =>
          settle({ committedAt: false, uncertain: true }),
        release: async (): Promise<void> => {
          await prisma.cloudAgentActionReservation.deleteMany({
            where: {
              ...key,
              ownerAttemptId: request.attemptId,
              committedAt: null,
              uncertain: false,
            },
          });
        },
      };
    },
  };
}
