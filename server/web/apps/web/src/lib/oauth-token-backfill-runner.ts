import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import {
  OAuthTokenBackfillVerificationError,
  classifyStoredOAuthToken,
  planTokenRewrite,
  storedOAuthTokenShape,
  type OAuthTokenBackfillMode,
  type StoredOAuthTokenFormat,
} from './oauth-token-backfill';
import type { OAuthTokenContext } from './oauth-token-encryption';

/**
 * Operator CLI behind `npm --workspace @canopy/web run
 * backfill:oauth-token-encryption`. Audits, encrypts or decrypts the
 * `accounts.access_token` and `accounts.refresh_token` columns. The operator
 * runbook is `apps/web/scripts/backfill-oauth-token-encryption.md`.
 *
 * Output is aggregate counts only, per provider: never a token, ciphertext,
 * account id or raw error message.
 */

export const OAUTH_TOKEN_BACKFILL_BATCH_SIZE = 200;
/** Rounds that re-read and retry rows whose compare-and-set lost a race. */
const RACE_RETRY_ROUNDS = 3;

export const OAUTH_TOKEN_BACKFILL_SECRET_MISSING =
  'OAUTH_TOKEN_BACKFILL_SECRET_MISSING';

export const OAUTH_TOKEN_BACKFILL_USAGE = `OAuth token storage backfill for Better Auth accounts (REG-3020).

Usage:
  npm --workspace @canopy/web run backfill:oauth-token-encryption -- \\
    --mode=encrypt|decrypt [--apply] [--require-app-ciphertext]

  An encrypt apply always needs the key check:
    --mode=encrypt --apply --require-app-ciphertext

Options:
  --mode=encrypt  Encrypt plaintext access and refresh tokens.
  --mode=decrypt  Decrypt Better Auth ciphertext back to plaintext (rollback).
  --apply         Write changes. Without it the command is a read-only dry run
                  that prints the counts it would change.
  --require-app-ciphertext
                  Encrypt mode only; required with --apply. Before any write,
                  prove the exported key is the deployment's: at least one
                  stored value must decrypt as ciphertext (written by the app
                  after encrypted writes were turned on) and no value may be
                  unreadable. Otherwise nothing is written and the command
                  exits 1. A dry run accepts it to preview the check.
  --help          Print this usage text without connecting to anything.

Environment (read only from the exported environment):
  DATABASE_URL                 Target database.
  BETTER_AUTH_SECRET           The deployment's Better Auth secret. Also reads
  BETTER_AUTH_SECRETS          BETTER_AUTH_SECRETS and AUTH_SECRET exactly as
  AUTH_SECRET                  Better Auth does.

Exit status: 0 when clean, 1 when values are unreadable, unverifiable, raced
or still remaining after --apply (or on error), 2 on a usage error.
`;

export interface OAuthTokenBackfillOptions {
  mode: OAuthTokenBackfillMode;
  apply: boolean;
  /** Block writes unless stored app-written ciphertext proves the key. */
  requireAppCiphertext: boolean;
}

export type OAuthTokenBackfillExportedKeyCheck =
  | 'not-requested'
  | 'passed'
  | 'failed';

export interface OAuthTokenBackfillAccountRow {
  id: number;
  providerId: string;
  accessToken: string | null;
  refreshToken: string | null;
  updatedAt: Date;
}

const ACCOUNT_SELECT = {
  id: true,
  providerId: true,
  accessToken: true,
  refreshToken: true,
  updatedAt: true,
} as const;

export interface OAuthTokenBackfillFindManyArgs {
  where: { id: { gt?: number; in?: number[] } };
  orderBy: { id: 'asc' };
  take: number;
  select: typeof ACCOUNT_SELECT;
}

export interface OAuthTokenBackfillUpdateManyArgs {
  where: {
    id: number;
    accessToken: string | null;
    refreshToken: string | null;
    updatedAt: Date;
  };
  data: {
    accessToken: string | null;
    refreshToken: string | null;
    updatedAt: Date;
  };
}

/** The part of the Prisma client the backfill uses. */
export interface OAuthTokenBackfillDatabase {
  account: {
    findMany(
      args: OAuthTokenBackfillFindManyArgs,
    ): Promise<OAuthTokenBackfillAccountRow[]>;
    updateMany(
      args: OAuthTokenBackfillUpdateManyArgs,
    ): Promise<{ count: number }>;
  };
  $disconnect(): Promise<void>;
}

export interface OAuthTokenBackfillTextStream {
  write(chunk: string): unknown;
}

export interface OAuthTokenBackfillRuntime {
  createContext(): Promise<OAuthTokenContext>;
  createDatabase(): OAuthTokenBackfillDatabase;
  stdout: OAuthTokenBackfillTextStream;
  stderr: OAuthTokenBackfillTextStream;
}

export interface OAuthTokenFieldCounts {
  nonempty: number;
  plaintext: number;
  ciphertext: number;
  unreadable: number;
  bareHexCandidates: number;
  envelopeCandidates: number;
  verificationFailed: number;
}

export interface OAuthTokenProviderCounts {
  rows: number;
  access: OAuthTokenFieldCounts;
  refresh: OAuthTokenFieldCounts;
}

export interface OAuthTokenBackfillVerification {
  scannedRows: number;
  /** Values still not in the target format (including unverifiable ones). */
  remainingValues: number;
  unreadableValues: number;
  plaintextAccessValues: number;
  plaintextRefreshValues: number;
  ciphertextAccessValues: number;
  ciphertextRefreshValues: number;
  providers: Record<string, OAuthTokenProviderCounts>;
}

export type OAuthTokenBackfillBlockingReason =
  | 'exported-key-unproven'
  | 'unreadable-values'
  | 'verification-failed'
  | 'raced-rows-unresolved'
  | 'values-remaining-after-apply';

export interface OAuthTokenBackfillReport {
  event: 'summary';
  mode: OAuthTokenBackfillMode;
  apply: boolean;
  batchSize: number;
  scannedRows: number;
  wouldChangeRows: number;
  changedRows: number;
  racedUpdates: number;
  racedUnresolvedRows: number;
  unreadableValues: number;
  plaintextAccessValues: number;
  plaintextRefreshValues: number;
  ciphertextAccessValues: number;
  ciphertextRefreshValues: number;
  verificationFailedValues: number;
  exportedKeyCheck: OAuthTokenBackfillExportedKeyCheck;
  providers: Record<string, OAuthTokenProviderCounts>;
  /** Post-apply rescan of every row; null when nothing was written. */
  verification: OAuthTokenBackfillVerification | null;
  status: 'ok' | 'incomplete';
  blockingReasons: OAuthTokenBackfillBlockingReason[];
}

type ErrorCategory =
  | 'usage'
  | 'auth-context'
  | 'database-config'
  | 'database'
  | 'database-disconnect'
  | 'unexpected';

/** Carries only a fixed category; the underlying error is never reported. */
class OAuthTokenBackfillError extends Error {
  readonly category: ErrorCategory;

  constructor(category: ErrorCategory, message?: string) {
    super(message ?? `OAUTH_TOKEN_BACKFILL_${category.toUpperCase()}`);
    this.name = 'OAuthTokenBackfillError';
    this.category = category;
  }
}

function usageError(message: string): OAuthTokenBackfillError {
  return new OAuthTokenBackfillError('usage', message);
}

const MODE_ARGUMENTS = new Map<string, OAuthTokenBackfillMode>([
  ['--mode=encrypt', 'encrypt'],
  ['--mode=decrypt', 'decrypt'],
]);
const APPLY_FLAG = '--apply';
const REQUIRE_APP_CIPHERTEXT_FLAG = '--require-app-ciphertext';
const BOOLEAN_FLAGS = new Set([APPLY_FLAG, REQUIRE_APP_CIPHERTEXT_FLAG]);

interface ParsedArguments {
  mode: OAuthTokenBackfillMode | null;
  flags: Set<string>;
  seen: Set<string>;
}

function readArgument(argument: string, parsed: ParsedArguments): void {
  const name = argument.startsWith('--mode=') ? '--mode' : argument;
  if (parsed.seen.has(name)) throw usageError('duplicate argument');
  parsed.seen.add(name);
  const selectedMode = MODE_ARGUMENTS.get(argument);
  if (selectedMode) {
    parsed.mode = selectedMode;
    return;
  }
  if (BOOLEAN_FLAGS.has(argument)) {
    parsed.flags.add(argument);
    return;
  }
  throw usageError(
    name === '--mode'
      ? '--mode must be --mode=encrypt or --mode=decrypt'
      : 'unknown argument',
  );
}

/**
 * Parses CLI arguments. Returns `'help'` for `--help`. Rejected arguments are
 * never echoed back.
 */
export function parseOAuthTokenBackfillArgs(
  argv: readonly string[],
): OAuthTokenBackfillOptions | 'help' {
  if (argv.includes('--help')) {
    if (argv.length !== 1) throw usageError('--help must be used alone');
    return 'help';
  }
  const parsed: ParsedArguments = {
    mode: null,
    flags: new Set(),
    seen: new Set(),
  };
  for (const argument of argv) readArgument(argument, parsed);
  const { mode, flags } = parsed;
  if (mode === null) throw usageError('--mode=encrypt|decrypt is required');
  const requireAppCiphertext = flags.has(REQUIRE_APP_CIPHERTEXT_FLAG);
  if (requireAppCiphertext && mode !== 'encrypt') {
    throw usageError(
      '--require-app-ciphertext is valid only with --mode=encrypt',
    );
  }
  const apply = flags.has(APPLY_FLAG);
  // An encrypt apply with an unproven key would write ciphertext no reader
  // of the deployment can decrypt: the key check is not optional there.
  if (mode === 'encrypt' && apply && !requireAppCiphertext) {
    throw usageError(
      '--mode=encrypt --apply requires --require-app-ciphertext',
    );
  }
  return { mode, apply, requireAppCiphertext };
}

/**
 * A token context built from the same secret configuration as the deployed
 * `auth` instance. `auth.ts` passes neither `secret` nor `secrets`, so Better
 * Auth itself resolves `BETTER_AUTH_SECRETS`, `BETTER_AUTH_SECRET` and
 * `AUTH_SECRET` here exactly as it does in the app. This avoids loading
 * `auth.ts` (Prisma, provider plugins, flags) in a CLI. Token crypto reads only
 * `account.encryptOAuthTokens` and the secret configuration.
 */
export async function createOAuthTokenBackfillContext(): Promise<OAuthTokenContext> {
  const env = process.env;
  // Without any secret Better Auth falls back to its built-in default secret,
  // which would encrypt with a key no deployment uses.
  if (!env.BETTER_AUTH_SECRETS && !env.BETTER_AUTH_SECRET && !env.AUTH_SECRET) {
    throw new Error(OAUTH_TOKEN_BACKFILL_SECRET_MISSING);
  }
  const options: BetterAuthOptions = {
    // Token crypto never uses the base URL. A fixed value keeps unrelated
    // BETTER_AUTH_URL / BASE_URL values in an operator shell from breaking it.
    baseURL: 'http://localhost',
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    account: { encryptOAuthTokens: true },
    logger: { disabled: true },
  };
  return betterAuth(options).$context;
}

/** Proves the context encrypts and decrypts before any row is read. */
async function assertUsableContext(context: OAuthTokenContext): Promise<void> {
  const probe = 'oauth-token-backfill-probe';
  const encrypted = await planTokenRewrite(probe, 'encrypt', context);
  const decrypted = await planTokenRewrite(encrypted.next, 'decrypt', context);
  if (!encrypted.changed || decrypted.next !== probe) {
    throw new OAuthTokenBackfillError('auth-context');
  }
}

interface FieldPlan {
  value: string | null;
  next: string | null;
  format: StoredOAuthTokenFormat;
  changed: boolean;
  verificationFailed: boolean;
}

interface RowPlan {
  access: FieldPlan;
  refresh: FieldPlan;
  /** Writable change: something changes and every rewrite was verified. */
  changed: boolean;
  verificationFailures: number;
}

async function planField(
  value: string | null,
  mode: OAuthTokenBackfillMode,
  context: OAuthTokenContext,
): Promise<FieldPlan> {
  try {
    const plan = await planTokenRewrite(value, mode, context);
    return {
      value,
      next: plan.next,
      format: plan.format,
      changed: plan.changed,
      verificationFailed: false,
    };
  } catch (error) {
    if (error instanceof OAuthTokenBackfillVerificationError) {
      return {
        value,
        next: value,
        format: error.format,
        changed: false,
        verificationFailed: true,
      };
    }
    throw error;
  }
}

async function planRow(
  row: OAuthTokenBackfillAccountRow,
  mode: OAuthTokenBackfillMode,
  context: OAuthTokenContext,
): Promise<RowPlan> {
  const access = await planField(row.accessToken, mode, context);
  const refresh = await planField(row.refreshToken, mode, context);
  const verificationFailures =
    Number(access.verificationFailed) + Number(refresh.verificationFailed);
  return {
    access,
    refresh,
    changed: verificationFailures === 0 && (access.changed || refresh.changed),
    verificationFailures,
  };
}

function emptyFieldCounts(): OAuthTokenFieldCounts {
  return {
    nonempty: 0,
    plaintext: 0,
    ciphertext: 0,
    unreadable: 0,
    bareHexCandidates: 0,
    envelopeCandidates: 0,
    verificationFailed: 0,
  };
}

function addField(counts: OAuthTokenFieldCounts, field: FieldPlan): void {
  if (field.value === null || field.value === '') return;
  counts.nonempty += 1;
  if (field.format === 'plaintext') counts.plaintext += 1;
  if (field.format === 'ciphertext') counts.ciphertext += 1;
  if (field.format === 'unreadable') counts.unreadable += 1;
  const shape = storedOAuthTokenShape(field.value);
  if (shape === 'bare-hex') counts.bareHexCandidates += 1;
  if (shape === 'envelope') counts.envelopeCandidates += 1;
  if (field.verificationFailed) counts.verificationFailed += 1;
}

/** Per-provider classification of every scanned value. */
class ScanTally {
  scannedRows = 0;
  private readonly providers = new Map<string, OAuthTokenProviderCounts>();

  add(providerId: string, plan: RowPlan): void {
    this.scannedRows += 1;
    let counts = this.providers.get(providerId);
    if (!counts) {
      counts = {
        rows: 0,
        access: emptyFieldCounts(),
        refresh: emptyFieldCounts(),
      };
      this.providers.set(providerId, counts);
    }
    counts.rows += 1;
    addField(counts.access, plan.access);
    addField(counts.refresh, plan.refresh);
  }

  total(field: 'access' | 'refresh', key: keyof OAuthTokenFieldCounts): number {
    let total = 0;
    for (const counts of this.providers.values()) total += counts[field][key];
    return total;
  }

  providerReport(): Record<string, OAuthTokenProviderCounts> {
    return Object.fromEntries(
      [...this.providers.entries()].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
  }
}

function writeEvent(stream: OAuthTokenBackfillTextStream, event: object): void {
  stream.write(`${JSON.stringify(event)}\n`);
}

async function findAccounts(
  database: OAuthTokenBackfillDatabase,
  where: OAuthTokenBackfillFindManyArgs['where'],
): Promise<OAuthTokenBackfillAccountRow[]> {
  try {
    return await database.account.findMany({
      where,
      orderBy: { id: 'asc' },
      take: OAUTH_TOKEN_BACKFILL_BATCH_SIZE,
      select: ACCOUNT_SELECT,
    });
  } catch {
    throw new OAuthTokenBackfillError('database');
  }
}

/** Visits rows in ascending id order, one batch at a time, until done or stopped. */
async function forEachBatch(
  database: OAuthTokenBackfillDatabase,
  visit: (rows: OAuthTokenBackfillAccountRow[]) => Promise<'continue' | 'stop'>,
): Promise<void> {
  let cursor: number | null = null;
  for (;;) {
    const rows = await findAccounts(
      database,
      cursor === null ? { id: {} } : { id: { gt: cursor } },
    );
    if ((await visit(rows)) === 'stop') return;
    const last = rows.at(-1);
    if (!last || rows.length < OAUTH_TOKEN_BACKFILL_BATCH_SIZE) return;
    cursor = last.id;
  }
}

/**
 * Writes both token columns only if the row still holds exactly what was
 * read, including `updatedAt`. A storage-only rewrite keeps the timestamp, so
 * a concurrent refresh or metadata update always wins.
 */
async function compareAndSet(
  database: OAuthTokenBackfillDatabase,
  row: OAuthTokenBackfillAccountRow,
  plan: RowPlan,
): Promise<boolean> {
  let result: { count: number };
  try {
    result = await database.account.updateMany({
      where: {
        id: row.id,
        accessToken: row.accessToken,
        refreshToken: row.refreshToken,
        updatedAt: row.updatedAt,
      },
      data: {
        accessToken: plan.access.next,
        refreshToken: plan.refresh.next,
        updatedAt: row.updatedAt,
      },
    });
  } catch {
    throw new OAuthTokenBackfillError('database');
  }
  return result.count === 1;
}

function remainingInField(field: FieldPlan): number {
  return field.changed || field.verificationFailed ? 1 : 0;
}

async function verifyAfterApply(
  database: OAuthTokenBackfillDatabase,
  options: OAuthTokenBackfillOptions,
  context: OAuthTokenContext,
  stdout: OAuthTokenBackfillTextStream,
): Promise<OAuthTokenBackfillVerification> {
  const tally = new ScanTally();
  let remainingValues = 0;
  await forEachBatch(database, async (rows) => {
    for (const row of rows) {
      const plan = await planRow(row, options.mode, context);
      tally.add(row.providerId, plan);
      remainingValues +=
        remainingInField(plan.access) + remainingInField(plan.refresh);
    }
    writeEvent(stdout, {
      event: 'progress',
      phase: 'verify',
      scannedRows: tally.scannedRows,
    });
    return 'continue';
  });
  return {
    scannedRows: tally.scannedRows,
    remainingValues,
    unreadableValues:
      tally.total('access', 'unreadable') +
      tally.total('refresh', 'unreadable'),
    plaintextAccessValues: tally.total('access', 'plaintext'),
    plaintextRefreshValues: tally.total('refresh', 'plaintext'),
    ciphertextAccessValues: tally.total('access', 'ciphertext'),
    ciphertextRefreshValues: tally.total('refresh', 'ciphertext'),
    providers: tally.providerReport(),
  };
}

interface WriteCounters {
  changedRows: number;
  racedUpdates: number;
  verificationFailedValues: number;
}

/** Writes one planned row; returns false when the compare-and-set raced. */
async function writeRow(
  database: OAuthTokenBackfillDatabase,
  row: OAuthTokenBackfillAccountRow,
  plan: RowPlan,
  counters: WriteCounters,
): Promise<boolean> {
  if (await compareAndSet(database, row, plan)) {
    counters.changedRows += 1;
    return true;
  }
  counters.racedUpdates += 1;
  return false;
}

/**
 * A zero-row update means another writer changed the row after it was read.
 * Re-reads raced rows and plans again from their current values, for a bounded
 * number of rounds. Returns the ids still racing.
 */
async function rerunRacedRows(
  database: OAuthTokenBackfillDatabase,
  options: OAuthTokenBackfillOptions,
  context: OAuthTokenContext,
  initial: number[],
  counters: WriteCounters,
  stdout: OAuthTokenBackfillTextStream,
): Promise<number[]> {
  let raced = initial;
  for (let round = 1; round <= RACE_RETRY_ROUNDS && raced.length > 0; round++) {
    const pending = raced;
    raced = [];
    for (
      let start = 0;
      start < pending.length;
      start += OAUTH_TOKEN_BACKFILL_BATCH_SIZE
    ) {
      const ids = pending.slice(start, start + OAUTH_TOKEN_BACKFILL_BATCH_SIZE);
      for (const row of await findAccounts(database, { id: { in: ids } })) {
        const plan = await planRow(row, options.mode, context);
        counters.verificationFailedValues += plan.verificationFailures;
        if (plan.changed && !(await writeRow(database, row, plan, counters))) {
          raced.push(row.id);
        }
      }
    }
    writeEvent(stdout, {
      event: 'progress',
      phase: 'retry',
      round,
      retriedRows: pending.length,
      stillRacedRows: raced.length,
    });
  }
  return raced;
}

/**
 * Proves the exported key is the deployment's before anything is written.
 * Self-consistency is not enough: a wrong key encrypts and decrypts its own
 * output perfectly. So at least one stored value must decrypt as ciphertext
 * (written by the app after encrypted writes were turned on), and no value may
 * be unreadable, which is what app ciphertext looks like under a wrong key.
 * Read-only; stops at the first unreadable value.
 */
async function checkExportedKey(
  database: OAuthTokenBackfillDatabase,
  context: OAuthTokenContext,
): Promise<'passed' | 'failed'> {
  let readableCiphertext = 0;
  let unreadable = false;
  await forEachBatch(database, async (rows) => {
    for (const row of rows) {
      for (const value of [row.accessToken, row.refreshToken]) {
        const format = await classifyStoredOAuthToken(value, context);
        if (format === 'unreadable') {
          unreadable = true;
          return 'stop';
        }
        if (format === 'ciphertext') readableCiphertext += 1;
      }
    }
    return 'continue';
  });
  return !unreadable && readableCiphertext > 0 ? 'passed' : 'failed';
}

function blockingReasonsFor(outcome: {
  exportedKeyCheck: OAuthTokenBackfillExportedKeyCheck;
  unreadableValues: number;
  verificationFailedValues: number;
  racedUnresolvedRows: number;
  verification: OAuthTokenBackfillVerification | null;
}): OAuthTokenBackfillBlockingReason[] {
  const {
    exportedKeyCheck,
    unreadableValues,
    verificationFailedValues,
    racedUnresolvedRows,
    verification,
  } = outcome;
  const reasons: OAuthTokenBackfillBlockingReason[] = [];
  if (exportedKeyCheck === 'failed') reasons.push('exported-key-unproven');
  if (unreadableValues > 0 || (verification?.unreadableValues ?? 0) > 0) {
    reasons.push('unreadable-values');
  }
  if (verificationFailedValues > 0) reasons.push('verification-failed');
  if (racedUnresolvedRows > 0) reasons.push('raced-rows-unresolved');
  if ((verification?.remainingValues ?? 0) > 0) {
    reasons.push('values-remaining-after-apply');
  }
  return reasons;
}

/**
 * Scans every account in ascending id order and, with `apply`, rewrites both
 * token columns through a compare-and-set. Raced rows are re-read and retried;
 * an apply ends with a full verification rescan. Prints NDJSON progress and a
 * final summary to `stdout`.
 */
export async function runOAuthTokenBackfill(
  options: OAuthTokenBackfillOptions,
  database: OAuthTokenBackfillDatabase,
  context: OAuthTokenContext,
  stdout: OAuthTokenBackfillTextStream,
): Promise<OAuthTokenBackfillReport> {
  await assertUsableContext(context);
  const exportedKeyCheck: OAuthTokenBackfillExportedKeyCheck =
    options.requireAppCiphertext
      ? await checkExportedKey(database, context)
      : 'not-requested';
  // An unproven key never writes; the scan still reports what it sees.
  const writes = options.apply && exportedKeyCheck !== 'failed';
  writeEvent(stdout, {
    event: 'progress',
    phase: 'key-check',
    exportedKeyCheck,
  });
  const tally = new ScanTally();
  const counters: WriteCounters = {
    changedRows: 0,
    racedUpdates: 0,
    verificationFailedValues: 0,
  };
  let wouldChangeRows = 0;
  const raced: number[] = [];

  await forEachBatch(database, async (rows) => {
    for (const row of rows) {
      const plan = await planRow(row, options.mode, context);
      tally.add(row.providerId, plan);
      counters.verificationFailedValues += plan.verificationFailures;
      if (!plan.changed) continue;
      wouldChangeRows += 1;
      if (writes && !(await writeRow(database, row, plan, counters))) {
        raced.push(row.id);
      }
    }
    writeEvent(stdout, {
      event: 'progress',
      phase: 'scan',
      scannedRows: tally.scannedRows,
    });
    return 'continue';
  });

  const stillRaced = await rerunRacedRows(
    database,
    options,
    context,
    raced,
    counters,
    stdout,
  );
  const verification = writes
    ? await verifyAfterApply(database, options, context, stdout)
    : null;
  const unreadableValues =
    tally.total('access', 'unreadable') + tally.total('refresh', 'unreadable');
  const blockingReasons = blockingReasonsFor({
    exportedKeyCheck,
    unreadableValues,
    verificationFailedValues: counters.verificationFailedValues,
    racedUnresolvedRows: stillRaced.length,
    verification,
  });

  const report: OAuthTokenBackfillReport = {
    event: 'summary',
    mode: options.mode,
    apply: options.apply,
    batchSize: OAUTH_TOKEN_BACKFILL_BATCH_SIZE,
    scannedRows: tally.scannedRows,
    wouldChangeRows,
    changedRows: counters.changedRows,
    racedUpdates: counters.racedUpdates,
    racedUnresolvedRows: stillRaced.length,
    unreadableValues,
    plaintextAccessValues: tally.total('access', 'plaintext'),
    plaintextRefreshValues: tally.total('refresh', 'plaintext'),
    ciphertextAccessValues: tally.total('access', 'ciphertext'),
    ciphertextRefreshValues: tally.total('refresh', 'ciphertext'),
    verificationFailedValues: counters.verificationFailedValues,
    exportedKeyCheck,
    providers: tally.providerReport(),
    verification,
    status: blockingReasons.length === 0 ? 'ok' : 'incomplete',
    blockingReasons,
  };
  writeEvent(stdout, report);
  return report;
}

function writeError(
  stderr: OAuthTokenBackfillTextStream,
  category: ErrorCategory,
  message?: string,
): void {
  writeEvent(stderr, {
    event: 'error',
    category,
    ...(message ? { message } : {}),
  });
}

/**
 * CLI entry point. Returns the process exit code: 0 clean, 1 incomplete or
 * failed, 2 usage error. Creates no context or database client for a usage
 * error, and always disconnects the database client it created.
 */
export async function runOAuthTokenBackfillCli(
  argv: readonly string[],
  runtime: OAuthTokenBackfillRuntime,
): Promise<number> {
  let parsed: OAuthTokenBackfillOptions | 'help';
  try {
    parsed = parseOAuthTokenBackfillArgs(argv);
  } catch (error) {
    // Usage messages are fixed strings; they never echo an argument.
    const message =
      error instanceof OAuthTokenBackfillError ? error.message : undefined;
    writeError(runtime.stderr, 'usage', message);
    runtime.stderr.write(OAUTH_TOKEN_BACKFILL_USAGE);
    return 2;
  }
  if (parsed === 'help') {
    runtime.stdout.write(OAUTH_TOKEN_BACKFILL_USAGE);
    return 0;
  }

  let context: OAuthTokenContext;
  try {
    context = await runtime.createContext();
    await assertUsableContext(context);
  } catch {
    writeError(runtime.stderr, 'auth-context');
    return 1;
  }

  let database: OAuthTokenBackfillDatabase;
  try {
    database = runtime.createDatabase();
  } catch {
    writeError(runtime.stderr, 'database-config');
    return 1;
  }

  let exitCode = 1;
  try {
    const report = await runOAuthTokenBackfill(
      parsed,
      database,
      context,
      runtime.stdout,
    );
    exitCode = report.status === 'ok' ? 0 : 1;
  } catch (error) {
    writeError(
      runtime.stderr,
      error instanceof OAuthTokenBackfillError ? error.category : 'unexpected',
    );
  }
  try {
    await database.$disconnect();
  } catch {
    writeError(runtime.stderr, 'database-disconnect');
    exitCode = 1;
  }
  return exitCode;
}
