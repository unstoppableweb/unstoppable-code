import 'server-only';
import { createHash } from 'node:crypto';
import { loggerFor } from '@/lib/logger';

export const SLACK_REPLIES_BUDGET_WINDOW_MS = 60_000;

export const SLACK_REPLIES_BUDGET_LOCK_TIMEOUT = '2s';

export type SlackRepliesClaim =
  | { readonly kind: 'claimed' }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly kind: 'not_available' }
  | { readonly kind: 'unavailable' };

export interface SlackRepliesBudget {
  claim(teamId: string, appId: string): Promise<SlackRepliesClaim>;
  note(teamId: string, appId: string, retryAfterMs?: number): Promise<void>;
}

interface BudgetLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function noteWindowSeconds(retryAfterMs?: number): number {
  const asked =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.ceil(retryAfterMs / 1000)
      : 0;
  return Math.max(SLACK_REPLIES_BUDGET_WINDOW_MS / 1000, asked);
}

export function remainingSeconds(remainingMs: number): number {
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

export function createPrismaSlackRepliesBudget(
  logger: BudgetLogger = loggerFor('slack/replies-budget'),
): SlackRepliesBudget {
  const windowSeconds = SLACK_REPLIES_BUDGET_WINDOW_MS / 1000;
  return {
    claim: async (teamId, appId) => {
      try {
        const { prisma } = await import('@/lib/prisma');
        return await prisma.$transaction(
          async (tx): Promise<SlackRepliesClaim> => {
            await tx.$executeRawUnsafe(
              `SET LOCAL lock_timeout = '${SLACK_REPLIES_BUDGET_LOCK_TIMEOUT}'`,
            );
            const claimed = await tx.$queryRaw<{ id: number }[]>`
              UPDATE "slack_bot_installs"
              SET "replies_available_at" = now() + make_interval(secs => ${windowSeconds})
              WHERE "team_id" = ${teamId}
                AND "app_id" = ${appId}
                AND "disabled_at" IS NULL
                AND ("replies_available_at" IS NULL OR "replies_available_at" <= now())
              RETURNING "id"`;
            if (claimed.length > 0) return { kind: 'claimed' };
            const rows = await tx.$queryRaw<
              { disabled: boolean; remaining_ms: number | null }[]
            >`
              SELECT ("disabled_at" IS NOT NULL) AS "disabled",
                     (EXTRACT(EPOCH FROM ("replies_available_at" - now())) * 1000)::float8 AS "remaining_ms"
              FROM "slack_bot_installs"
              WHERE "team_id" = ${teamId} AND "app_id" = ${appId}`;
            const row = rows[0];
            if (row === undefined || row.disabled) {
              return { kind: 'not_available' };
            }
            return {
              kind: 'rate_limited',
              retryAfterSeconds: remainingSeconds(row.remaining_ms ?? 0),
            };
          },
          { maxWait: 2_000, timeout: 5_000 },
        );
      } catch (error) {
        logger.warn('slack.replies_budget.claim_failed', {
          errorName: errorNameOf(error),
        });
        return { kind: 'unavailable' };
      }
    },
    note: async (teamId, appId, retryAfterMs) => {
      const seconds = noteWindowSeconds(retryAfterMs);
      try {
        const { prisma } = await import('@/lib/prisma');
        await prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              `SET LOCAL lock_timeout = '${SLACK_REPLIES_BUDGET_LOCK_TIMEOUT}'`,
            );
            await tx.$executeRaw`
              UPDATE "slack_bot_installs"
              SET "replies_available_at" = GREATEST(
                COALESCE("replies_available_at", now()),
                now() + make_interval(secs => ${seconds})
              )
              WHERE "team_id" = ${teamId} AND "app_id" = ${appId}`;
          },
          { maxWait: 2_000, timeout: 5_000 },
        );
      } catch (error) {
        logger.warn('slack.replies_budget.note_failed', {
          errorName: errorNameOf(error),
        });
      }
    },
  };
}

export interface SlackRepliesNoteBinding {
  remember(token: string, teamId: string, appId: string): void;
  after(token: string, outcome: unknown): Promise<void>;
}

const REMEMBERED_TOKENS_MAX = 200;

function retryAfterOf(outcome: unknown): number | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined;
  const error: unknown = Reflect.get(outcome, 'error');
  const retryAfterMs: unknown = Reflect.get(outcome, 'retryAfterMs');
  return error === 'ratelimited' && typeof retryAfterMs === 'number'
    ? retryAfterMs
    : undefined;
}

function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSlackRepliesNoteBinding(
  budget: Pick<SlackRepliesBudget, 'note'>,
): SlackRepliesNoteBinding {
  const workspaces = new Map<string, { teamId: string; appId: string }>();
  return {
    remember: (token, teamId, appId) => {
      const key = tokenKey(token);
      workspaces.delete(key);
      workspaces.set(key, { teamId, appId });
      while (workspaces.size > REMEMBERED_TOKENS_MAX) {
        const oldest = workspaces.keys().next();
        if (oldest.done === true) break;
        workspaces.delete(oldest.value);
      }
    },
    after: async (token, outcome) => {
      const workspace = workspaces.get(tokenKey(token));
      if (workspace === undefined) return;
      try {
        await budget.note(
          workspace.teamId,
          workspace.appId,
          retryAfterOf(outcome),
        );
      } catch {}
    },
  };
}
