// ---------------------------------------------------------------------------
// The Gmail poller (CAN-10505, Gmail Bots G4): every 10 minutes, at start
// and on resume, one poll reads new mail through G3b's reader and hands each
// custom Bot whose Gmail trigger matches its events through trigger delivery
// (CAN-10217). A search's cursor moves only after every event from it is
// settled, so a crash or a lost reply reads the same mail again and the
// ledger dedupes it. Never two polls at once; each read and each delivery
// checks the release switch, both Bot modes switches and the usage limit.
// Nothing here keeps mail: the cursor file holds times, the status file
// holds outcome kinds, and logs carry fixed text. G5 (CAN-10506) reads the
// status file back through one closed shape and adds check now.
// ---------------------------------------------------------------------------

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  APP_ADVISOR_PROJECT_ID,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  isBotTriggerEventAdmitted,
  type BotGmailTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import {
  GmailTriggerOutcomeSchema,
  type GmailTriggerOutcome,
  type GmailTriggerStatus,
} from '@canopy/protocol/bots/gmail-trigger-status';
import {
  getProviderUsageLockState,
  whenProviderUsageLockStarted,
} from '../agents/provider-usage-lock';
import { writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';
import { isBotModesShellEnabled } from './bot-modes-rollout';
import { isBotTriggersEnabled } from './bot-triggers-rollout';
import type { BotTriggerDeliveryResult } from './bot-trigger-delivery';
import type { GmailReadInput, GmailReadOutcome } from './gmail-trigger-reader';
import type { GmailMailRecord } from './gmail-trigger-search-result';

const MINUTE_MS = 60_000;
const GMAIL_POLL_INTERVAL_MS = 10 * MINUTE_MS;
const GMAIL_POLL_BACKOFF_MS = 30 * MINUTE_MS;
const BACKOFF_AFTER_FAILURES = 3;
/** A search re-reads this much before its cursor (decision 4). */
const OVERLAP_MS = 10 * MINUTE_MS;
/** A Bot not served this long catches up (decision 7). */
const GMAIL_CAUGHT_UP_GAP_MS = 25 * MINUTE_MS;
/** Delivery's own window: older mail is never taken. */
const WINDOW_MS = 7 * 24 * 60 * MINUTE_MS;
const MAX_PAGES = 3;
const GMAIL_EVENTS_PER_BOT = 10;
const GMAIL_LABELS_MAX = 5;
const DELIVERY_DEADLINE_MS = 60_000;
/** Check now polls again only this long after any poll ended (G5). */
const CHECK_NOW_COOLDOWN_MS = 2 * MINUTE_MS;
/** A status this far past its interval, or ahead of the clock, is stale. */
const STALE_MARGIN_MS = 5 * MINUTE_MS;
const INBOX = 'inbox';
const STATE_VERSION = 1;

/** Why no poll may read or deliver now. */
type GateRefusal = {
  readonly kind: 'off' | 'needs_bot_modes' | 'usage_limit';
};

/**
 * A poll's outcome. Every kind but `off` and `no_bots` is what the status
 * file keeps, typed by the schema G5 reads it back with, so a reader reason
 * the schema lacks fails to compile here. Never mail or filter text.
 */
export type GmailPollOutcome =
  | GmailTriggerOutcome
  | { readonly kind: 'off' | 'no_bots' };

export interface GmailPollerDeps {
  readonly now: () => number;
  readonly read: (
    input: Omit<GmailReadInput, 'workOwner'>,
  ) => Promise<GmailReadOutcome>;
  /** Runs `run` once after `ms`; returns its cancel. */
  readonly setTimer: (run: () => void, ms: number) => () => void;
}

interface ListeningBot {
  readonly botId: BotId;
  readonly gmail: BotGmailTriggerSettings;
}

interface Search {
  readonly key: string;
  readonly label: string | null;
  readonly bots: readonly ListeningBot[];
}

const SearchStateSchema = z.strictObject({
  cursor: z.iso.datetime().nullable(),
  lastGoodPollAt: z.iso.datetime(),
});
type SearchState = z.infer<typeof SearchStateSchema>;
const CursorSchema = z.strictObject({
  version: z.literal(STATE_VERSION),
  searches: z.record(z.string().min(1).max(100), SearchStateSchema),
});

/**
 * The status file as `runPoll` writes it. A thrown poll's status has no
 * `skipped`, `labelsOverLimit` or `searchFailed`: they read as false.
 */
const StatusFileSchema = z.strictObject({
  version: z.literal(STATE_VERSION),
  outcome: GmailTriggerOutcomeSchema,
  checkedAt: z.iso.datetime(),
  failures: z.number().int().nonnegative(),
  skipped: z.boolean().optional(),
  labelsOverLimit: z.boolean().optional(),
  searchFailed: z.boolean().optional(),
});

const stateDir = (): string => join(getDataDir(), 'gmail-triggers');
const cursorPath = (): string => join(stateDir(), 'cursor.json');
const statusPath = (): string => join(stateDir(), 'status.json');

/**
 * The cursor file: `none` when missing or not valid JSON (rewritten),
 * `keep` when a later app wrote it or reading it fails (never overwritten).
 */
async function readState<T>(
  path: string,
  schema: z.ZodType<T>,
): Promise<T | 'none' | 'keep'> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return isMissingFileError(error) ? 'none' : 'keep';
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'none';
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const version = isRecord(value) ? value.version : undefined;
  return typeof version === 'number' && version > STATE_VERSION
    ? 'keep'
    : 'none';
}

async function writeState(path: string, value: unknown): Promise<void> {
  await mkdir(stateDir(), { recursive: true });
  await writeFileAtomically(path, `${JSON.stringify(value, null, 2)}\n`, {
    durable: true,
  });
}

/** Whether a poll may read or deliver now; the reason it can't otherwise. */
function gate(): GateRefusal | null {
  if (!isBotTriggersEnabled()) return { kind: 'off' };
  if (!isBotModesShellEnabled()) return { kind: 'needs_bot_modes' };
  if (getProviderUsageLockState('claude').locked)
    return { kind: 'usage_limit' };
  return null;
}

async function readGmail(
  botId: BotId,
): Promise<BotGmailTriggerSettings | null> {
  const { readBotSettingsForArchive } = await import('./bot-settings');
  const triggers = await readBotSettingsForArchive(botId, {
    strictRead: true,
  }).then(
    (settings) => settings.triggers,
    () => null,
  );
  return triggers?.gmail?.events.new_mail === true ? triggers.gmail : null;
}

async function listeningBots(): Promise<ListeningBot[]> {
  const { readVisibleBots } = await import('./bot-services-runtime');
  const bots: ListeningBot[] = [];
  for (const bot of await readVisibleBots()) {
    if (bot.kind !== 'custom') continue;
    const gmail = await readGmail(bot.botId);
    if (gmail !== null) bots.push({ botId: bot.botId, gmail });
  }
  return bots.sort((a, b) => a.botId.localeCompare(b.botId));
}

const searchKey = (label: string | null): string =>
  label === null ? INBOX : `label:${label}`;

/**
 * The base search for Bots with no Label, then one per Label, at most 5:
 * the first by their Bot's earliest `since`, ties by botId (CAN-10501).
 */
function planGmailSearches(bots: readonly ListeningBot[]): {
  readonly searches: Search[];
  readonly labelsOverLimit: boolean;
} {
  const order = [...bots].sort(
    (a, b) =>
      Date.parse(a.gmail.since) - Date.parse(b.gmail.since) ||
      a.botId.localeCompare(b.botId),
  );
  const labels: string[] = [];
  for (const { gmail } of order)
    if (gmail.label !== null && !labels.includes(gmail.label))
      labels.push(gmail.label);
  const kept = labels.slice(0, GMAIL_LABELS_MAX).sort();
  const searches: Search[] = [null, ...kept]
    .map((label) => ({
      key: searchKey(label),
      label,
      bots: bots.filter((bot) => bot.gmail.label === label),
    }))
    .filter((search) => search.bots.length > 0);
  return { searches, labelsOverLimit: labels.length > GMAIL_LABELS_MAX };
}

/**
 * Gmail's `after:` (its receipt time) for a search: its oldest need, the
 * cursor less the overlap but never before a Bot's `since`, so mail Gmail
 * received before Turn on never returns, whatever date it carries.
 */
function gmailAfterSeconds(
  search: Search,
  state: SearchState | undefined,
  startedAt: number,
): number {
  const cursor =
    state?.cursor == null ? -Infinity : Date.parse(state.cursor) - OVERLAP_MS;
  const need = Math.min(
    ...search.bots.map((bot) => Math.max(cursor, Date.parse(bot.gmail.since))),
  );
  return Math.floor(Math.max(need, startedAt - WINDOW_MS, 0) / 1000);
}

/**
 * The newest date seen, never moving back. A date G3b clamped to the
 * poll's start (ahead of this computer) never moves it.
 */
function advanceGmailCursor(
  cursor: string | null,
  records: readonly GmailMailRecord[],
  startedAt: number,
): string | null {
  let best = cursor === null ? -Infinity : Date.parse(cursor);
  for (const { receivedAt } of records) {
    const at = Date.parse(receivedAt);
    if (at < startedAt && at > best) best = at;
  }
  return Number.isFinite(best) ? new Date(best).toISOString() : null;
}

/** From (any entry) and Subject (every word) as set; Label is the search. */
function matchesGmailFilter(
  gmail: BotGmailTriggerSettings,
  record: GmailMailRecord,
): boolean {
  const sender = record.senderAddress;
  const from =
    gmail.from.length === 0 ||
    gmail.from.some((entry) =>
      entry.startsWith('@') ? sender.endsWith(entry) : sender === entry,
    );
  const subject = record.subject.toLowerCase();
  return (
    from && gmail.subject.every((word) => subject.includes(word.toLowerCase()))
  );
}

const dedupeKeyOf = (record: GmailMailRecord): string =>
  `gmail:msg:${record.messageId}`;

function gmailEvent(
  botId: BotId,
  record: GmailMailRecord,
): Record<string, unknown> {
  const sender =
    record.senderName === null
      ? record.senderAddress
      : `${record.senderName} <${record.senderAddress}>`;
  return {
    botId,
    source: 'gmail',
    kind: 'new_mail',
    dedupeKey: dedupeKeyOf(record),
    itemKey: `gmail:thread:${record.threadId}`,
    occurredAt: record.receivedAt,
    title: record.subject,
    url: record.url,
    body: `From: ${sender}\n\n${record.snippet}`,
  };
}

/** Settled: nothing about it is left to read again (see the D0). */
function isSettled(result: BotTriggerDeliveryResult): boolean {
  return (
    result.kind === 'accepted' ||
    result.kind === 'duplicate' ||
    (result.kind === 'dropped' && result.reason !== 'trigger_off')
  );
}

const defaultDeps: GmailPollerDeps = {
  now: () => Date.now(),
  read: async (input) => {
    const [{ readGmailTriggerMail }, { resolveHelperWorkOwner }] =
      await Promise.all([
        import('./gmail-trigger-reader'),
        import('../ollama/helper-invocation'),
      ]);
    const workOwner = await resolveHelperWorkOwner({
      workspaceId: APP_ADVISOR_PROJECT_ID,
    });
    return readGmailTriggerMail({ ...input, workOwner: workOwner ?? null });
  },
  setTimer: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

let deps: GmailPollerDeps = defaultDeps;
let controller: AbortController | null = null;
let inFlight: Promise<GmailPollOutcome> | null = null;
let cancelTimer: (() => void) | null = null;
let failures = 0;
/** When the last poll that wrote a status ended, by `deps.now`. */
let lastPollEndedAt: number | null = null;
/** The deny list for the next read (G3b): carried from every read. */
let disallowedTools: readonly string[] = [];

/** Resolves with `null` after the deadline; the work still finishes. */
function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let cancel = (): void => undefined;
  const deadline = new Promise<null>((resolve) => {
    cancel = deps.setTimer(() => resolve(null), ms);
  });
  return Promise.race([work, deadline]).finally(() => cancel());
}

/**
 * One Bot's events from what its search found: re-read its settings, keep
 * the mail its filter and `since` admit, the newest 10 delivered and the
 * rest recorded as dropped. Null when its results are unknown.
 */
async function deliverForBot(
  bot: ListeningBot,
  search: Search,
  records: readonly GmailMailRecord[],
  state: SearchState | undefined,
  startedAt: number,
): Promise<{ settled: boolean; capped: boolean; caughtUp: boolean } | null> {
  const gmail = await readGmail(bot.botId);
  if (gmail === null || searchKey(gmail.label) !== search.key)
    return { settled: true, capped: false, caughtUp: false };
  const triggers = { linear: null, github: null, webhook: null, gmail };
  const admitted = [
    ...new Map(records.map((record) => [record.messageId, record])).values(),
  ]
    .filter(
      (record) =>
        matchesGmailFilter(gmail, record) &&
        isBotTriggerEventAdmitted(triggers, {
          source: 'gmail',
          kind: 'new_mail',
          occurredAt: record.receivedAt,
        }),
    )
    .sort(
      (a, b) =>
        Date.parse(b.receivedAt) - Date.parse(a.receivedAt) ||
        b.messageId.localeCompare(a.messageId),
    );
  const reference = Math.max(
    state === undefined ? -Infinity : Date.parse(state.lastGoodPollAt),
    Date.parse(gmail.since),
  );
  const caughtUp = startedAt - reference > GMAIL_CAUGHT_UP_GAP_MS;
  const delivery = await import('./bot-trigger-delivery');
  // The cap counts new mail only: overlap mail the ledger already holds
  // never takes a slot from mail it doesn't (this poll is its only writer).
  const unrecorded = await delivery.unrecordedBotTriggerKeys(
    bot.botId,
    'gmail',
    admitted.map(dedupeKeyOf),
  );
  if (unrecorded === null) return { settled: false, capped: false, caughtUp };
  const fresh = admitted.filter((record) =>
    unrecorded.has(dedupeKeyOf(record)),
  );
  const events = fresh
    .slice(0, GMAIL_EVENTS_PER_BOT)
    .reverse()
    .map((record) => gmailEvent(bot.botId, record));
  const over = fresh
    .slice(GMAIL_EVENTS_PER_BOT)
    .map((record) => gmailEvent(bot.botId, record));
  if (events.length === 0) return { settled: true, capped: false, caughtUp };
  const results = await within(
    (async (): Promise<BotTriggerDeliveryResult[]> => {
      const batch = await delivery.deliverBotTriggerBatch(
        caughtUp
          ? { live: [], caughtUp: events }
          : { live: events, caughtUp: [] },
      );
      const dropped =
        over.length === 0
          ? []
          : await delivery.recordDroppedBotTriggerEvents(over);
      return [...batch.live, ...batch.caughtUp, ...dropped];
    })(),
    DELIVERY_DEADLINE_MS,
  );
  if (results === null) return null;
  return {
    settled: results.every(isSettled),
    capped: over.length > 0,
    caughtUp,
  };
}

function readOutcome(
  out: Exclude<GmailReadOutcome, { readonly kind: 'ok' }>,
): GmailPollOutcome {
  if (out.kind === 'not_connected')
    return { kind: 'not_connected', reason: out.reason };
  if (out.kind === 'error') return { kind: 'error', reason: out.reason };
  return { kind: out.kind };
}

interface PollResult {
  readonly outcome: GmailPollOutcome;
  /** What the status file gets; null writes nothing (switch off, no Bot). */
  readonly status: Record<string, unknown> | null;
}

async function pollOnce(signal: AbortSignal): Promise<PollResult> {
  const startedAt = deps.now();
  if (!isBotTriggersEnabled())
    return { outcome: { kind: 'off' }, status: null };
  const bots = await listeningBots();
  if (bots.length === 0) return { outcome: { kind: 'no_bots' }, status: null };
  const stored = await readState(cursorPath(), CursorSchema);
  if (stored === 'keep')
    return { outcome: { kind: 'error', reason: 'state' }, status: null };
  const previous = stored === 'none' ? {} : stored.searches;
  const { searches, labelsOverLimit } = planGmailSearches(bots);
  const next: Record<string, SearchState> = {};
  let skipped = false;
  let caughtUp = false;
  let failure: GmailPollOutcome | null = null;
  let stop: GmailPollOutcome | null = gate();
  let read = 0;
  for (const search of searches) {
    const state = previous[search.key];
    if (state !== undefined) next[search.key] = state;
    if (stop !== null) continue;
    const records: GmailMailRecord[] = [];
    let pageToken: string | null = null;
    let failed = false;
    for (let page = 0; page < MAX_PAGES && stop === null; page += 1) {
      const out = await deps.read({
        search: {
          afterEpochSeconds: gmailAfterSeconds(search, state, startedAt),
          label: search.label,
          pageToken,
        },
        disallowedTools,
        observedAt: new Date(startedAt),
        signal,
      });
      disallowedTools = out.disallowedTools;
      if (signal.aborted)
        return {
          outcome: { kind: 'error', reason: 'cancelled' },
          status: null,
        };
      if (out.kind === 'error') {
        // An unknown outcome for this search only; the others still run.
        failure ??= readOutcome(out);
        failed = true;
        break;
      }
      // Not linked, no tool, or a usage limit: the same for every search.
      if (out.kind !== 'ok') stop = readOutcome(out);
      else {
        records.push(...out.messages);
        pageToken = out.nextPageToken;
        if (pageToken === null) break;
        stop = gate();
      }
    }
    stop ??= gate();
    if (failed || stop !== null) continue;
    read += 1;
    if (pageToken !== null) skipped = true;
    let settled = true;
    for (const bot of search.bots) {
      const done = await deliverForBot(bot, search, records, state, startedAt);
      if (done === null)
        logMainProcessWarn('Gmail triggers: a delivery passed its deadline');
      settled &&= done?.settled ?? false;
      skipped ||= done?.capped ?? false;
      caughtUp ||= done?.caughtUp ?? false;
    }
    // Read again: a switch turned off during delivery may have dropped mail.
    stop = gate();
    if (signal.aborted) break;
    // Read and delivered: live from here. The cursor moves only if every
    // event settled.
    if (stop === null)
      next[search.key] = {
        cursor: settled
          ? advanceGmailCursor(state?.cursor ?? null, records, startedAt)
          : (state?.cursor ?? null),
        lastGoodPollAt: new Date(startedAt).toISOString(),
      };
  }
  if (signal.aborted)
    return { outcome: { kind: 'error', reason: 'cancelled' }, status: null };
  try {
    await writeState(cursorPath(), { version: STATE_VERSION, searches: next });
  } catch (error) {
    logMainProcessWarn('Gmail triggers: the cursor could not be saved', error);
  }
  const outcome: GmailPollOutcome =
    stop ??
    (read === 0 && failure !== null ? failure : { kind: 'ok', caughtUp });
  if (outcome.kind === 'off') return { outcome, status: null };
  return {
    outcome,
    status: { skipped, labelsOverLimit, searchFailed: failure !== null },
  };
}

async function runPoll(): Promise<GmailPollOutcome> {
  const signal = controller?.signal;
  if (signal === undefined || signal.aborted) return { kind: 'off' };
  let result: Awaited<ReturnType<typeof pollOnce>>;
  try {
    result = await pollOnce(signal);
  } catch (error) {
    // Only the error's name: what it carries could quote mail.
    logMainProcessWarn(
      `Gmail triggers: a poll failed (${error instanceof Error ? error.name : 'unknown'})`,
    );
    result = { outcome: { kind: 'error', reason: 'failed' }, status: {} };
  }
  // A stopped poll's outcome changes nothing; a later start has its own.
  if (signal.aborted) return result.outcome;
  if (result.status !== null) lastPollEndedAt = deps.now();
  if (result.outcome.kind === 'error' && result.outcome.reason !== 'cancelled')
    failures += 1;
  else if (result.outcome.kind === 'ok') failures = 0;
  // The last outcome only, rewritten each poll (G5 reads it).
  if (result.status !== null)
    await writeState(statusPath(), {
      version: STATE_VERSION,
      outcome: result.outcome,
      checkedAt: new Date(deps.now()).toISOString(),
      failures,
      ...result.status,
    }).catch((error: unknown) =>
      logMainProcessWarn(
        'Gmail triggers: the status could not be saved',
        error,
      ),
    );
  return result.outcome;
}

/**
 * Polls now, or joins the poll under way (single flight). G5's "check
 * again" calls this; refused (`off`) until the poller has started.
 */
export function pollGmailTriggers(): Promise<GmailPollOutcome> {
  if (inFlight !== null) return inFlight;
  const poll: Promise<GmailPollOutcome> = runPoll().finally(() => {
    if (inFlight === poll) inFlight = null;
  });
  inFlight = poll;
  return poll;
}

/**
 * The last poll's status (G5), with the switches as they are now, read after
 * the file so a switch turned off meanwhile wins. Anything off the file's
 * schema is `unchecked`; nothing from the file is echoed but its fields.
 */
export async function readGmailTriggerStatus(): Promise<GmailTriggerStatus> {
  const stored = await readState(statusPath(), StatusFileSchema);
  const refusal = gate();
  if (refusal !== null) return { state: refusal.kind };
  if (typeof stored === 'string') return { state: 'unchecked' };
  const failing = stored.failures >= BACKOFF_AFTER_FAILURES;
  const interval = failing ? GMAIL_POLL_BACKOFF_MS : GMAIL_POLL_INTERVAL_MS;
  const age = deps.now() - Date.parse(stored.checkedAt);
  return {
    state: 'checked',
    outcome: stored.outcome,
    checkedAt: stored.checkedAt,
    stale: age > 2 * interval + STALE_MARGIN_MS || age < -STALE_MARGIN_MS,
    failing,
    skipped: stored.skipped ?? false,
    labelsOverLimit: stored.labelsOverLimit ?? false,
    searchFailed: stored.searchFailed ?? false,
  };
}

/**
 * Check now (G5): joins the poll under way, or polls once unless a switch
 * refuses or a poll ended in the last 2 minutes (each poll is up to 18 paid
 * reads), then answers the status. Its own poll re-arms the timer, so the
 * next timer poll is a full interval later.
 */
export async function checkGmailTriggersNow(): Promise<GmailTriggerStatus> {
  if (gate() === null) {
    const joined = inFlight !== null;
    // A clock set back since the last poll ends the wait.
    const since =
      lastPollEndedAt === null ? null : deps.now() - lastPollEndedAt;
    if (
      joined ||
      since === null ||
      since < 0 ||
      since >= CHECK_NOW_COOLDOWN_MS
    ) {
      await pollGmailTriggers();
      if (!joined) arm();
    }
  }
  return readGmailTriggerStatus();
}

/** One timer: armed when a tick starts, re-armed when its poll settles. */
function arm(): void {
  if (controller === null || controller.signal.aborted) return;
  cancelTimer?.();
  cancelTimer = deps.setTimer(
    tick,
    failures >= BACKOFF_AFTER_FAILURES
      ? GMAIL_POLL_BACKOFF_MS
      : GMAIL_POLL_INTERVAL_MS,
  );
}

function tick(): void {
  arm();
  void pollGmailTriggers().then(arm);
}

interface PowerEvents {
  on(event: 'resume', listener: () => void): unknown;
  removeListener(event: 'resume', listener: () => void): unknown;
}

/**
 * Main's startup, after trigger delivery: the first poll once the usage
 * lock has restored its schedule, one on each resume, then the timer.
 * Returns the disposer, which cancels a read under way and the timer.
 */
export function startGmailTriggerPoller(
  power: PowerEvents,
  options: GmailPollerDeps = defaultDeps,
): () => void {
  deps = options;
  controller = new AbortController();
  const mine = controller;
  failures = 0;
  lastPollEndedAt = null;
  disallowedTools = [];
  power.on('resume', tick);
  void (whenProviderUsageLockStarted() ?? Promise.resolve()).then(() => {
    if (!mine.signal.aborted) tick();
  });
  return () => {
    mine.abort();
    power.removeListener('resume', tick);
    if (controller === mine) {
      cancelTimer?.();
      cancelTimer = null;
      controller = null;
      inFlight = null;
    }
  };
}
