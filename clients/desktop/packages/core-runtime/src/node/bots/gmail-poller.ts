// ---------------------------------------------------------------------------
// The Gmail poller (CAN-10505, Gmail Bots G4): every 10 minutes, at start
// and on resume, one poll reads new mail through G3b's reader and hands each
// Bot whose Gmail trigger matches its events through trigger delivery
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
import { isRecord } from '../type-guards';
import { type BotId } from '@canopy/protocol/chat-targets';
import {
  isBotTriggerEventAdmitted,
  type BotGmailTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import type {
  GmailTriggerOutcome,
  GmailTriggerStatus,
} from '@canopy/protocol/bots/gmail-trigger-status';
import {
  BotGmailCursorFileSchema,
  BotGmailStatusFileSchema,
  type BotGmailSearchState as SearchState,
  type BotGmailTask,
  type BotGmailAnswer,
  type BotGmailPage,
} from '@canopy/protocol/canopy-core';
import { writeBotFileAtomically } from './registry-store';
type GmailMailRecord = Extract<
  BotGmailPage,
  { kind: 'ok' }
>['messages'][number];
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
  readonly dataRoot: string;
  readonly enabled: () => boolean;
  readonly shellEnabled: () => boolean;
  readonly locked: () => boolean;
  readonly visible: () => Promise<readonly { kind: string; botId: BotId }[]>;
  /** In daemon custody, the Bots allowed to use the person's own login now. */
  readonly personalBots?: () => Promise<ReadonlySet<BotId>>;
  readonly settings: (botId: BotId) => Promise<BotGmailTriggerSettings | null>;
  readonly host: (
    task: BotGmailTask,
    signal: AbortSignal,
  ) => Promise<BotGmailAnswer>;
  readonly log: (message: string) => void;
  readonly syncDirectory?: (path: string) => Promise<void>;
  readonly rearm?: (ms: number) => void;
}
export interface GmailPoller {
  pollGmailTriggers(): Promise<GmailPollOutcome>;
  checkGmailTriggersNow(): Promise<GmailTriggerStatus>;
  readGmailTriggerStatus(): Promise<GmailTriggerStatus>;
  interval(): number;
  stop(): void;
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

export function createGmailPoller(deps: GmailPollerDeps): GmailPoller {
  const controller = new AbortController();
  // A poll replaces every cursor, and listeners on the same label share
  // one. A Personal-only poll must neither drop nor advance desktop cursors.
  const stateDir = (): string =>
    join(deps.dataRoot, 'gmail-triggers', deps.personalBots ? 'personal' : '');
  const cursorPath = (): string => join(stateDir(), 'cursor.json');
  const statusPath = (): string => join(stateDir(), 'status.json');

  /**
   * The cursor file: `none` when missing or not valid JSON (rewritten),
   * `keep` when a later app wrote it or reading it fails (never overwritten).
   */
  async function readState<T>(
    path: string,
    schema: {
      safeParse(
        value: unknown,
      ): { success: true; data: T } | { success: false };
    },
  ): Promise<T | 'none' | 'keep'> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      return isRecord(error) && error.code === 'ENOENT' ? 'none' : 'keep';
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
    await writeBotFileAtomically(path, `${JSON.stringify(value, null, 2)}\n`, {
      durable: true,
      syncDirectory: deps.syncDirectory,
    });
  }

  /** Whether a poll may read or deliver now; the reason it can't otherwise. */
  function gate(): GateRefusal | null {
    if (!deps.enabled()) return { kind: 'off' };
    if (!deps.shellEnabled()) return { kind: 'needs_bot_modes' };
    if (deps.locked()) return { kind: 'usage_limit' };
    return null;
  }

  // A Bot can disappear during the connector read. A failed strict read
  // removes that listener without abandoning other Bots or label searches.
  async function readGmail(
    botId: BotId,
  ): Promise<BotGmailTriggerSettings | null> {
    return deps.settings(botId).catch(() => null);
  }

  async function listeningBots(): Promise<ListeningBot[]> {
    const bots: ListeningBot[] = [];
    const visible = await deps.visible();
    const personal = deps.personalBots ? await deps.personalBots() : undefined;
    // CAN-10646: in desktop custody the default Bot listens too.
    for (const bot of visible) {
      if (personal && !personal.has(bot.botId)) continue;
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
      ...search.bots.map((bot) =>
        Math.max(cursor, Date.parse(bot.gmail.since)),
      ),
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
      from &&
      gmail.subject.every((word) => subject.includes(word.toLowerCase()))
    );
  }

  const dedupeKeyOf = (record: GmailMailRecord): string =>
    `gmail:msg:${record.messageId}`;

  function gmailEvent(
    botId: BotId,
    record: GmailMailRecord,
  ): Extract<BotGmailTask, { kind: 'deliver' }>['events'][number] {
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

  let inFlight: Promise<GmailPollOutcome> | null = null;

  let failures = 0;
  /** When the last poll that wrote a status ended, by `deps.now`. */
  let lastPollEndedAt: number | null = null;
  /** The deny list for the next read (G3b): carried from every read. */
  let disallowedTools: readonly string[] = [];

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

    // A Bot can move while a page or the ledger lookup is in flight.
    if (deps.personalBots && !(await deps.personalBots()).has(bot.botId))
      return { settled: false, capped: false, caughtUp: false };
    const lookup = await deps.host(
      { kind: 'lookup', botId: bot.botId, keys: admitted.map(dedupeKeyOf) },
      controller.signal,
    );
    const unrecorded =
      lookup.kind === 'lookup' && lookup.keys !== null
        ? new Set(lookup.keys)
        : null;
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

    if (deps.personalBots && !(await deps.personalBots()).has(bot.botId))
      return { settled: false, capped: false, caughtUp: false };
    if (gate() !== null || controller.signal.aborted) return null;
    const result = await deps.host(
      { kind: 'deliver', events, over, caughtUp },
      controller.signal,
    );
    return {
      settled: result.kind === 'deliver' && result.settled,
      capped: over.length > 0,
      caughtUp,
    };
  }
  function readOutcome(
    out: Exclude<BotGmailPage, { readonly kind: 'ok' }>,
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
    if (!deps.enabled()) return { outcome: { kind: 'off' }, status: null };
    const bots = await listeningBots();
    if (bots.length === 0)
      return { outcome: { kind: 'no_bots' }, status: null };
    const stored = await readState(cursorPath(), BotGmailCursorFileSchema);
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
        // A previous search or page may have taken minutes. Leave a stale
        // search at its old cursor and plan it afresh on the next poll.
        if (deps.personalBots) {
          const personal = await deps.personalBots();
          if (search.bots.some((bot) => !personal.has(bot.botId))) {
            failure ??= { kind: 'error', reason: 'failed' };
            failed = true;
            break;
          }
          stop = gate();
          if (signal.aborted || stop !== null) break;
        }
        const answer: BotGmailAnswer = await deps.host(
          {
            kind: 'read',
            search: {
              afterEpochSeconds: gmailAfterSeconds(search, state, startedAt),
              label: search.label,
              pageToken,
            },
            disallowedTools: [...disallowedTools],
            observedAt: new Date(startedAt).toISOString(),
          },
          signal,
        );
        if (answer.kind !== 'read') throw new Error('Gmail reader unavailable');
        const out: BotGmailPage = answer.page;
        disallowedTools = answer.disallowedTools;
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
        const done = await deliverForBot(
          bot,
          search,
          records,
          state,
          startedAt,
        );
        if (done === null)
          deps.log('Gmail triggers: a delivery passed its deadline');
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
      await writeState(cursorPath(), {
        version: STATE_VERSION,
        searches: next,
      });
    } catch {
      deps.log('Gmail triggers: the cursor could not be saved');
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
      deps.log(
        `Gmail triggers: a poll failed (${error instanceof Error ? error.name : 'unknown'})`,
      );
      result = { outcome: { kind: 'error', reason: 'failed' }, status: {} };
    }
    // A stopped poll's outcome changes nothing; a later start has its own.
    if (signal.aborted) return result.outcome;
    if (result.status !== null) lastPollEndedAt = deps.now();
    if (
      result.outcome.kind === 'error' &&
      result.outcome.reason !== 'cancelled'
    )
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
      }).catch(() => deps.log('Gmail triggers: the status could not be saved'));
    return result.outcome;
  }

  /**
   * Polls now, or joins the poll under way (single flight). G5's "check
   * again" calls this; refused (`off`) until the poller has started.
   */
  function pollGmailTriggers(): Promise<GmailPollOutcome> {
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
  async function readGmailTriggerStatus(): Promise<GmailTriggerStatus> {
    const stored = await readState(statusPath(), BotGmailStatusFileSchema);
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
  async function checkGmailTriggersNow(): Promise<GmailTriggerStatus> {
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
        if (!joined) deps.rearm?.(interval());
      }
    }
    return readGmailTriggerStatus();
  }

  function interval(): number {
    return failures >= BACKOFF_AFTER_FAILURES
      ? GMAIL_POLL_BACKOFF_MS
      : GMAIL_POLL_INTERVAL_MS;
  }
  return {
    pollGmailTriggers,
    checkGmailTriggersNow,
    readGmailTriggerStatus,
    interval,
    stop: () => controller.abort(),
  };
}
