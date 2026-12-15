/**
 * CAN-9553, CAN-9618, CAN-9556, and CAN-9910 (Slice B3a): moves a legacy
 * Orchestrator task into a new Bot in the core daemon, the process that owns
 * the migration journal and Bot registry effects: admit the task, create the
 * Bot as the person, make sure its Primary exists, then archive the task.
 * Nothing is sent: `done` names the Bot and its Primary chat, where the dialog
 * leaves the handoff as a draft for the person to send (CAN-9556 decision 1).
 *
 * Crash-recovery and admission invariants preserved verbatim from CAN-9553/9556/9618:
 * - Rule 1: decide at the effect under the task's queue, and twice inside the
 *   archive's own write fence (`admit` before teardown and before capture).
 * - Rule 2: one destination per task; the journal is removed only on a definite
 *   create refusal, a retired Bot, `source_removed`, or `delivered`.
 * - Rule A (custody): `done` keeps the journal at `archiving` until `delivered`.
 * - Rule A (progress): unknown outcomes answer `pending` and resume on retry.
 * - Rule W/G: create makes only the Bot, journals `botId`, then saves instructions
 *   as its own step; a journaled Bot is never created again.
 * - Rule V: nothing reaches disk that `readJournalAt` would refuse.
 * - Rule D: only a strict registry read of `absent` means the task is gone.
 * - Rule U: a task gone while `archiving` is `done` only with a locked archived
 *   container stamped at or after the `archiving` write; else `source_removed`.
 * - Rule J: every exit keeps the journal resumable or deletes it with a named
 *   reason under Rule 2; a registry read missing the Bot is `unknown` (`pending`).
 * - Rule M: `start` asserts no journal and carries fields; `resume` names only
 *   the journal's `create.idempotencyKey`.
 * - Rule K: `isBotTaskId` runs before any journal read/write or Bot create.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS,
  BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS,
  BotCreateParamsSchema,
  BotLegacyMigrationJournalSchema,
  type BotLegacyMigrationBotCreateFields,
  type BotLegacyMigrationGetParams,
  type BotLegacyMigrationGetResult,
  type BotLegacyMigrationJournal,
  type BotLegacyMigrationListing,
  type BotLegacyMigrationListResult,
  type BotLegacyMigrationRunParams,
  type BotLegacyMigrationRunResult,
  type BotLegacyMigrationStep,
  type BotRecord,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { isErrnoException } from '../type-guards';
import { toCoreBotOperationError } from './bot-home';
import type { CoreBotsModuleResult } from './module';
import {
  readBotRegistryLoadState,
  writeBotFileAtomically,
  type BotCreateInput,
  type BotRegistryReceipt,
  type BotRegistryStore,
} from './registry-store';

/** Reserved legacy global worktree slot of the Orchestrator (App Advisor). */
const APP_ADVISOR_WORKTREE_ID = 'global';

/**
 * A Bot project's work entry is a Bot task unless it is a reserved non-task
 * slot: the Orchestrator's legacy global slot or the Cowork home (CAN-9553 Rule K).
 */
function isBotTaskId(entryId: string): boolean {
  return (
    entryId !== APP_ADVISOR_WORKTREE_ID && entryId !== COWORK_HOME_WORKTREE_ID
  );
}

/** What the daemon serves for Slice B3a (CAN-9910). */
export const CORE_BOTS_B3A_QUERY_DEFINITIONS =
  BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS;

export const CORE_BOTS_B3A_INSTRUCTION_DEFINITIONS =
  BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS;

export type LegacyTaskMigrationBotCreateFields =
  BotLegacyMigrationBotCreateFields;

export type LegacyTaskMigrationBotCreateFailureReason =
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'experiment_off'
  | 'offline'
  | 'storage_failed';

export type LegacyTaskMigrationBotCreateResponse =
  | {
      readonly ok: true;
      readonly bot: BotRecord;
      readonly instructionsSaved: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: LegacyTaskMigrationBotCreateFailureReason;
    };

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

export type LegacyTaskMigrationStep = BotLegacyMigrationStep;
export type LegacyTaskMigrationResult = BotLegacyMigrationRunResult;

/**
 * Rule M: `start` with the fields, or `resume` by the journal's key. Rule A:
 * `delivered` names the Bot whose `done` handoff the inbox now holds.
 */
export type LegacyTaskMigrationRequest =
  | {
      taskId: string;
      mode: 'start';
      handoffText: string;
      bot: Omit<LegacyTaskMigrationBotCreateFields, 'idempotencyKey'>;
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
      bot: Omit<LegacyTaskMigrationBotCreateFields, 'idempotencyKey'>;
      /** Rule 2: the Bot this task migrates into, once created. */
      botId?: BotId;
    };

export interface LegacyTaskMigrationArchivedManifest {
  readonly archivedAt: string;
  readonly lockedAt?: string;
}

/** Raised when the desktop owner host channel is unavailable for a cross-lane read/effect. */
export class LegacyTaskMigrationHostUnavailableError extends Error {
  public constructor(
    message = 'Desktop owner is unavailable for legacy task migration.',
  ) {
    super(message);
    this.name = 'LegacyTaskMigrationHostUnavailableError';
  }
}

/** Raised when the remote archive host's in-lock admission refused with a typed reason. */
class LegacyTaskMigrationArchiveRefusalError extends Error {
  public readonly refusal: 'experiment_off' | 'task_busy' | 'bot_inactive';

  public constructor(refusal: 'experiment_off' | 'task_busy' | 'bot_inactive') {
    super(refusal);
    this.name = 'LegacyTaskMigrationArchiveRefusalError';
    this.refusal = refusal;
  }
}

/** Core records and effects, injected so the rules are tested as they run. */
export interface LegacyTaskMigrationDependencies {
  journalDir: () => string;
  syncDirectory?: (directoryPath: string) => Promise<void>;
  isBotsEnabled: () => boolean;
  /**
   * Optional async stat-cached gate refresh invoked before and after awaited
   * admission work and before later migration effects so mid-call Bots
   * disablement honors Rule 1 in the daemon process.
   */
  refreshBotsEnabled?: () => Promise<boolean>;
  /** Strict: rejects when the Orchestrator's registry cannot be read. */
  readTaskRowState: (
    taskId: string,
  ) => Promise<'present' | 'absent' | 'missing-registry'>;
  /** Throws while close-blocking work is live in the task. */
  assertTaskRemovable: (taskId: string) => void | Promise<void>;
  /** Rule W: creates the Bot only; its instructions are a step of their own. */
  createBot: (
    request: Omit<LegacyTaskMigrationBotCreateFields, 'instructions'>,
  ) => Promise<LegacyTaskMigrationBotCreateResponse>;
  /**
   * The task's archived container (`lockedAt` set by `lockAfterArchive`);
   * null when there is none, rejects when unreadable.
   */
  readArchivedTask: (
    taskId: string,
  ) => Promise<LegacyTaskMigrationArchivedManifest | null>;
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
   * `isBotActive` is false.
   */
  readBotState: (botId: BotId) => Promise<MigratedBotState>;
  archiveWorkEntry: (
    options: {
      workspaceId: string;
      entryId: string;
      lockAfterArchive: boolean;
      /**
       * Runs under the archive's drains and lock, before its teardown and again
       * inside its write fence just before its capture; a throw aborts it with
       * the task kept.
       */
      admit: () => void | Promise<void>;
    },
    botId?: BotId,
  ) => Promise<unknown>;
}

/**
 * Rule U/J: a create refusal proves no Bot exists under the key only when the
 * registry decides it after the receipt lookup, or when no attempt under the
 * key could pass it.
 */
function isDefiniteCreateRefusal(
  reason: LegacyTaskMigrationBotCreateFailureReason,
): boolean {
  return (
    reason === 'invalid_input' ||
    reason === 'unknown_project' ||
    reason === 'name_conflict'
  );
}

const JournalSchema = BotLegacyMigrationJournalSchema;
type Journal = BotLegacyMigrationJournal;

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
 * A task's migration journal as core reads it (CAN-9556), so the dialog
 * resumes it by key, into its Bot, instead of its own checks and a new Bot.
 * Reads only. `unreadable` is reported as such: the next call refuses it
 * (`journal_unreadable`), so the dialog writes no summary for it.
 */
export async function readLegacyTaskMigrationJournal(
  taskId: string,
  dir: string,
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
 * Every task core holds a readable migration journal for (CAN-9556 Rule P),
 * so a window can offer to finish one after its task row is gone. Reads only,
 * through the same per-task read the dialog makes, and takes no lock.
 */
export async function listLegacyTaskMigrationJournals(
  dir: string,
): Promise<BotLegacyMigrationListing[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  const listed: BotLegacyMigrationListing[] = [];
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
    await writeBotFileAtomically(path(next.taskId), JSON.stringify(next), {
      mode: 0o600,
      durable: true,
      ...(deps.syncDirectory ? { syncDirectory: deps.syncDirectory } : {}),
    });
    return next;
  }

  /** Rule 1: refresh the effective Labs gate at effect/admission boundaries. */
  async function botsEnabled(): Promise<boolean> {
    return deps.refreshBotsEnabled
      ? await deps.refreshBotsEnabled()
      : deps.isBotsEnabled();
  }

  /** Admission check, run immediately before an effect. */
  async function admit(taskId: string): Promise<string | null> {
    if (!(await botsEnabled())) return 'experiment_off';
    try {
      await deps.assertTaskRemovable(taskId);
    } catch (error) {
      if (error instanceof LegacyTaskMigrationHostUnavailableError) {
        throw error;
      }
      return 'task_busy';
    }
    if (!(await botsEnabled())) return 'experiment_off';
    return null;
  }

  /**
   * Rule J's allow-list: a step that provisions or archives for the migrated
   * Bot runs only after this call's strict read (`readBotState`) found it
   * `active`, and then this returns null (`done` applies the same answers to
   * its own one read, `readBot`).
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
   * gate's state and the draft's chat. The journal stays (Rule A): only
   * `delivered` removes it.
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
   * write. Unreadable answers `pending`. No such container clears the journal
   * with `source_removed`.
   */
  async function archived(
    journal: Journal,
    botId: BotId,
    chatId: string,
    step: LegacyTaskMigrationStep,
  ): Promise<LegacyTaskMigrationResult> {
    let container: LegacyTaskMigrationArchivedManifest | null;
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
      // Rule M: the caller's view must still be core's, checked under this
      // task's queue. A mismatch has no effect.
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
        const refusal = await admit(taskId);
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
      if (!(await botsEnabled())) return fail('experiment_off');

      if (journal.phase === 'created') {
        step = 'primary';
        const before = await requireActive(taskId, botId, step);
        if (before !== null) return before;
        try {
          await deps.ensurePrimary(botId);
        } catch (error) {
          const after = await requireActive(taskId, botId, step);
          if (after !== null) return after;
          throw error;
        }
        if (!(await botsEnabled())) return fail('experiment_off');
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
      if (row !== 'present') return fail('task_not_listed');
      const bound = async (): Promise<string | null> => {
        const active = (await deps.readBotState(botId)) === 'active';
        return (await admit(taskId)) ?? (active ? null : 'bot_inactive');
      };
      const early = await bound();
      if (early === 'bot_inactive') return await inactive(botId);
      if (early !== null) return fail(early);
      journal = await write({ ...journal, phase: 'archiving' });
      step = 'archive';
      const lock: { refusal: string | null } = { refusal: null };
      try {
        await deps.archiveWorkEntry(
          {
            workspaceId: APP_ADVISOR_PROJECT_ID,
            entryId: taskId,
            lockAfterArchive: true,
            admit: async () => {
              lock.refusal = await bound();
              if (lock.refusal !== null) throw new Error(lock.refusal);
            },
          },
          botId,
        );
      } catch (error) {
        if (
          lock.refusal === null &&
          error instanceof LegacyTaskMigrationArchiveRefusalError
        ) {
          lock.refusal = error.refusal;
        }
        const after = await taskRow(taskId);
        const refusal =
          after === 'present' ? (lock.refusal ?? (await bound())) : null;
        if (refusal !== null) {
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

export interface MigrationRegistry {
  readonly getBotRegistryStore: () => BotRegistryStore;
  readonly readBotRegistryLoadState: typeof readBotRegistryLoadState;
}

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

/** Rule J's read (`readBotState`) over a Bot registry store. */
export async function readMigratedBotState(
  registry: MigrationRegistry,
  botId: BotId,
): Promise<MigratedBotState> {
  return migratedBotState(await readMigratedBot(registry, botId));
}

/**
 * `done`'s read (`readBot`) over a Bot registry store: the lifecycle and the
 * Primary from one record of one read.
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

// ---------------------------------------------------------------------------
// Core-runtime module composition for `core-daemon` (Slice B3a, CAN-9910)
// ---------------------------------------------------------------------------

const REGISTRY_REASONS: readonly LegacyTaskMigrationBotCreateFailureReason[] = [
  'name_conflict',
  'invalid_input',
  'unknown_project',
  'experiment_off',
];

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function failureReason(
  error: unknown,
): LegacyTaskMigrationBotCreateFailureReason {
  const mapped =
    error instanceof CanopyOperationError
      ? error
      : toCoreBotOperationError(error);
  if (mapped.payload.retry.kind === 'same_idempotency_key') return 'offline';
  const details: unknown = mapped.payload.details;
  const reason =
    typeof details === 'object' && details !== null && 'reason' in details
      ? details.reason
      : undefined;
  return (
    REGISTRY_REASONS.find((candidate) => candidate === reason) ??
    'storage_failed'
  );
}

/** Cross-lane desktop-owner ports needed while work entries and chats live in main. */
export interface CoreBotsLegacyMigrationHost {
  readTaskRowState(
    taskId: string,
  ): Promise<'present' | 'absent' | 'missing-registry'>;
  checkTaskRemovable(taskId: string): Promise<boolean>;
  readArchivedTask(
    taskId: string,
  ): Promise<LegacyTaskMigrationArchivedManifest | null>;
  ensurePrimary(botId: BotId): Promise<void>;
  archiveWorkEntry(input: {
    readonly taskId: string;
    readonly botId: BotId;
  }): Promise<
    | { readonly kind: 'archived' }
    | {
        readonly kind: 'failed';
        readonly refusal?: 'experiment_off' | 'task_busy' | 'bot_inactive';
      }
  >;
}

export interface CoreBotsLegacyMigrationModuleOptions {
  readonly dataRoot: string;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly botsCore: Pick<
    CoreBotsModuleResult,
    'store' | 'visibility' | 'home' | 'emitEvent'
  >;
  readonly provisionPrimary?: (
    bot: BotRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly host?: CoreBotsLegacyMigrationHost;
}

const UNAVAILABLE_HOST: CoreBotsLegacyMigrationHost = {
  readTaskRowState: () =>
    Promise.reject(new LegacyTaskMigrationHostUnavailableError()),
  checkTaskRemovable: () =>
    Promise.reject(new LegacyTaskMigrationHostUnavailableError()),
  readArchivedTask: () =>
    Promise.reject(new LegacyTaskMigrationHostUnavailableError()),
  ensurePrimary: () =>
    Promise.reject(new LegacyTaskMigrationHostUnavailableError()),
  archiveWorkEntry: () =>
    Promise.reject(new LegacyTaskMigrationHostUnavailableError()),
};

/**
 * Core-runtime module for `core.bots.legacyMigration.{run,get,list}` (CAN-9910
 * Slice B3a). Owns `<dataRoot>/legacy-task-migrations/*.json` and runs Bot
 * creation, instruction persistence, and strict registry reads directly against
 * the daemon's shared `botsCore` store while delegating work-entry/primary host
 * operations through `host`.
 */
export function createCoreBotsLegacyMigrationModule(
  options: CoreBotsLegacyMigrationModuleOptions,
): RuntimeModule {
  let stopped = false;
  const journalDir = join(options.dataRoot, 'legacy-task-migrations');
  const host = options.host ?? UNAVAILABLE_HOST;
  const migrationRegistry: MigrationRegistry = {
    getBotRegistryStore: () => options.botsCore.store,
    readBotRegistryLoadState,
  };

  const createBot = async (
    request: Omit<LegacyTaskMigrationBotCreateFields, 'instructions'>,
  ): Promise<LegacyTaskMigrationBotCreateResponse> => {
    const idempotencyKey = `bots.new:${request.idempotencyKey}`;
    const metadata = { idempotencyKey };
    try {
      const parsed = BotCreateParamsSchema.parse({
        name: request.name,
        description: request.description,
        ...(request.glyph === undefined ? {} : { glyph: request.glyph }),
        pins: request.pins,
        _meta: metadata,
      });
      const input: BotCreateInput = { name: parsed.name };
      if (parsed.description !== undefined)
        input.description = parsed.description;
      if (parsed.glyph !== undefined) input.glyph = parsed.glyph;
      if (parsed.pins !== undefined) input.pins = parsed.pins;
      const { _meta: unusedMeta, ...rest } = parsed;
      void unusedMeta;
      const receipt: BotRegistryReceipt = {
        scope: sha256(`local-desktop-user\0${idempotencyKey}`),
        fingerprint: sha256(stableStringify(rest) ?? 'null'),
      };
      const record = await options.botsCore.store.create(input, receipt);
      try {
        const tombstoned = options.botsCore.store
          .snapshot()
          .some(
            (stored) =>
              stored.botId === record.botId && stored.deletedAt !== null,
          );
        if (!tombstoned) {
          await options.botsCore.home.scaffoldNewCustomBotHome(record.botId);
          if (options.provisionPrimary) {
            await options.provisionPrimary(
              record,
              new AbortController().signal,
            );
          }
        }
      } catch (error) {
        const mapped = toCoreBotOperationError(error);
        throw new CanopyOperationError(
          { ...mapped.payload, retry: { kind: 'same_idempotency_key' } },
          error,
        );
      }
      return {
        ok: true,
        bot: await options.botsCore.visibility.projectVisible(record),
        // Rule W: instruction saving runs as its own state-machine step via
        // `saveInstructions`; retained here only to satisfy BotCreateResponse.
        instructionsSaved: true,
      };
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
  };

  const saveInstructions = async (
    botId: BotId,
    instructions: string | undefined,
  ): Promise<boolean> => {
    if (instructions === undefined) return true;
    try {
      const current =
        await options.botsCore.home.readCustomBotInstructions(botId);
      if (current.content !== instructions) {
        await options.botsCore.home.saveCustomBotInstructions(botId, {
          content: instructions,
          revision: current.revision,
        });
        options.botsCore.emitEvent({ kind: 'settings_changed', botId });
      }
      return true;
    } catch {
      return false;
    }
  };

  const migrate = createLegacyTaskMigration({
    journalDir: () => journalDir,
    ...(options.syncDirectory ? { syncDirectory: options.syncDirectory } : {}),
    isBotsEnabled: options.isEnabled,
    ...(options.refreshEnabled
      ? { refreshBotsEnabled: options.refreshEnabled }
      : {}),
    readTaskRowState: (taskId) => host.readTaskRowState(taskId),
    assertTaskRemovable: async (taskId) => {
      const removable = await host.checkTaskRemovable(taskId);
      if (!removable) throw new Error('task_busy');
    },
    createBot,
    readArchivedTask: (taskId) => host.readArchivedTask(taskId),
    saveInstructions,
    ensurePrimary: (botId) => host.ensurePrimary(botId),
    loadRegistry: () => options.botsCore.store.load(),
    readPrimaryChatId: (botId) => {
      if (!options.isEnabled()) return null;
      const record = options.botsCore.store
        .snapshot()
        .find((entry) => entry.botId === botId);
      return record !== undefined && record.deletedAt === null
        ? record.primaryChatId
        : null;
    },
    readBot: (botId) => readMigratedBotRead(migrationRegistry, botId),
    isBotActive: (botId) => {
      const record = options.botsCore.store
        .snapshot()
        .find((entry) => entry.botId === botId);
      return record?.deletedAt === null && record.archive === undefined;
    },
    readBotState: (botId) => readMigratedBotState(migrationRegistry, botId),
    // Cross-process: `owner.bots.legacyMigration.archiveWorkEntry` runs
    // `lockAfterArchive: true` and the Rule 1/B'/H `admit` checks directly
    // inside Electron main's archive write fence, so the local `workspaceId`,
    // `lockAfterArchive`, and `admit` fields are owned by the remote host.
    archiveWorkEntry: async ({ entryId }, botId) => {
      if (botId === undefined) {
        throw new Error('archive_failed');
      }
      const outcome = await host.archiveWorkEntry({ taskId: entryId, botId });
      if (outcome.kind === 'archived') return;
      if (outcome.refusal !== undefined) {
        throw new LegacyTaskMigrationArchiveRefusalError(outcome.refusal);
      }
      throw new Error('archive_failed');
    },
  });

  const requireNotStopped = async (): Promise<void> => {
    if (stopped) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'This service is stopping and no longer serves Bots.',
        retry: { kind: 'never' },
      });
    }
    if (options.refreshEnabled) {
      await options.refreshEnabled();
    }
  };

  return defineRuntimeModule({
    name: 'core.bots.legacyMigration',
    plane: 'core',
    services: [
      {
        name: 'core.bots.legacyMigration',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: CORE_BOTS_B3A_QUERY_DEFINITIONS,
      instructions: CORE_BOTS_B3A_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.legacyMigration.get': async (
          params: BotLegacyMigrationGetParams,
        ): Promise<BotLegacyMigrationGetResult> => {
          await requireNotStopped();
          if (!options.isEnabled()) return { state: 'none' };
          return readLegacyTaskMigrationJournal(params.taskId, journalDir);
        },
        'core.bots.legacyMigration.list':
          async (): Promise<BotLegacyMigrationListResult> => {
            await requireNotStopped();
            if (!options.isEnabled()) return { migrations: [] };
            return {
              migrations: await listLegacyTaskMigrationJournals(journalDir),
            };
          },
      },
      instructions: {
        'core.bots.legacyMigration.run': async (
          params: BotLegacyMigrationRunParams,
        ): Promise<BotLegacyMigrationRunResult> => {
          await requireNotStopped();
          if (!options.isEnabled()) {
            return {
              status: 'failed',
              step: 'admission',
              reason: 'experiment_off',
            };
          }
          return migrate(params);
        },
      },
      streams: {},
    },
  });
}
