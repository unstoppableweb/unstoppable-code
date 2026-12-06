// ---------------------------------------------------------------------------
// Which table set the Slack bot runs on (CAN-9008), and the transaction every
// Slack write runs in.
//
// `canopy-web-slack-channel-tables` names the authority: off (the default in
// every mode), Slack reads its `slack_*` tables and decides its guarded
// writes there; on, it does both on the `channel_*` tables. Either way every
// write mirrors the rows it touched into the other set in the same
// transaction (`mirror-sql.ts`), so turning the flag back is an instant
// rollback that loses nothing.
//
// A mode is pinned for one whole unit of work (a job, a request, a sweep):
// numeric ids (a link's, a dispatch row's, an update's) differ between the
// sets, so a row read from one set must never be written by id in the other.
// The flag is evaluated with one service context, so it flips for everyone
// at once rather than per workspace or per person.
// ---------------------------------------------------------------------------

import 'server-only';
import type { Prisma } from '../../../../generated/client';
import { serverOnlyVariationDetail } from '@/lib/feature-flags/server';
import { SERVER_ONLY_FEATURE_FLAGS } from '@/lib/feature-flags/server-only';
import { loggerFor } from '@/lib/logger';
import { lockSlackRow, retrySlackWrite } from './locks';
import type { SlackTableSet } from './mirror-sql';

export {
  lockSlackRow,
  lockSlackRows,
  slackEventLock,
  slackNoticeLock,
} from './locks';

export type SlackTableMode = SlackTableSet;

const FLAG = SERVER_ONLY_FEATURE_FLAGS.slackChannelTables;

/** How long a mode read may wait before it answers. */
export const SLACK_TABLE_MODE_TIMEOUT_MS = 1_000;

/** The last answer the flag gave in this process, for a slow or failed read. */
let lastKnown: boolean | null = null;

/** One flag read: its value, and whether LaunchDarkly actually evaluated it. */
export interface SlackFlagRead {
  readonly value: boolean;
  /** True when the value is only the SDK's fallback for a failed read. */
  readonly failed: boolean;
}

const SERVICE_CONTEXT = {
  kind: 'user',
  key: 'slack-channel-tables',
  anonymous: true,
} as const;

/**
 * The flag's value in one evaluation. `serverOnlyVariation` answers the
 * unavailable default instead of throwing when LaunchDarkly can't evaluate,
 * so the detail tells a real `false` from a failed read.
 */
async function readFlag(): Promise<SlackFlagRead> {
  const read = await serverOnlyVariationDetail(FLAG.key, SERVICE_CONTEXT);
  return { value: read.value === true, failed: read.failed };
}

/**
 * The table set for one unit of work. A read that LaunchDarkly couldn't
 * evaluate, that is slower than the timeout, or that throws answers the last
 * value this process read, or `slack` (the old tables, always complete) when
 * it has read none; so a LaunchDarkly outage doesn't move the authority back
 * and forth between jobs.
 */
export async function readSlackTableMode(
  options: {
    readonly read?: () => Promise<SlackFlagRead>;
    readonly timeoutMs?: number;
  } = {},
): Promise<SlackTableMode> {
  const read = options.read ?? readFlag;
  const fallback = (): boolean =>
    lastKnown ?? FLAG.launchDarklyEnabledUnavailableValue;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      read().then((flag) => {
        if (flag.failed) return fallback();
        lastKnown = flag.value;
        return flag.value;
      }),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(fallback()),
          options.timeoutMs ?? SLACK_TABLE_MODE_TIMEOUT_MS,
        );
      }),
    ]);
    return answer ? 'channel' : 'slack';
  } catch (error) {
    loggerFor('slack/channel-tables').warn('slack.table_mode.flag_failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return fallback() ? 'channel' : 'slack';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Forgets the last flag answer; for tests. */
export function resetSlackTableModeForTests(): void {
  lastKnown = null;
}

/** A Slack write's transaction client. */
export type SlackTx = Prisma.TransactionClient;

/** How many times a write Postgres aborts as deadlocked runs in all. */
export const SLACK_WRITE_TRIES = 5;

/** Shared by every Slack write transaction. */
export const SLACK_WRITE_TRANSACTION = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

/**
 * Runs one Slack write and its mirror in a transaction. With `lock`, it first
 * takes a transaction-scoped advisory lock on that row key, so writers of the
 * same row in either mode (both run while the flag flips) take turns: each
 * sees the other's write and its mirror. A transaction Postgres aborts to
 * break a deadlock wrote nothing and runs again (`SLACK_WRITE_TRIES`).
 */
export async function inSlackWrite<T>(
  lock: string | null,
  run: (tx: SlackTx) => Promise<T>,
): Promise<T> {
  const { prisma } = await import('@/lib/prisma');
  return retrySlackWrite(
    () =>
      prisma.$transaction(async (tx) => {
        if (lock !== null) await lockSlackRow(tx, lock);
        return run(tx);
      }, SLACK_WRITE_TRANSACTION),
    SLACK_WRITE_TRIES,
  );
}
