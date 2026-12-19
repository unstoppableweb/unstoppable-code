/**
 * CAN-10221 (Bot triggers S6c-2): a Bot's answer to a Linear event, posted
 * back on the issue by the Unstoppable app, through the cloud
 * (`POST /api/v1/linear/replies`, S6c-1).
 *
 * One record per event the cloud delivered (its `dedupeKey`), in
 * `bot-triggers/replies.json`; main is its only writer, under one lock. The
 * inbox notes each Bot an event addresses before S2 stores it and settles
 * them after: a Bot S2 didn't take leaves, and so does a repeat of one
 * Linear change another event already holds (one change, one reply).
 *
 * The pass answers a record once every Bot's turn has settled (or a day
 * has passed): the S2 ledger says which chat the event went to, the chat
 * state says how the turn that message started ended. Only a turn that
 * completed and was not abandoned gives text, read from the turn that
 * carried the message on (its own, or the one that resumed it after a
 * restart). Each event runs as its own turn, so one issue's answer never
 * lands on another. One answer is the comment's whole text; several are
 * joined into one comment, one section per Bot. The Bots' names go along,
 * and the cloud credits the comment to the Bot, or to the owner's Bots when
 * there are several (CAN-10413); a lone Bot's icon goes along as its avatar
 * (CAN-10458). The cloud keeps it to one comment per
 * event, so a resend after a lost answer posts nothing new; a call Linear
 * or the cloud couldn't take now is sent again, at most five times.
 * Logs carry counts and outcomes only, never text, names or issues.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  BOT_TRIGGER_REPLY_PATH,
  BOT_TRIGGER_REPLY_TEXT_MAX,
  BotIconAvatarSchema,
  BotTriggerReplyResultSchema,
  type BotIconAvatar,
  type BotTriggerReplyOutcome,
} from '@canopy/protocol/bots/bot-trigger-reply';
import { writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';
import {
  chatTurnEnded,
  type ChatTurnStateCommit,
} from '../services/chat-turn-state-handoff';
import { isBotTriggersEnabled } from './bot-triggers-rollout';

const MINUTE_MS = 60_000;
/** A Bot not yet in its ledger: the cloud's resend lands within this. */
const NOT_STORED_GRACE_MS = 30 * MINUTE_MS;
/** Past this, a record posts the answers it has. */
const SETTLE_LIMIT_MS = 24 * 60 * MINUTE_MS;
/** Records go after this, as the ledger's window (the cloud keeps 14 days). */
const RECORD_KEEP_MS = 7 * 24 * 60 * MINUTE_MS;
/** Waits before each new send of a post that didn't go through. */
const RETRY_DELAYS_MS = [1, 5, 15, 60].map((minutes) => minutes * MINUTE_MS);
const PASS_INTERVAL_MS = MINUTE_MS;
/**
 * After a turn ends, one more pass this soon: the turn's final answer can
 * reach its transcript just after the commit that ended it.
 */
const TURN_END_RETRY_MS = 2_000;

const RecordSchema = z.strictObject({
  accountId: z.string().min(1).max(256),
  createdAt: z.iso.datetime(),
  bots: z
    .array(
      z.strictObject({
        botId: z.string().min(1).max(512),
        ledgerKey: z.string().regex(/^[0-9a-f]{32}$/),
      }),
    )
    .max(50),
  state: z.enum(['waiting', 'done']),
  attempts: z.number().int().min(0).max(10),
  nextAttemptAt: z.iso.datetime().optional(),
  outcome: z.string().max(32).optional(),
});

const FileSchema = z.strictObject({
  version: z.literal(1),
  records: z.record(z.string().min(1).max(512), RecordSchema),
});

type ReplyRecord = z.infer<typeof RecordSchema>;
type ReplyFile = z.infer<typeof FileSchema>;

/** One Bot an event addresses, by its ledger key. */
export interface BotTriggerReplyTarget {
  readonly botId: string;
  readonly ledgerKey: string;
}

const filePath = (): string =>
  join(getDataDir(), 'bot-triggers', 'replies.json');

let lock: Promise<void> = Promise.resolve();
/** The installed turn wake's removal; one per main process. */
let turnWake: (() => void) | null = null;
/**
 * Whether a turn's end may let a record post (CAN-10410's turn wake reads
 * it): true until a pass has read the records, from each note until the
 * next pass, and after a pass that leaves one of this account's records
 * waiting and not held back for a retry. The minute timer is the backstop.
 */
let mayWait = true;

function withLock<T>(run: () => Promise<T>): Promise<T> {
  const current = lock.then(run, run);
  lock = current.then(
    () => undefined,
    () => undefined,
  );
  return current;
}

/** The records, or null when the file can't be read (never overwritten). */
async function readFileRecords(): Promise<ReplyFile | null> {
  let text: string;
  try {
    text = await readFile(filePath(), 'utf8');
  } catch (error) {
    return isMissingFileError(error) ? { version: 1, records: {} } : null;
  }
  try {
    const parsed = FileSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function writeFileRecords(file: ReplyFile): Promise<void> {
  await mkdir(join(getDataDir(), 'bot-triggers'), { recursive: true });
  await writeFileAtomically(filePath(), `${JSON.stringify(file)}\n`, {
    durable: true,
  });
}

/** Changes the records under the lock; nothing when they can't be read. */
function update(change: (file: ReplyFile) => boolean): Promise<void> {
  return withLock(async () => {
    const file = await readFileRecords();
    if (file === null) {
      logMainProcessWarn('Bot triggers: the reply records are unreadable');
      return;
    }
    if (change(file)) await writeFileRecords(file);
  });
}

const sameTarget = (
  a: BotTriggerReplyTarget,
  b: BotTriggerReplyTarget,
): boolean => a.botId === b.botId && a.ledgerKey === b.ledgerKey;

/**
 * Before S2 stores them: the Bots a delivered event addresses, for the
 * account it was delivered to.
 */
export function noteBotTriggerReplyTargets(
  accountId: string,
  dedupeKey: string,
  targets: readonly BotTriggerReplyTarget[],
  now: number = Date.now(),
): Promise<void> {
  if (targets.length === 0) return Promise.resolve();
  mayWait = true;
  return update((file) => {
    const record: ReplyRecord = file.records[dedupeKey] ?? {
      accountId,
      createdAt: new Date(now).toISOString(),
      bots: [],
      state: 'waiting',
      attempts: 0,
    };
    // A finished record (a resend after its post) takes no one new.
    if (record.state === 'done') return false;
    const added = targets.filter(
      (target) => !record.bots.some((bot) => sameTarget(bot, target)),
    );
    if (added.length === 0 && file.records[dedupeKey] !== undefined)
      return false;
    file.records[dedupeKey] = {
      ...record,
      bots: [
        ...record.bots,
        ...added.map(({ botId, ledgerKey }) => ({ botId, ledgerKey })),
      ],
    };
    return true;
  });
}

/**
 * After S2: a Bot it didn't take leaves; a repeat of a Linear change that
 * another event's record already holds leaves too.
 */
export function settleBotTriggerReplyTargets(
  dedupeKey: string,
  results: readonly (BotTriggerReplyTarget & {
    readonly outcome: 'accepted' | 'duplicate' | 'other';
  })[],
): Promise<void> {
  return update((file) => {
    const record = file.records[dedupeKey];
    if (record === undefined || record.state === 'done') return false;
    const leaving = results.filter(
      (result) =>
        result.outcome === 'other' ||
        (result.outcome === 'duplicate' &&
          Object.entries(file.records).some(
            ([key, other]) =>
              key !== dedupeKey &&
              other.bots.some((bot) => sameTarget(bot, result)),
          )),
    );
    if (leaving.length === 0) return false;
    const bots = record.bots.filter(
      (bot) => !leaving.some((result) => sameTarget(result, bot)),
    );
    if (bots.length === 0) delete file.records[dedupeKey];
    else file.records[dedupeKey] = { ...record, bots };
    return true;
  });
}

/** How one Bot's turn for an event ended, as the reply needs it. */
export type BotTriggerReplyTurn =
  | { readonly kind: 'wait' }
  | { readonly kind: 'none' }
  | { readonly kind: 'text'; readonly text: string };

export interface BotTriggerReplyDeps {
  /** The account this computer is signed in to now; null when none. */
  currentAccountId(): Promise<string | null>;
  /** One Bot's turn for one ledger entry. */
  turn(
    target: BotTriggerReplyTarget,
    recordAgeMs: number,
  ): Promise<BotTriggerReplyTurn>;
  /** A Bot's name and glyph now; null when it is gone. */
  bot(botId: string): Promise<ReplyBot | null>;
  /** The cloud call; a thrown error reads as `unreachable`. */
  post(
    dedupeKey: string,
    reply: BotTriggerReply,
  ): Promise<BotTriggerReplyOutcome>;
  now(): number;
}

/** A Bot as its answer names it. */
export interface ReplyBot {
  readonly name: string;
  readonly glyph: BotGlyph;
}

/**
 * What a reply sends: its text, the names of the Bots it answers for and,
 * for one Bot with an icon, that icon.
 */
export interface BotTriggerReply {
  readonly text: string;
  readonly botNames: readonly string[];
  readonly botIcon?: BotIconAvatar;
}

/**
 * An icon glyph as the comment's avatar: its name and theme colour, a custom
 * colour as the neutral one, so only shared pictures are asked for. Emoji,
 * images and the default mark have none.
 */
function botIconAvatar(glyph: BotGlyph): BotIconAvatar | undefined {
  if (glyph.kind !== 'icon') return undefined;
  const parsed = BotIconAvatarSchema.safeParse({
    name: glyph.name,
    color: glyph.color.kind === 'theme' ? glyph.color.key : 'neutral',
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * One answer is the text alone: the cloud credits the comment to its Bot.
 * Several are joined, one quoted section per Bot under its name. Within the
 * cap either way.
 */
export function botTriggerReply(
  answers: readonly (ReplyBot & { readonly text: string })[],
): BotTriggerReply {
  const botNames = answers.map(({ name }) => name);
  const [only] = answers;
  if (answers.length === 1 && only !== undefined) {
    const botIcon = botIconAvatar(only.glyph);
    return {
      text: withinCap(only.text.trim()),
      botNames,
      ...(botIcon === undefined ? {} : { botIcon }),
    };
  }
  const text = answers
    .map(
      ({ name, text: answer }) =>
        `**${name.replace(/[*_`[\]]/g, '')}** replied:\n\n${answer
          .trim()
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')}`,
    )
    .join('\n\n');
  return { text: withinCap(text), botNames };
}

function withinCap(text: string): string {
  return text.length <= BOT_TRIGGER_REPLY_TEXT_MAX
    ? text
    : `${text.slice(0, BOT_TRIGGER_REPLY_TEXT_MAX - 2)}\n…`;
}

const FINAL: ReadonlySet<BotTriggerReplyOutcome> = new Set([
  'posted',
  'not_found',
  'not_linked',
  'not_installed',
  'not_postable',
]);

/** One record's next step; the new record, or null to delete it. */
async function answerRecord(
  dedupeKey: string,
  record: ReplyRecord,
  deps: BotTriggerReplyDeps,
): Promise<ReplyRecord | null> {
  const now = deps.now();
  const age = now - Date.parse(record.createdAt);
  if (age > RECORD_KEEP_MS) return null;
  if (record.state === 'done') return record;
  if (
    record.nextAttemptAt !== undefined &&
    Date.parse(record.nextAttemptAt) > now
  )
    return record;
  const answers: (ReplyBot & { text: string })[] = [];
  for (const bot of record.bots) {
    const turn = await deps.turn(bot, age).catch((error: unknown) => {
      // A read that fails now (a chat changing under it, a transcript too
      // long to page) is read again by the next pass, until the day is up.
      logMainProcessWarn('Bot triggers: a reply turn read failed', error);
      return { kind: 'wait' } as const;
    });
    if (turn.kind === 'wait') {
      if (age < SETTLE_LIMIT_MS) return record;
      continue;
    }
    if (turn.kind === 'none') continue;
    const answering = await deps.bot(bot.botId);
    if (answering !== null) answers.push({ ...answering, text: turn.text });
  }
  if (answers.length === 0)
    return { ...record, state: 'done', outcome: 'nothing' };
  let outcome: BotTriggerReplyOutcome;
  try {
    outcome = await deps.post(dedupeKey, botTriggerReply(answers));
  } catch (error) {
    logMainProcessWarn('Bot triggers: a reply post failed', error);
    outcome = 'unreachable';
  }
  const attempts = record.attempts + 1;
  if (FINAL.has(outcome) || attempts > RETRY_DELAYS_MS.length)
    return { ...record, attempts, state: 'done', outcome };
  return {
    ...record,
    attempts,
    nextAttemptAt: new Date(
      now + (RETRY_DELAYS_MS[attempts - 1] ?? PASS_INTERVAL_MS),
    ).toISOString(),
    outcome,
  };
}

/**
 * One pass over the waiting records of the account signed in now. Records
 * of another account are left as they are. Returns whether any still wait.
 */
export async function runBotTriggerReplyPass(
  deps: BotTriggerReplyDeps,
): Promise<boolean> {
  const accountId = await deps.currentAccountId();
  const file = await withLock(readFileRecords);
  if (file === null) return false;
  const answered = new Map<string, ReplyRecord | null>();
  for (const [dedupeKey, record] of Object.entries(file.records)) {
    if (record.accountId !== accountId && record.state === 'waiting') {
      // Another account's: kept until it ages out.
      if (deps.now() - Date.parse(record.createdAt) > RECORD_KEEP_MS)
        answered.set(dedupeKey, null);
      continue;
    }
    try {
      const next = await answerRecord(dedupeKey, record, deps);
      if (next !== record) answered.set(dedupeKey, next);
    } catch (error) {
      // Left as it is for the next pass; the other records go on.
      logMainProcessWarn('Bot triggers: a reply record failed', error);
    }
  }
  let waiting = false;
  await update((current) => {
    for (const [dedupeKey, next] of answered) {
      const now = current.records[dedupeKey];
      const read = file.records[dedupeKey];
      if (now === undefined || read === undefined) continue;
      if (JSON.stringify(now.bots) === JSON.stringify(read.bots)) {
        if (next === null) delete current.records[dedupeKey];
        else current.records[dedupeKey] = next;
      } else if (next !== null && next.attempts > read.attempts) {
        // Bots noted or settled meanwhile: the post this pass made still
        // counts (the cloud keeps one comment per event); anything else is
        // worked out again by the next pass.
        current.records[dedupeKey] = { ...next, bots: now.bots };
      }
    }
    const records = Object.values(current.records);
    waiting = records.some((record) => record.state === 'waiting');
    // What a turn's end can post: this account's records not held back.
    const at = deps.now();
    mayWait = records.some(
      (record) =>
        record.state === 'waiting' &&
        record.accountId === accountId &&
        (record.nextAttemptAt === undefined ||
          Date.parse(record.nextAttemptAt) <= at),
    );
    return answered.size > 0;
  });
  return waiting;
}

/** The ledger and chat-state reads behind {@link BotTriggerReplyDeps.turn}. */
async function desktopTurn(
  target: BotTriggerReplyTarget,
  recordAgeMs: number,
): Promise<BotTriggerReplyTurn> {
  if (!isBotId(target.botId)) return { kind: 'none' };
  const botId: BotId = target.botId;
  const { readBotTriggerLedgerEntry } = await import('./bot-trigger-delivery');
  const entry = await readBotTriggerLedgerEntry(botId, target.ledgerKey);
  if (entry === 'unreadable') return { kind: 'wait' };
  if (entry === null)
    return recordAgeMs < NOT_STORED_GRACE_MS
      ? { kind: 'wait' }
      : { kind: 'none' };
  if (entry.state === 'pending') return { kind: 'wait' };
  if (entry.state === 'dropped' || entry.chatId === undefined)
    return { kind: 'none' };
  const userMessageId = `bot-trigger-${target.ledgerKey}`;
  const scope = {
    projectId: projectIdForBotId(botId),
    worktreeId: BOT_PRIMARY_SCOPE_ID,
  };
  const { getAdmittedChatStateService } =
    await import('../services/chat-state-service');
  // CAN-9909 Z-STRT: main cannot read a daemon-hosted chat's turn yet, so
  // the reply waits (until its settle limit) instead of being discarded.
  const chatState = getAdmittedChatStateService();
  if (!chatState) return { kind: 'wait' };
  const settled = await chatState.settledTurn({
    ...scope,
    chatId: entry.chatId,
    userMessageId,
  });
  if (settled.outcome === 'pending') return { kind: 'wait' };
  if (settled.outcome !== 'completed' || settled.abandoned)
    return { kind: 'none' };
  // The turn that carried this event's message on: the message's own turn,
  // or the turn that resumed it after an app restart interrupted it. Each
  // trigger event runs as its own turn (the chat queue never steers or
  // merges one, CAN-10217), so this answer is this event's alone.
  const endedId = settled.userMessageId ?? userMessageId;
  const { readTurnReplyInScope } =
    await import('../project-discovery/reads/turn-reply');
  const reply = await readTurnReplyInScope(
    {
      scope: {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: entry.chatId,
      },
    },
    endedId,
  );
  if (reply.kind === 'not_settled') return { kind: 'wait' };
  if (reply.kind === 'no_reply' || reply.reply.fullText.trim() === '')
    return { kind: 'none' };
  return { kind: 'text', text: reply.reply.fullText };
}

const DESKTOP_DEPS: BotTriggerReplyDeps = {
  currentAccountId: async () => {
    try {
      const { resolveCanopyCloudCredentialContext } =
        await import('../canopy-cloud/client');
      return (await resolveCanopyCloudCredentialContext()).account?.id ?? null;
    } catch (error) {
      logMainProcessWarn('Bot triggers: the cloud account read failed', error);
      return null;
    }
  },
  turn: desktopTurn,
  bot: async (botId) => {
    const { getBotRegistryStore } = await import('./store-runtime');
    const store = getBotRegistryStore();
    await store.loadForRead();
    const record = store
      .snapshot()
      .find((entry) => entry.botId === botId && entry.deletedAt === null);
    return record === undefined
      ? null
      : { name: record.name, glyph: record.glyph };
  },
  post: async (dedupeKey, { text, botNames, botIcon }) => {
    const { requestCanopyCloudJson } = await import('../canopy-cloud/client');
    const answer = await requestCanopyCloudJson<unknown>(
      BOT_TRIGGER_REPLY_PATH,
      {
        method: 'POST',
        body: JSON.stringify({
          schemaVersion: 1,
          dedupeKey,
          text,
          botNames,
          ...(botIcon === undefined ? {} : { botIcon }),
        }),
      },
    );
    const parsed = BotTriggerReplyResultSchema.safeParse(answer);
    return parsed.success ? parsed.data.outcome : 'unreachable';
  },
  now: () => Date.now(),
};

/** One delivered event and the Bots it addresses, for the inbox. */
export interface BotTriggerReplyEvent {
  readonly dedupeKey: string;
  readonly targets: readonly BotTriggerReplyTarget[];
}

/**
 * The inbox, before S2 stores the matches: records each event's Bots for
 * the account signed in now. A failure here never holds up delivery: the
 * event simply gets no reply.
 */
export async function noteBotTriggerReplies(
  events: readonly BotTriggerReplyEvent[],
  deps: Pick<BotTriggerReplyDeps, 'currentAccountId'> = DESKTOP_DEPS,
): Promise<void> {
  try {
    const accountId = await deps.currentAccountId();
    if (accountId === null) return;
    for (const event of events)
      await noteBotTriggerReplyTargets(
        accountId,
        event.dedupeKey,
        event.targets,
      );
  } catch (error) {
    logMainProcessWarn('Bot triggers: replies could not be noted', error);
  }
}

/** The inbox, after S2: each match's outcome; then a reply pass. */
export async function settleBotTriggerReplies(
  events: readonly {
    readonly dedupeKey: string;
    readonly results: Parameters<typeof settleBotTriggerReplyTargets>[1];
  }[],
): Promise<void> {
  try {
    for (const event of events)
      await settleBotTriggerReplyTargets(event.dedupeKey, event.results);
  } catch (error) {
    logMainProcessWarn('Bot triggers: replies could not be settled', error);
  }
  void scheduleBotTriggerReplies();
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;
/** Set once main stops the passes; a pass in flight sets no new timer. */
let stopped = false;

/**
 * Runs a pass now (after one already under way) and keeps one every minute
 * while any record waits. Nothing runs while Bot triggers is off.
 */
export function scheduleBotTriggerReplies(
  deps: BotTriggerReplyDeps = DESKTOP_DEPS,
): Promise<void> {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  const previous = running ?? Promise.resolve();
  const pass = previous.then(async () => {
    if (!isBotTriggersEnabled()) return;
    let waiting = false;
    try {
      waiting = await runBotTriggerReplyPass(deps);
    } catch (error) {
      logMainProcessWarn('Bot triggers: a reply pass failed', error);
      waiting = true;
    }
    if (waiting && timer === null && !stopped) {
      timer = setTimeout(() => {
        timer = null;
        void scheduleBotTriggerReplies(deps);
      }, PASS_INTERVAL_MS);
      timer.unref();
    }
  });
  running = pass;
  void pass.finally(() => {
    if (running === pass) running = null;
  });
  return pass;
}

/**
 * Main's start: one pass; the disposer stops the timer. With Bot triggers
 * off no pass runs, and records left waiting are taken up again by the next
 * delivery or the next start.
 */
export function startBotTriggerReplies(): () => void {
  stopped = false;
  void scheduleBotTriggerReplies();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}

/**
 * CAN-10410: a turn that ends in a custom Bot's chat runs a pass at once
 * (one at a time) and one more shortly after the last such end, while a
 * record may post, so an answer posts when its turn ends rather than at the
 * next minute's pass, which stays as the backstop. Installed beside the
 * chat state; returns its removal. Installing again replaces the wake.
 */
export function installBotTriggerReplyTurnWake(
  onTurnStateCommitted: (
    listener: (commit: ChatTurnStateCommit) => void,
  ) => () => void,
): () => void {
  turnWake?.();
  let queued = false;
  let soon: ReturnType<typeof setTimeout> | null = null;
  const orchestrator = projectIdForBotId(APP_ADVISOR_BOT_ID);
  const unsubscribe = onTurnStateCommitted((commit) => {
    const { projectId, worktreeId } = commit.scope;
    if (
      stopped ||
      !mayWait ||
      !isBotProjectId(projectId) ||
      projectId === orchestrator ||
      worktreeId !== BOT_PRIMARY_SCOPE_ID ||
      !chatTurnEnded(commit)
    )
      return;
    if (!queued) {
      queued = true;
      void scheduleBotTriggerReplies().finally(() => {
        queued = false;
      });
    }
    if (soon !== null) clearTimeout(soon);
    soon = setTimeout(() => {
      soon = null;
      if (!stopped && mayWait) void scheduleBotTriggerReplies();
    }, TURN_END_RETRY_MS);
    soon.unref();
  });
  const remove = (): void => {
    unsubscribe();
    if (soon !== null) clearTimeout(soon);
    soon = null;
    if (turnWake === remove) turnWake = null;
  };
  turnWake = remove;
  return remove;
}
