/**
 * CAN-9553, CAN-9618 and CAN-9556 (CAN-9530 slices 1a, 1b and 4b-1): moves a
 * legacy Orchestrator task into a new Bot in main, the process that owns
 * every effect: admit the task, create the Bot as the person, make sure its
 * Primary exists, then archive the task. Nothing is sent: `done` names the
 * Bot and its Primary chat, where the dialog leaves the handoff as a draft
 * for the person to send (CAN-9556 decision 1).
 *
 * - Rule 1 (CAN-9556): main decides at the effect. Any decision that depends
 *   on the task, the journal or the Bot is made inside the task's queue, and
 *   the archive's last check runs inside its own write fence: both of the
 *   archive's `admit` calls apply the normal Archive's own busy check
 *   (`assertTaskRemovable`, `task_busy`), the Labs gate and the Bot read. No
 *   other liveness or source read is made (scope cut, below).
 * - Rule 2 (CAN-9556): one destination per task. The journal is the task's
 *   durable destination record, written before `createBot`. It is removed
 *   only on proof that there is no Bot (a definite create refusal), that the
 *   person retired it (`bot_inactive` with the Bot `retired`), that the
 *   task is gone (`source_removed`), or that the handoff was delivered
 *   (`delivered`). Every other exit keeps it, a `start` over it answers
 *   `journal_exists`, and a `resume` goes on into the same Bot.
 * - Rule A (CAN-9556 custody): the handoff always has a durable holder that
 *   can still deliver it. `done` keeps the journal, at `archiving` with the
 *   task's row gone, so a lost `done` reply or a draft the renderer could
 *   not store resumes into another `done` carrying the same text. Only the
 *   renderer's `delivered`, sent once the Bot renderer's inbox holds the
 *   handoff, removes it.
 * - Rule A: a step advances only on main's record of that exact operation
 *   (the journaled create key's receipt, the registry's Primary, the
 *   archive's own result). An unknown outcome answers `pending`, and the
 *   next call resumes from the journal: one file per task, written
 *   atomically before each effect.
 * - Rule W: one effect per journaled step. Create makes only the Bot; its id
 *   is journaled before the instruction save, a step of its own on every
 *   path.
 * - Rule V: nothing reaches disk that the journal's reader would refuse; a
 *   request it cannot hold is `failed('admission', 'invalid_request')`.
 * - Rule G: a journaled Bot is never created again; its instructions are
 *   re-saved.
 * - Rule D: only a strict registry read of `absent` means the task is gone.
 *   An unreadable registry answers `pending` and keeps the journal.
 * - Rule U: a task gone while archiving is `done` only with this archive's
 *   locked container; otherwise it is `source_removed`.
 * - Rule J: every exit keeps the journal resumable (an unknown outcome or a
 *   refusal that can clear) or deletes it with a named reason under Rule 2.
 *   The PR's exit table lists each.
 *   A registry read that does not find the migrated Bot's record is
 *   unknown, never retired: it answers `pending` with the journal kept
 *   (`readMigratedBot`).
 * - Rule M (CAN-9556): a call names what its caller saw. `start` asserts
 *   there is no journal and carries the fields; `resume` names the journal
 *   by its `create.idempotencyKey` and carries nothing else.
 * - Rule A (CAN-9556): admission reads never write. Every check before the
 *   archive commits (Labs gate, row state, `assertTaskRemovable`, the Bot
 *   read) is a pure read, so a refused admission leaves the data dir as it
 *   was.
 * - Rule B (CAN-9556): `done` carries the journal's `handoffText`, which the
 *   caller drafts as is.
 * - Scope cut (CAN-9556 round 4): main does not prove that the handoff saw
 *   every turn. A turn that commits between the summary and the archive is
 *   archived with the task, which can be restored, and the handoff is a
 *   draft the person reads before sending. A follow-up ticket owns it.
 * - Rule B′/H: the archive is admitted and bound at its commit point, inside
 *   `archiveWorkEntry`'s drains and lock, before its teardown and again just
 *   before its capture: Bots on, task removable, Bot active. A refusal is a
 *   retryable `failed('commit', …)`, except a retired Bot (Rule J). An
 *   archive throw with the row still listed is classified by this admission
 *   first, whichever guard threw, so a typed refusal wins over
 *   `archive_failed`. A retry after `archive_failed` runs the archive again
 *   through its own capture path, as a normal Archive retry does.
 * - Rule X (CAN-9618): until the task's row is removed, an archive failure
 *   leaves the task as it was: the task row, its chats and the archive. The
 *   archive itself starts no telemetry flush or drain before a successful
 *   capture, so `archive_failed` keeps its pending uploads and sync-map
 *   slot. Best-effort telemetry upload is outside this invariant: the
 *   session teardown's flush is window 10. A capture published before a
 *   stop is never reset (window 9).
 * - Rule K: admission applies Bot task discovery's own predicate
 *   (`isBotTaskId`) before any journal read or write or Bot create; a
 *   reserved non-task slot, such as the Orchestrator's global slot, answers
 *   `failed('admission', 'not_a_task')` with nothing written.
 *
 * Guarantee boundary (Rule B). These windows are accepted, not narrowed
 * (windows 3, 4, 6 and 7 went with the send step in CAN-9556):
 * 1. Between the archive's second `admit` (after its session teardown,
 *    before its capture) and its manifest publication, the person can
 *    archive the Bot (no archive lock). The task is archived restorably.
 *    Closing it needs a lock shared by the Bot registry and the archive.
 * 2. A crash after core commits the Bot but before its id is journaled, or a
 *    lost create reply, replays the key; past the receipt's life (7 days or
 *    256 newer receipts) that answers `failed('create', 'name_conflict')`:
 *    the first Bot stays listed and the task is untouched.
 * 5. A task gone while archiving whose locked container came from another
 *    caller's archive reads as this one's `done`; the end state is the same.
 * 8. Under window 2, the person archives the new Bot before the retry: the
 *    replay restores it from the receipt, provisioning refuses an archived
 *    Bot, and create answers `pending('create')` while the receipt lives. No
 *    second Bot is made and the key is kept; unarchiving the Bot lets the
 *    replay finish the migration.
 * 9. A run that published its capture but did not remove the row, followed
 *    by a new chat or a transcript edit in the still-listed task: the retry
 *    appends to the committed capture (CAN-9637,
 *    `ChatStateV2Repository.captureScope`). The archive keeps the original
 *    chats, adds new ones, keeps a changed chat beside its captured version,
 *    and the migration ends done with its one Bot (Rule X). A live chat with
 *    child streams appended into a format 2 capture still answers
 *    `failed('archive', 'archive_failed')`, keeps everything and stays
 *    resumable.
 * 10. The archive's session teardown (`destroyWorktreeSessions`) runs before
 *    its second `admit` and its capture, as on develop for every Work Entry
 *    archive (lines below are develop `87bf62a9ea1`'s:
 *    `work-entry-archive.ts:205`, before the capture at `:212`). Each removed
 *    session starts the same fire-and-forget telemetry flush as an ordinary
 *    session end (`session-manager.ts:963-970`), whose
 *    normal retry policy abandons a batch after
 *    `MAX_TELEMETRY_CONSECUTIVE_SERVER_REJECTIONS` 5xx replies
 *    (`telemetry-sync-service.ts:278`, `:3630`). So a batch can be dropped
 *    even when `admit` then refuses or the capture fails. Rule X covers the
 *    task row, its chats and the archive, not best-effort telemetry upload.
 *    CAN-9653 owns a flush-suppression switch in session teardown.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  BotCreateFailureReason,
  BotCreateResponse,
  LegacyTaskMigrationListing,
} from '@canopy/desktop-shared/lib/bot-proposals';
import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { writeFileAtomically } from '../lib/atomic-file';
import { getLegacyTaskMigrationsDir } from '../lib/paths';
import { isBotTaskId } from './bot-task-eligibility';
import { isErrnoException } from '../lib/type-guards';
import type * as BotRegistryModule from './registry-store';
import {
  BotCreateRequestSchema,
  createBotAsPerson,
  saveBotInstructionsAsPerson,
  type BotCreateDependencies,
  type BotCreateFields,
} from '../ipc/bot-create';

/** What Rule J's registry read knows about the migrated Bot. */
export type MigratedBotState = 'active' | 'archiving' | 'retired' | 'unknown';

/**
 * `done`'s one registry read: the migrated Bot's lifecycle and its Primary
 * chat from the same record, so the gate and the draft it names cannot see
 * two different registry states.
 */
export interface MigratedBotRead {
  state: MigratedBotState;
  /** Null when that record names no Primary, or there is no record. */
  primaryChatId: string | null;
}

export type LegacyTaskMigrationStep =
  | 'admission'
  | 'create'
  | 'primary'
  | 'commit'
  | 'archive';

export type LegacyTaskMigrationResult =
  /**
   * `chatId` is the Bot's Primary chat, where the handoff draft goes, and
   * `handoffText` is the journal's summary (Rule B): the caller drafts
   * exactly this text.
   */
  | { status: 'done'; botId: BotId; chatId: string; handoffText: string }
  /** Rule A: main no longer holds the journal; nothing is left to deliver. */
  | { status: 'delivered' }
  | { status: 'failed'; step: LegacyTaskMigrationStep; reason: string }
  | { status: 'pending'; step: LegacyTaskMigrationStep };

/**
 * Rule M: `start` with the fields, or `resume` by the journal's key. Rule A:
 * `delivered` names the Bot whose `done` handoff the inbox now holds.
 */
export type LegacyTaskMigrationRequest =
  | {
      taskId: string;
      mode: 'start';
      handoffText: string;
      bot: Omit<BotCreateFields, 'idempotencyKey'>;
    }
  | { taskId: string; mode: 'resume'; key: string }
  | { taskId: string; mode: 'delivered'; botId: BotId };

/** A task's journal as a caller sees it; `key` is what `resume` names. */
export type LegacyTaskMigrationJournalState =
  | { state: 'none' }
  | { state: 'unreadable' }
  | {
      state: 'journal';
      key: string;
      handoffText: string;
      bot: Omit<BotCreateFields, 'idempotencyKey'>;
      /** Rule 2: the Bot this task migrates into, once created. */
      botId?: BotId;
    };

/** Main's records and effects, injected so the rules are tested as they run. */
export interface LegacyTaskMigrationDependencies {
  journalDir: () => string;
  isBotsEnabled: () => boolean;
  /** Strict: rejects when the Orchestrator's registry cannot be read. */
  readTaskRowState: (
    taskId: string,
  ) => Promise<'present' | 'absent' | 'missing-registry'>;
  /** Throws while close-blocking work is live in the task. */
  assertTaskRemovable: (taskId: string) => void;
  /** Rule W: creates the Bot only; its instructions are a step of their own. */
  createBot: (
    request: Omit<BotCreateFields, 'instructions'>,
  ) => Promise<BotCreateResponse>;
  /**
   * The task's archived container (`lockedAt` set by `lockAfterArchive`);
   * null when there is none, rejects when unreadable.
   */
  readArchivedTask: (
    taskId: string,
  ) => Promise<Pick<
    ArchivedContainerManifest,
    'archivedAt' | 'lockedAt'
  > | null>;
  /** Saves a created Bot's instructions as the person; false on failure. */
  saveInstructions: (
    botId: BotId,
    instructions: string | undefined,
  ) => Promise<boolean>;
  ensurePrimary: (botId: BotId) => Promise<void>;
  /** Loads the Bot registry for the synchronous reads below. */
  loadRegistry: () => Promise<void>;
  readPrimaryChatId: (botId: BotId) => string | null;
  /**
   * `done`'s one read: Rule J's lifecycle (as `readBotState`) and the Primary
   * chat, both from one record of one strict registry read. `done` decides
   * and names its draft from it without another registry read.
   */
  readBot: (botId: BotId) => Promise<MigratedBotRead>;
  /** Known, not deleted, not archiving or archived. */
  isBotActive: (botId: BotId) => boolean;
  /**
   * Rule J's strict read, made before each step that provisions or archives
   * for the Bot (only `active` lets it run; `done` reads `readBot`) and when
   * `isBotActive` is false: `retired` only when a read that saw the Bot has it deleted or
   * archived; `archiving` while its archive can still revert; `unknown` when
   * the read did not find its record (see `readMigratedBot`).
   */
  readBotState: (botId: BotId) => Promise<MigratedBotState>;
  archiveWorkEntry: (options: {
    workspaceId: string;
    entryId: string;
    lockAfterArchive: boolean;
    /**
     * Runs under the archive's drains and lock, before its teardown and again
     * inside its write fence just before its capture; a throw aborts it with
     * the task kept.
     */
    admit: () => void | Promise<void>;
  }) => Promise<unknown>;
}

/**
 * Rule U/J: a create refusal proves no Bot exists under the key only when the
 * registry decides it after the receipt lookup (`registry-store.ts:1071-1086`
 * replays a receipted key), or when no attempt under the key could pass it:
 * - `invalid_input`: the receipt's format check (`:1070`, `:928-935`) hashes
 *   the fixed key and request, or `parseCreateInput` (`:1113`) after the lookup.
 * - `unknown_project`: `requirePinsExist` (`:1115`, `:955-967`) after it.
 * - `name_conflict`: `assertNameAvailable` (`:1114`, `:655`) after it.
 * Not definite, so the journal and key are kept: `experiment_off`
 * (`requireExperimentEnabled`, `:1065` and `:1067`, before the lookup),
 * `offline` (unknown outcome) and `storage_failed` (any other core error,
 * which may follow the commit).
 */
function isDefiniteCreateRefusal(reason: BotCreateFailureReason): boolean {
  return (
    reason === 'invalid_input' ||
    reason === 'unknown_project' ||
    reason === 'name_conflict'
  );
}

const JournalSchema = z
  .strictObject({
    version: z.literal(1),
    taskId: z.string().min(1).max(256),
    phase: z.enum(['creating', 'created', 'ready', 'archiving']),
    handoffText: z.string().min(1).max(200_000),
    /** The create request exactly as first sent, with its key. */
    create: BotCreateRequestSchema,
    botId: z.string().refine(isBotId).optional(),
    /** The Bot's Primary chat, from `ready` on. */
    chatId: z.string().min(1).max(256).optional(),
    updatedAt: z.iso.datetime(),
  })
  // Past create it names its Bot, and from `ready` on its Primary.
  .refine(
    (journal) =>
      (journal.phase === 'creating' || journal.botId !== undefined) &&
      (journal.phase === 'creating' ||
        journal.phase === 'created' ||
        journal.chatId !== undefined),
  );
type Journal = z.output<typeof JournalSchema>;

const journalPath = (dir: string, taskId: string): string =>
  join(dir, `${encodeURIComponent(taskId)}.json`);

/** Null when absent; 'unreadable' authorizes nothing and is kept. */
async function readJournalAt(
  dir: string,
  taskId: string,
): Promise<Journal | null | 'unreadable'> {
  try {
    const parsed = JournalSchema.safeParse(
      JSON.parse(await readFile(journalPath(dir, taskId), 'utf8')),
    );
    return parsed.success && parsed.data.taskId === taskId
      ? parsed.data
      : 'unreadable';
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? null
      : 'unreadable';
  }
}

/**
 * A task's migration journal as main reads it (CAN-9556), so the dialog
 * resumes it by key, into its Bot, instead of its own checks and a new Bot.
 * Reads only. `unreadable` is reported as such: the next call refuses it
 * (`journal_unreadable`), so the dialog writes no summary for it.
 */
export async function readLegacyTaskMigrationJournal(
  taskId: string,
  dir = getLegacyTaskMigrationsDir(),
): Promise<LegacyTaskMigrationJournalState> {
  // Rule K: before any journal read.
  if (!isBotTaskId(taskId)) return { state: 'none' };
  const journal = await readJournalAt(dir, taskId);
  if (journal === null) return { state: 'none' };
  if (journal === 'unreadable') return { state: 'unreadable' };
  const { name, description, glyph, pins, instructions, idempotencyKey } =
    journal.create;
  const { botId } = journal;
  return {
    state: 'journal',
    key: idempotencyKey,
    handoffText: journal.handoffText,
    bot: {
      name,
      description,
      pins,
      ...(glyph === undefined ? {} : { glyph }),
      ...(instructions === undefined ? {} : { instructions }),
    },
    ...(botId !== undefined && isBotId(botId) ? { botId } : {}),
  };
}

/**
 * Every task main holds a readable migration journal for (CAN-9556 Rule P),
 * so a window can offer to finish one after its task row is gone, for
 * example archived before the last read. Reads only, through the same
 * per-task read the dialog makes, and takes no lock. A file whose name is
 * not a task's journal, or an unreadable journal, is left out: main refuses
 * every call on an unreadable one, so nothing could finish it.
 */
export async function listLegacyTaskMigrationJournals(
  dir = getLegacyTaskMigrationsDir(),
): Promise<LegacyTaskMigrationListing[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  const listed: LegacyTaskMigrationListing[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    let taskId: string;
    try {
      taskId = decodeURIComponent(name.slice(0, -'.json'.length));
    } catch {
      continue;
    }
    if (journalPath(dir, taskId) !== join(dir, name)) continue;
    const read = await readLegacyTaskMigrationJournal(taskId, dir);
    if (read.state === 'journal')
      listed.push({
        taskId,
        botName: read.bot.name,
        ...(read.botId === undefined ? {} : { botId: read.botId }),
      });
  }
  return listed;
}

export function createLegacyTaskMigration(
  deps: LegacyTaskMigrationDependencies,
): (request: LegacyTaskMigrationRequest) => Promise<LegacyTaskMigrationResult> {
  const queues = new Map<string, Promise<unknown>>();
  const path = (taskId: string): string =>
    journalPath(deps.journalDir(), taskId);
  /** Rule D: an unreadable registry is never an absence. */
  const taskRow = async (
    taskId: string,
  ): Promise<'present' | 'absent' | 'missing-registry' | 'unreadable'> => {
    try {
      return await deps.readTaskRowState(taskId);
    } catch {
      return 'unreadable';
    }
  };

  /** Calls for one task run one at a time. */
  function serialize<T>(taskId: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(taskId) ?? Promise.resolve()).then(task, task);
    queues.set(taskId, next);
    const drop = (): void => {
      if (queues.get(taskId) === next) queues.delete(taskId);
    };
    void next.then(drop, drop);
    return next;
  }

  const readJournal = (
    taskId: string,
  ): Promise<Journal | null | 'unreadable'> =>
    readJournalAt(deps.journalDir(), taskId);

  /** Rule V: refuses, before any write, what `readJournal` would refuse. */
  async function write(journal: Journal): Promise<Journal> {
    const next = JournalSchema.parse({
      ...journal,
      updatedAt: new Date().toISOString(),
    });
    await mkdir(deps.journalDir(), { recursive: true, mode: 0o700 });
    await writeFileAtomically(path(next.taskId), JSON.stringify(next), {
      mode: 0o600,
      durable: true,
    });
    return next;
  }

  /** Synchronous admission, run immediately before an effect. */
  function admit(taskId: string): string | null {
    if (!deps.isBotsEnabled()) return 'experiment_off';
    try {
      deps.assertTaskRemovable(taskId);
      return null;
    } catch {
      return 'task_busy';
    }
  }

  /**
   * Rule J's allow-list: a step that provisions or archives for the migrated
   * Bot runs only after this call's strict read (`readBotState`) found it
   * `active`, and then this returns null (`done` applies the same answers to
   * its own one read, `readBot`). Otherwise it returns the
   * step's answer: `retired` ends the migration (`bot_inactive`, journal
   * removed), `archiving` fails as `bot_inactive` with the journal kept, and
   * `unknown`, a read that did not find the Bot, is `pending` with the
   * journal kept.
   */
  async function requireActive(
    taskId: string,
    botId: BotId,
    step: LegacyTaskMigrationStep,
  ): Promise<LegacyTaskMigrationResult | null> {
    return await answerFor(taskId, await deps.readBotState(botId), step);
  }

  /** `requireActive`'s answer for a state the caller already read. */
  async function answerFor(
    taskId: string,
    state: MigratedBotState,
    step: LegacyTaskMigrationStep,
  ): Promise<LegacyTaskMigrationResult | null> {
    if (state === 'active') return null;
    if (state === 'unknown') return { status: 'pending', step };
    if (state === 'retired') await rm(path(taskId), { force: true });
    return { status: 'failed', step, reason: 'bot_inactive' };
  }

  /**
   * The one `done` exit. One strict registry read (`readBot`) gives both the
   * gate's state and the draft's chat, so an archive that lands between two
   * reads cannot pass the gate and then name an `archiving` Bot: `active`
   * finishes with that record's Primary (the journaled chat when it names
   * none), and any other state gets `requireActive`'s answer from the same
   * record. The journal stays (Rule A): only `delivered` removes it.
   */
  async function done(
    journal: Journal,
    botId: BotId,
    chatId: string,
    step: LegacyTaskMigrationStep,
  ): Promise<LegacyTaskMigrationResult> {
    const read = await deps.readBot(botId);
    const blocked = await answerFor(journal.taskId, read.state, step);
    if (blocked !== null) return blocked;
    const draft = read.primaryChatId ?? chatId;
    return {
      status: 'done',
      botId,
      chatId: draft,
      handoffText: journal.handoffText,
    };
  }

  /**
   * Rule U: a task gone while `archiving` is done only if this migration's
   * archive committed its locked container, stamped after the `archiving`
   * write. Unreadable answers `pending`. No such container: something else
   * removed the task, so `failed('commit', 'source_removed')` clears the
   * journal, as no step can resume and the Bot exists. A wall clock stepped
   * back past the `archiving` write also reads as `source_removed`; the task
   * is then still archived and restorable.
   */
  async function archived(
    journal: Journal,
    botId: BotId,
    chatId: string,
    step: LegacyTaskMigrationStep,
  ): Promise<LegacyTaskMigrationResult> {
    let container;
    try {
      container = await deps.readArchivedTask(journal.taskId);
    } catch {
      return { status: 'pending', step: 'commit' };
    }
    if (
      container?.lockedAt !== undefined &&
      container.archivedAt >= journal.updatedAt
    )
      return await done(journal, botId, chatId, step);
    await rm(path(journal.taskId), { force: true });
    return { status: 'failed', step: 'commit', reason: 'source_removed' };
  }

  async function run(
    request: LegacyTaskMigrationRequest,
  ): Promise<LegacyTaskMigrationResult> {
    const { taskId } = request;
    let step: LegacyTaskMigrationStep = 'admission';
    const fail = (reason: string): LegacyTaskMigrationResult => ({
      status: 'failed',
      step,
      reason,
    });
    /** Rule 2: only on proof of no Bot, a retired Bot or a task gone. */
    const terminal = async (
      reason: string,
    ): Promise<LegacyTaskMigrationResult> => {
      await rm(path(taskId), { force: true });
      return fail(reason);
    };
    /**
     * Rule J, once a step found the Bot inactive: a Bot the person retired
     * ends it; a later fresh one may follow. A read that did not find the
     * Bot is unknown, never retired: `pending`, with the journal kept.
     */
    const inactive = async (botId: BotId): Promise<LegacyTaskMigrationResult> =>
      (await requireActive(taskId, botId, step)) ?? fail('bot_inactive');
    try {
      // Rule K: before anything is read or written.
      if (!isBotTaskId(taskId)) return fail('not_a_task');
      let journal = await readJournal(taskId);
      if (journal === 'unreadable') return fail('journal_unreadable');
      if (request.mode === 'delivered') {
        // Rule A: a journal already gone was delivered before (a lost ack).
        // Only the finished migration into this Bot, its row gone, clears.
        if (journal === null) return { status: 'delivered' };
        if (journal.botId !== request.botId || journal.phase !== 'archiving')
          return fail('journal_changed');
        const row = await taskRow(taskId);
        if (row === 'unreadable') return { status: 'pending', step };
        if (row !== 'absent') return fail('journal_changed');
        await rm(path(taskId), { force: true });
        return { status: 'delivered' };
      }
      // Rule M: the caller's view must still be main's, checked under this
      // task's queue, so a read made outside it never starts or resumes the
      // wrong migration. A mismatch has no effect.
      const unwritten = journal === null;
      if (journal === null) {
        if (request.mode === 'resume') return fail('journal_changed');
        // Rule V: a first request the journal could not reload writes nothing.
        const first = JournalSchema.safeParse({
          version: 1,
          taskId,
          phase: 'creating',
          handoffText: request.handoffText,
          create: {
            ...request.bot,
            idempotencyKey: `legacy-task-${randomUUID()}`,
          },
          updatedAt: new Date().toISOString(),
        });
        if (!first.success) return fail('invalid_request');
        journal = first.data;
      } else if (request.mode === 'start') return fail('journal_exists');
      else if (journal.create.idempotencyKey !== request.key)
        return fail('journal_changed');
      if (journal.phase === 'creating') {
        const row = await taskRow(taskId);
        if (row === 'unreadable') return { status: 'pending', step };
        if (row !== 'present') return fail('task_not_listed');
        const refusal = admit(taskId);
        if (refusal !== null) return fail(refusal);
        if (unwritten) journal = await write(journal);
        step = 'create';
        const { instructions, ...fields } = journal.create;
        let made = journal.botId;
        if (made === undefined) {
          // Rule W: create makes only the Bot, journaled before the next effect.
          const created = await deps.createBot(fields);
          if (!created.ok) {
            if (!isDefiniteCreateRefusal(created.reason))
              return { status: 'pending', step };
            return await terminal(created.reason);
          }
          made = created.bot.botId;
          journal = await write({ ...journal, botId: made });
        }
        // Rule W/G: the instruction save is its own step on every path; a
        // journaled Bot is never created again.
        if (!(await deps.saveInstructions(made, instructions))) {
          await deps.loadRegistry();
          return deps.isBotActive(made)
            ? fail('instructions_not_saved')
            : await inactive(made);
        }
        journal = await write({ ...journal, phase: 'created' });
      }
      const { botId } = journal;
      if (botId === undefined) return fail('journal_unreadable');
      if (!deps.isBotsEnabled()) return fail('experiment_off');

      if (journal.phase === 'created') {
        step = 'primary';
        // Rule J: provisioning loads the registry as a writer, which can
        // quarantine a malformed file, and refuses an archived Bot, so it
        // runs only after a strict read found the Bot active. A refusal reads
        // again (an archive racing it).
        const before = await requireActive(taskId, botId, step);
        if (before !== null) return before;
        try {
          await deps.ensurePrimary(botId);
        } catch (error) {
          const after = await requireActive(taskId, botId, step);
          if (after !== null) return after;
          throw error;
        }
        await deps.loadRegistry();
        if (!deps.isBotActive(botId)) return await inactive(botId);
        const primary = deps.readPrimaryChatId(botId);
        if (primary === null) return { status: 'pending', step };
        journal = await write({ ...journal, phase: 'ready', chatId: primary });
      }
      const { chatId } = journal;
      if (chatId === undefined) return fail('journal_unreadable');

      step = 'commit';
      const row = await taskRow(taskId);
      if (row === 'absent' && journal.phase === 'archiving')
        return await archived(journal, botId, chatId, step);
      if (row === 'unreadable') return { status: 'pending', step };
      // The archive never removes the registry file, so a missing one is not
      // "archived": like an absent row, it fails with the journal kept.
      if (row !== 'present') return fail('task_not_listed');
      // Rule J's allow-list at the archive: the strict read must find the Bot
      // active, with the synchronous admission right before the effect.
      const bound = async (): Promise<string | null> => {
        const active = (await deps.readBotState(botId)) === 'active';
        return admit(taskId) ?? (active ? null : 'bot_inactive');
      };
      const early = await bound();
      if (early === 'bot_inactive') return await inactive(botId);
      if (early !== null) return fail(early);
      journal = await write({ ...journal, phase: 'archiving' });
      step = 'archive';
      const lock: { refusal: string | null } = { refusal: null };
      try {
        await deps.archiveWorkEntry({
          workspaceId: APP_ADVISOR_PROJECT_ID,
          entryId: taskId,
          lockAfterArchive: true,
          // Rule 1: the normal Archive's busy check, the Labs gate and the
          // Bot read, before the teardown and again inside the write fence.
          admit: async () => {
            lock.refusal = await bound();
            if (lock.refusal !== null) throw new Error(lock.refusal);
          },
        });
      } catch {
        const after = await taskRow(taskId);
        // Rule B′/H (CAN-9618): with the row still listed, this admission
        // classifies the throw, whichever archive guard raised it (its busy
        // guard runs before `admit`), so a typed refusal wins.
        const refusal =
          after === 'present' ? (lock.refusal ?? (await bound())) : null;
        if (refusal !== null) {
          // Rule 2: the task is still listed and the Bot exists, so the
          // journal stays, back at `ready`, for a resume into the same Bot.
          await write({ ...journal, phase: 'ready' });
          step = 'commit';
          return refusal === 'bot_inactive'
            ? await inactive(botId)
            : fail(refusal);
        }
        if (after === 'present') return fail('archive_failed');
        if (after !== 'absent') return { status: 'pending', step };
        return await archived(journal, botId, chatId, step);
      }
      return await done(journal, botId, chatId, step);
    } catch {
      // Unknown outcome: the journal holds what is known; call again.
      return { status: 'pending', step };
    }
  }

  return (request) => serialize(request.taskId, () => run(request));
}

async function loadProductionDependencies(): Promise<LegacyTaskMigrationDependencies> {
  // The two Work Entry imports are allowlisted callers (CAN-4727): the
  // archive's in-lock `admit` hook (Rule B') has no dispatcher operation, so
  // core.workEntry.archive on the daemon route waits for BOTS-36.
  const { readWorkEntryRegistryRowState } =
    await import('../lib/cowork-work-entries');
  const { archiveWorkEntry } = await import('../lib/work-entry-archive');
  const [gate, work, runtime, provisioning, admission, primary, archive] =
    await Promise.all([
      import('./gate'),
      import('../agents/background-work'),
      import('../canopy-runtime/desktop-runtime-access'),
      import('./primary-provisioning'),
      import('./bot-effect-admission'),
      import('./primary-chat'),
      import('../lib/archived-containers'),
    ]);
  const [registry, registryLoad] = await Promise.all([
    import('./registry-store'),
    import('../project-discovery/bots/registry'),
  ]);
  const instructions: Pick<
    BotCreateDependencies,
    'readInstructions' | 'saveInstructions'
  > = {
    readInstructions: async (botId) =>
      (await import('./bot-home')).readBotInstructions(botId),
    saveInstructions: async (botId, save) =>
      (await import('./bot-home')).saveBotInstructions(botId, save),
  };
  return {
    journalDir: getLegacyTaskMigrationsDir,
    isBotsEnabled: gate.isBotsExperimentEnabled,
    readTaskRowState: (taskId) =>
      readWorkEntryRegistryRowState(APP_ADVISOR_PROJECT_ID, taskId),
    assertTaskRemovable: (taskId) =>
      work.assertWorktreeCanBeRemoved(APP_ADVISOR_PROJECT_ID, taskId),
    readArchivedTask: async (taskId) => {
      try {
        const manifest =
          await archive.readArchivedContainerManifestIncludingExpired(
            APP_ADVISOR_PROJECT_ID,
            taskId,
          );
        return manifest.kind === 'work-entry' ? manifest : null;
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      }
    },
    // With no `instructions`, the shared helper creates and saves nothing else.
    createBot: (request) =>
      createBotAsPerson(
        { runtime: runtime.getDesktopCanopyRuntime, ...instructions },
        request,
      ),
    saveInstructions: (botId, text) =>
      saveBotInstructionsAsPerson(instructions, botId, text),
    ensurePrimary: (botId) =>
      provisioning.ensureBotPrimaryReady(
        botId,
        admission.captureLocalBotEffectAdmission(botId),
      ),
    loadRegistry: registryLoad.ensureBotRegistryLoaded,
    readPrimaryChatId: (botId) => primary.readBotPrimary(botId)?.chatId ?? null,
    readBot: (botId) => readMigratedBotRead(registry, botId),
    isBotActive: (botId) => {
      const record = registry
        .getBotRegistryStore()
        .snapshot()
        .find((entry) => entry.botId === botId);
      return record?.deletedAt === null && record.archive === undefined;
    },
    readBotState: (botId) => readMigratedBotState(registry, botId),
    archiveWorkEntry,
  };
}

type MigrationRegistry = Pick<
  typeof BotRegistryModule,
  'getBotRegistryStore' | 'readBotRegistryLoadState'
>;

/**
 * The migration's one strict registry read of the migrated Bot: its record,
 * a deletion tombstone included, or `unknown` when the read did not find it.
 * A failed read leaves only the default Bot, at load (`unreadable`,
 * `unsupported`) or after a failed reload that keeps the store `loaded`, so
 * a missing record is never proof that the Bot is gone. A Bot purged after
 * its retention reads the same way and fails closed: `pending`, with the
 * journal kept.
 */
async function readMigratedBot(
  registry: MigrationRegistry,
  botId: BotId,
): Promise<BotRecord | 'unknown'> {
  const { record } = await registry.readBotRegistryLoadState(
    registry.getBotRegistryStore(),
    botId,
    { readOnly: true },
  );
  return record ?? 'unknown';
}

/** Rule J's lifecycle of one record (`readMigratedBot`). */
function migratedBotState(record: BotRecord | 'unknown'): MigratedBotState {
  if (record === 'unknown') return 'unknown';
  if (record.deletedAt !== null) return 'retired';
  if (record.archive === undefined) return 'active';
  return record.archive.state === 'archived' ? 'retired' : 'archiving';
}

/** Rule J's read (`readBotState`) over main's registry. */
export async function readMigratedBotState(
  registry: MigrationRegistry,
  botId: BotId,
): Promise<MigratedBotState> {
  return migratedBotState(await readMigratedBot(registry, botId));
}

/**
 * `done`'s read (`readBot`) over main's registry: the lifecycle and the
 * Primary from one record of one read. `done` finishes only on `active`, so
 * an `unknown` read answers `pending` with the journal kept.
 */
export async function readMigratedBotRead(
  registry: MigrationRegistry,
  botId: BotId,
): Promise<MigratedBotRead> {
  const record = await readMigratedBot(registry, botId);
  return {
    state: migratedBotState(record),
    primaryChatId: record === 'unknown' ? null : record.primaryChatId,
  };
}

/** One instance, so one queue per task id, also for concurrent first calls. */
let production:
  | Promise<ReturnType<typeof createLegacyTaskMigration>>
  | undefined;

/** Migrates one legacy Orchestrator task; calls for one task run one at a time. */
export async function migrateLegacyTask(
  request: LegacyTaskMigrationRequest,
): Promise<LegacyTaskMigrationResult> {
  const loading = (production ??= loadProductionDependencies().then(
    createLegacyTaskMigration,
  ));
  let migrate: Awaited<typeof loading>;
  try {
    migrate = await loading;
  } catch {
    // The modules did not load: nothing was read or written.
    if (production === loading) production = undefined;
    return { status: 'pending', step: 'admission' };
  }
  // `run` turns every rejection into a result, so the instance is kept.
  return migrate(request);
}
