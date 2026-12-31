/**
 * CAN-10055: a workflow run a Bot or a Bot's routine started, paused only by
 * the app's clean quit, resumes once at the next launch. Built as its own
 * file, `out/main/bot-run-restart-resume.js` (electron.vite.config.ts), and
 * reached only through `bot-run-usage-resume.ts`, so it stays out of
 * main's bundle. Its imports are pure: main passes its data dir, atomic
 * write, lock read and Bot availability in (`RestartResumeIo`).
 *
 * The ledger (`bot-restart-resumes.json` in the data dir) holds the clean
 * quits' run checkpoint windows (`w`, R3) and the interruptions already
 * claimed (`k`, R6). Its writes run one at a time; an unreadable ledger is
 * never overwritten and resumes nothing. The CAN-9815 pass
 * (`bot-run-usage-resume.ts`) calls `claimRestartResume` for each paused run
 * and resumes the ids it returns through the existing resume service.
 *
 * CAN-10059: the same clean quit also records its interrupted Bot and
 * Orchestrator chats (`c`), each claimed once (`k`) by
 * `resumeRestartChats` before its one Continue.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  ExecutionState,
  JobResult,
} from '@canopy/execution-engine/types/pipeline';

type Provider = 'claude' | 'codex';

/**
 * `w`: clean-quit checkpoint windows `[from, to]`; `k`: claimed keys, each
 * with its window's `to`, so a key is dropped only with its window; `c`
 * (CAN-10059, absent in older files): a clean quit's interrupted Bot chats,
 * `[key, to, provider]`.
 */
export interface RestartResumeLedger {
  readonly w: readonly (readonly [number, number])[];
  readonly k: readonly (readonly [string, number])[];
  readonly c?: readonly (readonly [string, number, string])[];
}

/** A Bot or Orchestrator chat's turn a clean quit interrupted (CAN-10059). */
export interface RestartChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly provider: string;
  /** When the quit stopped it. */
  readonly detectedAt: number;
  readonly userMessageId: string;
}

/** What main passes in. */
export interface RestartResumeIo {
  readonly dataDir: string;
  readonly write: (path: string, text: string) => Promise<void>;
  readonly isClear: (provider: Provider) => boolean;
  /**
   * Whether the Bot that started the run is still available (R5): a Bot
   * chat's, or for a scheduled run its schedule's Bot now (R1). False when
   * the schedule is no Bot's routine.
   */
  readonly botAvailable: (state: ExecutionState) => Promise<boolean>;
}

const ledgerFile = (io: Pick<RestartResumeIo, 'dataDir'>): string =>
  join(io.dataDir, 'bot-restart-resumes.json');

function isLedger(value: unknown): value is RestartResumeLedger {
  if (typeof value !== 'object' || value === null) return false;
  const w: unknown = Reflect.get(value, 'w');
  const k: unknown = Reflect.get(value, 'k');
  const c: unknown = Reflect.get(value, 'c') ?? [];
  return (
    Array.isArray(w) &&
    Array.isArray(k) &&
    w.every(
      (window: unknown) =>
        Array.isArray(window) &&
        window.length === 2 &&
        window.every(Number.isFinite),
    ) &&
    k.every(
      (entry: unknown) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        Number.isFinite(entry[1]),
    ) &&
    Array.isArray(c) &&
    c.every(
      (entry: unknown) =>
        Array.isArray(entry) &&
        entry.length === 3 &&
        typeof entry[0] === 'string' &&
        Number.isFinite(entry[1]) &&
        typeof entry[2] === 'string',
    )
  );
}

/** C3: the chat's interruption key. */
const chatKey = (chat: RestartChat): string =>
  JSON.stringify([
    'chat',
    {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    },
    chat.detectedAt,
    chat.userMessageId,
  ]);

/** The chat a `c` entry records, or null when its key is not one. */
function restartChatOf(key: string, provider: string): RestartChat | null {
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 4 || value[0] !== 'chat')
    return null;
  const target: unknown = value[1];
  const detectedAt: unknown = value[2];
  const userMessageId: unknown = value[3];
  if (
    typeof target !== 'object' ||
    target === null ||
    typeof detectedAt !== 'number' ||
    typeof userMessageId !== 'string'
  )
    return null;
  const projectId: unknown = Reflect.get(target, 'projectId');
  const worktreeId: unknown = Reflect.get(target, 'worktreeId');
  const chatId: unknown = Reflect.get(target, 'chatId');
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string'
    ? { projectId, worktreeId, chatId, provider, detectedAt, userMessageId }
    : null;
}

/** The ledger; null when unreadable or malformed (then nothing resumes). */
export async function readRestartResumeLedger(
  io: Pick<RestartResumeIo, 'dataDir'>,
): Promise<RestartResumeLedger | null> {
  try {
    const value: unknown = JSON.parse(await readFile(ledgerFile(io), 'utf8'));
    return isLedger(value) ? value : null;
  } catch (error) {
    return typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ENOENT'
      ? { w: [], k: [] }
      : null;
  }
}

let writes: Promise<unknown> = Promise.resolve();

/**
 * Adds a window (with its quit's interrupted Bot chats) or a claimed key,
 * after any write in flight. Keeps the newest 20 windows and only the keys
 * and chats of a kept window: a key never goes while its window, and so its
 * pause, can still qualify.
 */
export function updateRestartResumeLedger(
  io: Pick<RestartResumeIo, 'dataDir' | 'write'>,
  add:
    | { window: [number, number]; chats?: readonly RestartChat[] }
    | { key: [string, number] },
): Promise<void> {
  const next = writes.then(async () => {
    const ledger = await readRestartResumeLedger(io);
    if (!ledger) throw new Error('Restart resume ledger unreadable');
    const w = ('window' in add ? [...ledger.w, add.window] : ledger.w).slice(
      -20,
    );
    const kept = ([, to]: readonly [string, number, ...unknown[]]): boolean =>
      w.some((window) => window[1] === to);
    const k = ('key' in add ? [...ledger.k, add.key] : ledger.k).filter(kept);
    const c = [
      ...(ledger.c ?? []),
      ...('window' in add
        ? (add.chats ?? []).map(
            (chat) => [chatKey(chat), add.window[1], chat.provider] as const,
          )
        : []),
    ].filter(kept);
    await io.write(ledgerFile(io), JSON.stringify({ w, k, c }));
  });
  writes = next.catch(() => undefined);
  return next;
}

/**
 * The ids to resume for a run a clean quit paused, or null.
 * - R1: a Bot chat started it (an agent or App Advisor initiator with a Bot
 *   chat), or it is a scheduled run (never Run now) whose schedule is a
 *   Bot's routine (`botAvailable` reads that). Never a rerun, or a run a
 *   person, hook, portal or webhook started: `agent_origin` and `project_id`
 *   are never enough, as a person's run of a Bot's workflow has them.
 * - R2: only `app_shutdown` reasons, none suppressed or nested, no other
 *   kind of pause, and no step an agent shutdown paused without saving a
 *   recovery (it had activity but no session id: its step keeps the
 *   `app_shutdown` pause reason and no `agent_recovery`).
 * - R3: every pause time inside one recorded clean-quit window, returned.
 * - R4: the `claude`/`codex` providers it names (both when it names none)
 *   read clear, and the trigger is one of them or `any`.
 */
export function botRunRestartResumeReasonIds(
  state: ExecutionState,
  trigger: Provider | 'any',
  isClear: (provider: Provider) => boolean,
  windows: RestartResumeLedger['w'],
): { ids: string[]; window: readonly [number, number] } | null {
  const initiator = state.initiator;
  const checkpoint = state.shutdown_checkpoint;
  if (
    state.rerun_source_id !== undefined ||
    !(initiator?.kind === 'automation'
      ? initiator.background
      : (initiator?.kind === 'agent' || initiator?.kind === 'app_advisor') &&
        initiator.chat &&
        isBotProjectId(initiator.chat.projectId)) ||
    state.authentication_pause ||
    state.pending_pauses.length > 0 ||
    (state.status_reasons.length === 0 && !checkpoint) ||
    Object.values(state.jobs).some((job: JobResult) =>
      Object.values(job.steps).some(
        (step) =>
          step.pause_reason?.kind === 'app_shutdown' && !step.agent_recovery,
      ),
    )
  )
    return null;
  const times = checkpoint ? [Date.parse(checkpoint.detected_at)] : [];
  const named = new Set<string>();
  for (const reason of state.status_reasons) {
    if (
      reason.kind !== 'app_shutdown' ||
      reason.auto_resume_suppressed ||
      reason.source.child_execution_id !== undefined
    )
      return null;
    times.push(Date.parse(reason.detected_at));
    if (reason.provider) named.add(reason.provider);
  }
  const providers = (['claude', 'codex'] as const).filter(
    (provider) => named.size === 0 || named.has(provider),
  );
  const window = windows.find(([from, to]) =>
    times.every((time) => time >= from && time <= to),
  );
  return window &&
    (trigger === 'any' || providers.includes(trigger)) &&
    providers.every(isClear)
    ? {
        ids: [
          ...state.status_reasons.map((reason) => reason.id),
          ...(checkpoint ? [checkpoint.id] : []),
        ],
        window,
      }
    : null;
}

/**
 * Claims a clean quit's pause of a Bot-started run (R6) and returns its ids,
 * or null. The lock is read again after the Bot read (validate at read
 * time), and the key (the run and its pause's ids, fresh per pause) is
 * written before the caller resumes: a lost reply or a crash after it never
 * resumes the same interruption twice. Throws when the ledger is unreadable
 * or the key could not be written; the caller then resumes nothing.
 */
export async function claimRestartResume(
  io: RestartResumeIo,
  state: ExecutionState,
  trigger: Provider | 'any',
  /** A quit in progress: then nothing is claimed (its resume would fail). */
  isStopped: () => boolean,
): Promise<string[] | null> {
  const ledger = await readRestartResumeLedger(io);
  if (!ledger) throw new Error('Restart resume ledger unreadable');
  const decide = (): ReturnType<typeof botRunRestartResumeReasonIds> =>
    botRunRestartResumeReasonIds(state, trigger, io.isClear, ledger.w);
  if (!decide() || !(await io.botAvailable(state))) return null;
  const claim = decide();
  if (!claim || isStopped()) return null;
  const key = JSON.stringify(['run', state.id, ...[...claim.ids].sort()]);
  if (ledger.k.some(([claimed]) => claimed === key)) return null;
  await updateRestartResumeLedger(io, { key: [key, claim.window[1]] });
  return claim.ids;
}

/** A record older than a week (the usage resume's expiry) is never claimed. */
const RESTART_CHAT_EXPIRY_MS = 7 * 24 * 60 * 60_000;

/** A recorded chat no pass has claimed yet, under a week old. */
interface UnclaimedRestartChat {
  readonly chat: RestartChat;
  readonly key: string;
  /** Its window's `to`, kept with its claim key. */
  readonly to: number;
}

function unclaimedOf(ledger: RestartResumeLedger): UnclaimedRestartChat[] {
  const claimed = new Set(ledger.k.map(([key]) => key));
  return (ledger.c ?? []).flatMap(([key, to, provider]) => {
    const chat = restartChatOf(key, provider);
    if (
      !chat ||
      claimed.has(key) ||
      Date.now() - chat.detectedAt >= RESTART_CHAT_EXPIRY_MS
    )
      return [];
    claimed.add(key);
    return [{ chat, key, to }];
  });
}

/**
 * CAN-10390 R6: the recorded chats no pass has claimed yet, under a week old.
 * Throws when the ledger is unreadable.
 */
export async function unclaimedRestartChats(
  io: Pick<RestartResumeIo, 'dataDir'>,
): Promise<RestartChat[]> {
  const ledger = await readRestartResumeLedger(io);
  if (!ledger) throw new Error('Restart resume ledger unreadable');
  return unclaimedOf(ledger).map(({ chat }) => chat);
}

/**
 * CAN-10059: claims each recorded chat a clean quit interrupted that is a
 * Bot's (C2-C5) and hands it to `resume` for its one Continue.
 * - C2 (CAN-10390 R1): `botOf` names the chat's Bot project: a Bot project's
 *   own chat, or a chat in a task a Bot created. Null (a person's chat, or a
 *   task that is gone) is decided: its key is written and nothing resumes. A
 *   throw (unreadable) skips it, unclaimed.
 * - C3: its key is written to `k` before `resume`; a claimed key is never
 *   claimed again, so a lost reply or crash never gives a second Continue.
 * - C4: a `claude`/`codex` chat needs its provider clear, read again after
 *   the Bot read, and only the startup pass (`any`) or that provider's clear
 *   claims it; any other provider has no lock and only the startup pass.
 * - C5: its Bot still available; otherwise skipped, unclaimed.
 * - A record older than a week is never claimed.
 * Throws when the ledger is unreadable (nothing is claimed) or a claim could
 * not be written (that chat is not resumed). `resume` must not throw.
 */
export async function resumeRestartChats(
  io: Omit<RestartResumeIo, 'botAvailable'> & {
    readonly botAvailable: (projectId: string) => Promise<boolean>;
    readonly botOf: (chat: RestartChat) => Promise<string | null>;
  },
  trigger: Provider | 'any',
  isStopped: () => boolean,
  resume: (chat: RestartChat) => Promise<void>,
): Promise<void> {
  const ledger = await readRestartResumeLedger(io);
  if (!ledger) throw new Error('Restart resume ledger unreadable');
  for (const { chat, key, to } of unclaimedOf(ledger)) {
    const { provider } = chat;
    const waits = (): boolean =>
      provider === 'claude' || provider === 'codex'
        ? !io.isClear(provider) || (trigger !== 'any' && trigger !== provider)
        : trigger !== 'any';
    if (waits()) continue;
    const bot = await io.botOf(chat).catch(() => undefined);
    if (
      bot === undefined ||
      (bot !== null && (!(await io.botAvailable(bot)) || waits()))
    )
      continue;
    if (isStopped()) return;
    await updateRestartResumeLedger(io, { key: [key, to] });
    if (bot !== null) await resume(chat);
  }
}
