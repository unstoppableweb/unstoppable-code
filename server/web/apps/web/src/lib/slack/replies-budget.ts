// ---------------------------------------------------------------------------
// The workspace's shared `conversations.replies` budget (CAN-7749).
//
// Outside the Marketplace a Slack app gets Tier 1 for `conversations.replies`:
// about one call a minute, per method, per workspace, per app. Every caller
// in this app shares it, so the budget lives on the install row
// (`slack_bot_installs.replies_available_at`, on the database clock):
//
// - A thread read (`thread-context.ts`) must `claim` it before it calls
//   Slack. A claim is one conditional UPDATE that moves the column 60
//   seconds ahead; a held budget answers `rate_limited` with the seconds
//   left, and a missing or disabled install answers `not_available`.
// - The reply read-back and the greeting dedupe never wait on the claim,
//   because they prevent duplicate posts. They `note` each call afterwards,
//   which pushes the column to the later of its value and
//   `now() + max(60 s, Retry-After)`. A note never shortens the wait and
//   never fails its caller.
//
// Both run in their own short transaction with `lock_timeout = 2s`: a token
// refresh holds the row's lock for up to 10 seconds (`bot-token.ts`), and
// the thread read fetches the bot token, which waits that refresh out,
// before it claims. `updated_at` is left alone, as the refresh lock's own
// raw statement leaves it.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { loggerFor } from '@/lib/logger';

/** How long one thread read holds the workspace's budget. */
export const SLACK_REPLIES_BUDGET_WINDOW_MS = 60_000;

/** The row lock wait for `claim` and `note`. */
export const SLACK_REPLIES_BUDGET_LOCK_TIMEOUT = '2s';

export type SlackRepliesClaim =
  | { readonly kind: 'claimed' }
  /** Held by an earlier call; whole seconds left, at least 1. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number }
  /** No install row, or a disabled one. */
  | { readonly kind: 'not_available' }
  /** A lock timeout or a store failure. */
  | { readonly kind: 'unavailable' };

export interface SlackRepliesBudget {
  claim(teamId: string, appId: string): Promise<SlackRepliesClaim>;
  /** Best effort: never rejects. */
  note(teamId: string, appId: string, retryAfterMs?: number): Promise<void>;
}

interface BudgetLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Seconds `retryAfterMs` asks for, never under the budget window. */
export function noteWindowSeconds(retryAfterMs?: number): number {
  const asked =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.ceil(retryAfterMs / 1000)
      : 0;
  return Math.max(SLACK_REPLIES_BUDGET_WINDOW_MS / 1000, asked);
}

/** Seconds left on a held budget, rounded up and at least 1. */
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

/**
 * Notes every `conversations.replies` call the reply read-back and the
 * greeting dedupe make, from their composition: `botToken` remembers which
 * workspace each token is for, and `after` notes a call once it settled,
 * with its `Retry-After` on a 429. The worker logic doesn't change, and a
 * failed note never changes what it posts.
 */
export interface SlackRepliesNoteBinding {
  remember(token: string, teamId: string, appId: string): void;
  after(token: string, outcome: unknown): Promise<void>;
}

/** Tokens remembered at once; the oldest is dropped past it. */
const REMEMBERED_TOKENS_MAX = 200;

function retryAfterOf(outcome: unknown): number | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined;
  const error: unknown = Reflect.get(outcome, 'error');
  const retryAfterMs: unknown = Reflect.get(outcome, 'retryAfterMs');
  return error === 'ratelimited' && typeof retryAfterMs === 'number'
    ? retryAfterMs
    : undefined;
}

/** The map keys on a digest, so no bot token outlives its call here. */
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
      } catch {
        // `note` never rejects; this guards a test double that does.
      }
    },
  };
}
