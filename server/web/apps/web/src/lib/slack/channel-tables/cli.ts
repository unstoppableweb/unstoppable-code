// ---------------------------------------------------------------------------
// The operator commands for Slack's move to the channel tables (CAN-9008):
// `backfill` and `verify`. Operator-only: deployment, startup, CronJobs and
// Prisma migrations never run them. See `scripts/slack-channel-tables.md`.
//
// Output is one JSON object per line, with counts, step names, cursors and
// numeric row ids only: never message text, a Slack id or an account id.
// Exit codes: 0 done (verify: every table matches), 1 failed, 2 verify
// found differences, 3 a deleting step refused, 64 bad arguments.
// ---------------------------------------------------------------------------

import {
  backfillSlackChannelTables,
  SlackBackfillRefusal,
  SLACK_BACKFILL_STEPS,
  type SlackBackfillDb,
  type SlackBackfillStep,
} from './backfill';
import type { SlackTableSet } from './mirror-sql';
import {
  compareSlackChannelTable,
  SLACK_CHANNEL_TABLES,
  slackTableMatches,
  type SlackChannelTable,
  type SlackVerifyDb,
} from './verify';

export type SlackChannelTablesCommand = 'backfill' | 'verify';

export interface SlackChannelTablesCliIo {
  readonly createDatabase: () => SlackBackfillDb &
    SlackVerifyDb & { $disconnect(): Promise<void> };
  readonly stdout: { write(line: string): unknown };
  readonly stderr: { write(line: string): unknown };
}

interface ParsedArgs {
  readonly apply: boolean;
  /** The authority the operator says the flag names, copied from. */
  readonly from: SlackTableSet | null;
  readonly batchSize: number;
  readonly pauseMs: number;
  readonly sample: number;
  readonly steps: readonly SlackBackfillStep[] | undefined;
  readonly tables: readonly SlackChannelTable[];
  readonly afterId: bigint | undefined;
  readonly maxDeletes: number;
}

const USAGE = [
  'Usage:',
  '  backfill [--apply --flag=off|on] [--batch-size=500]',
  '           [--steps=links,events,dispatches,notices,attempts,orphans]',
  '           [--after-id=N] [--pause-ms=0] [--max-deletes=100]',
  '  verify   [--tables=events,dispatches,updates,links,notices,attempts]',
  '           [--sample=20]',
  'Without --apply, backfill only reports what verify reports. --apply needs',
  '--flag: the canopy-web-slack-channel-tables value in this environment.',
  'It copies from the tables that flag names (off: slack_*, on: channel_*),',
  'so it never deletes rows of the authority. A deleting step (attempts,',
  'orphans) that would delete more than --max-deletes rows refuses (exit 3).',
].join('\n');

function listOf<T extends string>(
  value: string,
  allowed: readonly T[],
): T[] | null {
  const items = value.split(',').filter((item) => item.length > 0);
  const picked = allowed.filter((item) => items.includes(item));
  return picked.length === items.length && picked.length > 0 ? picked : null;
}

function positive(value: string, max: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= 0 && parsed <= max ? parsed : null;
}

/** The parsed flags, or null for anything it doesn't know. */
export function parseSlackChannelTablesArgs(
  argv: readonly string[],
): ParsedArgs | null {
  let apply = false;
  let from: SlackTableSet | null = null;
  let batchSize = 500;
  let pauseMs = 0;
  let sample = 20;
  let steps: readonly SlackBackfillStep[] | undefined;
  let tables: readonly SlackChannelTable[] = SLACK_CHANNEL_TABLES;
  let afterId: bigint | undefined;
  let maxDeletes = 100;
  for (const arg of argv) {
    const [name, value = ''] = arg.split('=', 2);
    switch (name) {
      case '--apply':
        if (value !== '') return null;
        apply = true;
        break;
      case '--flag':
        if (value !== 'off' && value !== 'on') return null;
        from = value === 'on' ? 'channel' : 'slack';
        break;
      case '--batch-size': {
        // An event batch takes one advisory lock per event.
        const parsed = positive(value, 1_000);
        if (parsed === null || parsed === 0) return null;
        batchSize = parsed;
        break;
      }
      case '--pause-ms': {
        const parsed = positive(value, 60_000);
        if (parsed === null) return null;
        pauseMs = parsed;
        break;
      }
      case '--sample': {
        const parsed = positive(value, 1_000);
        if (parsed === null) return null;
        sample = parsed;
        break;
      }
      case '--max-deletes': {
        const parsed = positive(value, 1_000_000);
        if (parsed === null) return null;
        maxDeletes = parsed;
        break;
      }
      case '--after-id':
        if (!/^\d+$/.test(value)) return null;
        afterId = BigInt(value);
        break;
      case '--steps': {
        const parsed = listOf(value, SLACK_BACKFILL_STEPS);
        if (parsed === null) return null;
        steps = parsed;
        break;
      }
      case '--tables': {
        const parsed = listOf(value, SLACK_CHANNEL_TABLES);
        if (parsed === null) return null;
        tables = parsed;
        break;
      }
      default:
        return null;
    }
  }
  return {
    apply,
    from,
    batchSize,
    pauseMs,
    sample,
    steps,
    tables,
    afterId,
    maxDeletes,
  };
}

async function verifyTables(
  db: SlackVerifyDb,
  args: ParsedArgs,
  io: SlackChannelTablesCliIo,
): Promise<boolean> {
  let allMatch = true;
  for (const table of args.tables) {
    const comparison = await compareSlackChannelTable(db, table, args.sample);
    const matches = slackTableMatches(comparison);
    allMatch &&= matches;
    io.stdout.write(
      `${JSON.stringify({ event: 'table', matches, ...comparison })}\n`,
    );
  }
  io.stdout.write(`${JSON.stringify({ event: 'verified', allMatch })}\n`);
  return allMatch;
}

/** Runs one command; answers the process exit code. */
export async function runSlackChannelTablesCli(
  command: SlackChannelTablesCommand,
  argv: readonly string[],
  io: SlackChannelTablesCliIo,
): Promise<number> {
  if (argv.includes('--help')) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const args = parseSlackChannelTablesArgs(argv);
  if (
    args === null ||
    (command === 'verify' && (args.apply || args.from !== null)) ||
    (args.apply && args.from === null)
  ) {
    io.stderr.write(`${USAGE}\n`);
    return 64;
  }
  const db = io.createDatabase();
  try {
    if (command === 'verify' || !args.apply) {
      return (await verifyTables(db, args, io)) ? 0 : 2;
    }
    const from = args.from ?? 'slack';
    const result = await backfillSlackChannelTables(db, {
      from,
      batchSize: args.batchSize,
      pauseMs: args.pauseMs,
      maxDeletes: args.maxDeletes,
      ...(args.steps === undefined ? {} : { steps: args.steps }),
      ...(args.afterId === undefined ? {} : { afterId: args.afterId }),
      onBatch: (progress) =>
        io.stdout.write(`${JSON.stringify({ event: 'batch', ...progress })}\n`),
    });
    io.stdout.write(
      `${JSON.stringify({ event: 'backfilled', from, ...result })}\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof SlackBackfillRefusal) {
      io.stderr.write(
        `${JSON.stringify({
          event: 'refused',
          step: error.step,
          wouldDelete: error.wouldDelete,
          maxDeletes: error.maxDeletes,
        })}\n`,
      );
      return 3;
    }
    io.stderr.write(
      `${JSON.stringify({
        event: 'error',
        errorName: error instanceof Error ? error.name : 'unknown',
        code:
          typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : null,
      })}\n`,
    );
    return 1;
  } finally {
    await db.$disconnect();
  }
}
