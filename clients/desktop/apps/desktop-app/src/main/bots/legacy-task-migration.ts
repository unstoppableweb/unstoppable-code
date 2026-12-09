/**
 * CAN-9553 and CAN-9618 (CAN-9530 slices 1a and 1b): moves a legacy Orchestrator task into a new
 * Bot in main, the process that owns every effect: admit the task, create the
 * Bot as the person, make sure its Primary exists, send the handoff into that
 * Primary, then archive the task.
 *
 * - Rule A: a step advances only on main's record of that exact operation
 *   (the journaled create key's receipt, the registry's Primary, the
 *   dispatch's `dispatched` result, the archive's own result). An unknown
 *   outcome answers `pending`, and the next call resumes from the journal:
 *   one file per task, written atomically before each effect. A definite
 *   refusal before the Bot exists removes it; after that only the commit or
 *   archive step does, on a proven outcome (Rule U).
 * - Rule A′: the handoff counts as delivered only on evidence main writes
 *   once the send went through, kept in the journal for as long as it lives.
 *   Main's `:accepted` receipt for a local send is written before that, so it
 *   proves nothing.
 * - Rule E: the Primary's dispatch admission is held only while a turn this
 *   send started runs; `already_accepted` or a throw releases it.
 * - Rule F: the archive commits only when dispatch resolved `dispatched` for
 *   the journal's message id and that message is durably in the Primary's
 *   history (see `hasPersistedMessage`).
 * - Rule W: one effect per journaled step. Create makes only the Bot; its id
 *   is journaled before the instruction save, a step of its own on every
 *   path. A late send outcome stays in memory until the journal holds it.
 * - Rule V: nothing reaches disk that the journal's reader would refuse; a
 *   first request it cannot hold is `failed('admission', 'invalid_request')`.
 * - Rule G: a journaled Bot is never created again; its instructions are
 *   re-saved.
 * - Rule D: only a strict registry read of `absent` means the task is gone.
 *   An unreadable registry answers `pending` and keeps the journal.
 * - Rule U: the journal and its key go only on a proven outcome: a definite
 *   create refusal (`isDefiniteCreateRefusal`), or a task gone while
 *   archiving with or without this archive's locked container.
 * - Rule J: every exit keeps the journal resumable (an unknown outcome or a
 *   refusal that can clear), rewinds it (a Primary handed off before
 *   delivery sends afresh to the new one), or deletes it with a named reason
 *   (a definite create refusal, `bot_inactive` for a Bot the person retired,
 *   `source_removed`). The PR's exit table lists each.
 * - Rule B′/H: the archive is admitted and bound at its commit point, inside
 *   `archiveWorkEntry`'s drains and lock, before its teardown and again just
 *   before its capture: Bots on, task removable, Bot active. A refusal is
 *   a retryable `failed('commit', …)`, except a retired Bot (Rule J). An
 *   archive throw with the row still listed is classified by this admission
 *   first, whichever guard threw, so a typed refusal wins over
 *   `archive_failed` (CAN-9618).
 * - Rule X (CAN-9618): until the task's row is removed, an archive failure
 *   leaves the task as it was: the task row, its chats and the archive. The
 *   archive itself starts no telemetry flush or drain before a successful
 *   capture, so `archive_failed` keeps its pending uploads and sync-map
 *   slot. Best-effort telemetry upload is outside this invariant: the
 *   session teardown's flush is window 10. A capture published before a
 *   stop is never reset (window 9).
 * - Rule C: the send is a system send: `automation` origin, the journal's
 *   text and message id, no attachments.
 * - Rule K: admission applies Bot task discovery's own predicate
 *   (`isBotTaskId`) before any journal read or write, Bot create or send; a
 *   reserved non-task slot, such as the Orchestrator's global slot, answers
 *   `failed('admission', 'not_a_task')` with nothing written.
 *
 * Guarantee boundary (Rule B). These windows are accepted, not narrowed:
 * 1. Between the archive's second `admit` (after its session teardown,
 *    before its capture) and its manifest publication, the person can
 *    archive the Bot (no archive lock). The handoff stays in that
 *    Bot (Rule F persisted it), and the task is archived restorably. Closing
 *    it needs a lock shared by the Bot registry and the archive.
 * 2. A crash after core commits the Bot but before its id is journaled, or a
 *    lost create reply, replays the key; past the receipt's life (7 days or
 *    256 newer receipts) that answers `failed('create', 'name_conflict')`:
 *    the first Bot stays listed and the task is untouched.
 * 3. A crash that loses a `dispatched` reply: the retry's same id answers
 *    `already_accepted` and the handoff goes again under a new id.
 * 4. A provider failure after `dispatched` (Rule F, `hasPersistedMessage`).
 * 5. A task gone while archiving whose locked container came from another
 *    caller's archive reads as this one's `done`; the end state is the same.
 * 6. A Primary handed off after `dispatched` but before `delivered` is
 *    journaled rewinds and sends again to the new Primary; the first copy
 *    stays in the old chat, inside the same Bot.
 * 7. A Primary handed off while this call's dispatch is in flight (after the
 *    send step's Primary check, before `delivered` is written) is not read
 *    again: the delivery to the chat that was the Primary when the send
 *    started is recorded. Rewinding there would leave a second copy of the
 *    handoff in the Bot. The end state is the post-delivery one of Rule J:
 *    the handoff is persisted in the Bot, and the old Primary stays there as
 *    an ordinary chat.
 * 8. Under window 2, the person archives the new Bot before the retry: the
 *    replay restores it from the receipt, provisioning refuses an archived
 *    Bot, and create answers `pending('create')` while the receipt lives. No
 *    second Bot is made and the key is kept; unarchiving the Bot lets the
 *    replay finish the migration.
 * 9. A stale published capture, as on develop for every Work Entry archive
 *    (`archived-containers.ts` skips the reset once a manifest exists, and
 *    `ChatStorageV2.copyTo` refuses different contents): a run that published
 *    its capture but did not remove the row, followed by a new chat or a
 *    transcript edit in the still-listed task, makes each retry answer
 *    `failed('archive', 'archive_failed')`. The task stays listed, the
 *    archive keeps the original chats, and the journal stays `archiving`
 *    with its Bot (Rule G), so it resumes once the capture can proceed.
 *    CAN-9637 owns the fix: a durable cleanup-started marker and a
 *    merge-or-append capture.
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
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  BotCreateFailureReason,
  BotCreateResponse,
} from '@canopy/desktop-shared/lib/bot-proposals';
import type {
  ArchivedContainerManifest,
  ChatSendMessageDisposition,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { writeFileAtomically } from '../lib/atomic-file';
import { getLegacyTaskMigrationsDir } from '../lib/paths';
import { isBotTaskId } from './bot-task-eligibility';
import { isErrnoException } from '../lib/type-guards';
import {
  BotCreateRequestSchema,
  createBotAsPerson,
  saveBotInstructionsAsPerson,
  type BotCreateDependencies,
  type BotCreateFields,
} from '../ipc/bot-create';

export type LegacyTaskMigrationStep =
  | 'admission'
  | 'create'
  | 'primary'
  | 'send'
  | 'commit'
  | 'archive';

export type LegacyTaskMigrationResult =
  | { status: 'done'; botId: BotId }
  | { status: 'failed'; step: LegacyTaskMigrationStep; reason: string }
  | { status: 'pending'; step: LegacyTaskMigrationStep };

export interface LegacyTaskMigrationRequest {
  taskId: string;
  /** Used on the first call only; a resumed migration sends its journal's. */
  handoffText: string;
  bot: Omit<BotCreateFields, 'idempotencyKey'>;
}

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
  /** Known, not deleted, not archiving or archived. */
  isBotActive: (botId: BotId) => boolean;
  /**
   * Rule J, read when `isBotActive` is false: `retired` only when a readable
   * registry has the Bot deleted, archived or gone; `unknown` while it is
   * unreadable or the Bot is still archiving (that can revert).
   */
  readBotState: (botId: BotId) => Promise<'active' | 'retired' | 'unknown'>;
  /**
   * Resolves `dispatched` once main persisted the prompt and started its turn.
   * For Codex that means the session queued it; the provider turn starts
   * asynchronously, so this alone is not the archive's evidence.
   */
  dispatch: (
    request: ChatSendMessageRequest,
  ) => Promise<ChatSendMessageDisposition>;
  /**
   * Rule F, the archive's commit evidence with a `dispatched` result for the
   * same id: the handoff user message is durably in the destination Primary
   * chat's history, read from main's chat store. Rejects when unreadable.
   *
   * Decision (CAN-9553 review round 2): no provider acknowledgement or
   * turn-start event is awaited. If the provider fails later, the handoff
   * stays visible in the Bot's Primary, where the person can resend it, and
   * the archived task can be restored from Archived.
   */
  hasPersistedMessage: (
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    userMessageId: string,
  ) => Promise<boolean>;
  archiveWorkEntry: (options: {
    workspaceId: string;
    entryId: string;
    lockAfterArchive: boolean;
    /**
     * Runs under the archive's drains and lock, before its teardown and again
     * just before its capture; a throw aborts it with the
     * task kept.
     */
    admit: () => void;
  }) => Promise<unknown>;
  /** How long one call waits for the send's acceptance. */
  acceptanceWaitMs?: number;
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
    phase: z.enum(['creating', 'created', 'sending', 'accepted', 'archiving']),
    handoffText: z.string().min(1).max(200_000),
    /** The create request exactly as first sent, with its key. */
    create: BotCreateRequestSchema,
    userMessageId: z.uuid(),
    botId: z.string().refine(isBotId).optional(),
    chatId: z.string().min(1).max(256).optional(),
    /** Written once dispatch resolved `dispatched` for this message. */
    dispatched: z
      .strictObject({ userMessageId: z.uuid(), at: z.iso.datetime() })
      .optional(),
    /** Rule F: `dispatched`, then the message read back from the history. */
    delivered: z
      .strictObject({
        userMessageId: z.uuid(),
        confirmedBy: z.literal('dispatched_and_persisted'),
        at: z.iso.datetime(),
      })
      .optional(),
    updatedAt: z.iso.datetime(),
  })
  // Past the send, the journal itself carries the delivery evidence.
  .refine(
    (journal) =>
      (journal.phase !== 'accepted' && journal.phase !== 'archiving') ||
      journal.delivered?.userMessageId === journal.userMessageId,
  )
  // Past create it names its Bot, and from the send on its Primary.
  .refine(
    (journal) =>
      (journal.phase === 'creating' || journal.botId !== undefined) &&
      (journal.phase === 'creating' ||
        journal.phase === 'created' ||
        journal.chatId !== undefined),
  );
type Journal = z.output<typeof JournalSchema>;
type SendOutcome = ChatSendMessageDisposition | 'refused';

export function createLegacyTaskMigration(
  deps: LegacyTaskMigrationDependencies,
): (request: LegacyTaskMigrationRequest) => Promise<LegacyTaskMigrationResult> {
  const queues = new Map<string, Promise<unknown>>();
  /** A send still running after its call's wait ran out, reused by the next. */
  const sends = new Map<
    string,
    { userMessageId: string; outcome: Promise<SendOutcome> }
  >();
  const path = (taskId: string): string =>
    join(deps.journalDir(), `${encodeURIComponent(taskId)}.json`);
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
  const scope = (botId: BotId): { projectId: string; worktreeId: string } => ({
    projectId: projectIdForBotId(botId),
    worktreeId: BOT_PRIMARY_SCOPE_ID,
  });
  const dispatched = (journal: Journal, userMessageId: string): Journal => ({
    ...journal,
    dispatched: { userMessageId, at: new Date().toISOString() },
  });
  const delivered = (journal: Journal): Journal => ({
    ...journal,
    phase: 'accepted',
    delivered: {
      userMessageId: journal.userMessageId,
      confirmedBy: 'dispatched_and_persisted',
      at: new Date().toISOString(),
    },
  });

  /** Calls for one task, and late send outcomes, run one at a time. */
  function serialize<T>(taskId: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(taskId) ?? Promise.resolve()).then(task, task);
    queues.set(taskId, next);
    const drop = (): void => {
      if (queues.get(taskId) === next) queues.delete(taskId);
    };
    void next.then(drop, drop);
    return next;
  }

  /** Null when absent; 'unreadable' authorizes nothing and is kept. */
  async function readJournal(
    taskId: string,
  ): Promise<Journal | null | 'unreadable'> {
    try {
      const parsed = JournalSchema.safeParse(
        JSON.parse(await readFile(path(taskId), 'utf8')),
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

  async function send(
    botId: BotId,
    journal: Journal,
    chatId: string,
  ): Promise<SendOutcome | 'timeout'> {
    const { taskId, userMessageId } = journal;
    let entry = sends.get(taskId);
    if (entry?.userMessageId !== userMessageId) {
      const outcome = deps
        .dispatch({
          ...scope(botId),
          chatId,
          userMessageId,
          text: journal.handoffText,
          initiationSource: 'automation',
        })
        .then(
          (disposition): SendOutcome => disposition,
          (): SendOutcome => 'refused',
        );
      const started = { userMessageId, outcome };
      sends.set(taskId, started);
      entry = started;
      // A send that outlives its call's wait still records its evidence,
      // unless a later call already consumed the outcome and wrote it.
      // Rule W: the outcome is dropped only once the journal holds it or has
      // moved past this id; after a failed read or write the next call's
      // main path reuses it and writes it, with no resend.
      void outcome.then((settled) =>
        serialize(taskId, async () => {
          if (sends.get(taskId) !== started) return;
          if (settled === 'dispatched') {
            const current = await readJournal(taskId);
            if (current === 'unreadable') return;
            if (
              current?.phase === 'sending' &&
              current.userMessageId === userMessageId &&
              current.dispatched?.userMessageId !== userMessageId
            )
              await write(dispatched(current, userMessageId));
          }
          sends.delete(taskId);
        }).catch(() => undefined),
      );
    }
    const sent = entry.outcome;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(
        () => resolve('timeout'),
        deps.acceptanceWaitMs ?? 60_000,
      );
    });
    try {
      return await Promise.race([sent, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Rule U: a task gone while `archiving` is done only if this migration's
   * archive committed its locked container, stamped after the `archiving`
   * write. Unreadable answers `pending`. No such container: something else
   * removed the task, so `failed('commit', 'source_removed')` clears the
   * journal, as no step can resume and the Bot and its handoff exist. A
   * wall clock stepped back past the `archiving` write also reads as
   * `source_removed`; the task is then still archived and restorable.
   */
  async function archived(
    journal: Journal,
    botId: BotId,
  ): Promise<LegacyTaskMigrationResult> {
    let container;
    try {
      container = await deps.readArchivedTask(journal.taskId);
    } catch {
      return { status: 'pending', step: 'commit' };
    }
    await rm(path(journal.taskId), { force: true });
    return container?.lockedAt !== undefined &&
      container.archivedAt >= journal.updatedAt
      ? { status: 'done', botId }
      : { status: 'failed', step: 'commit', reason: 'source_removed' };
  }

  async function run({
    taskId,
    handoffText,
    bot,
  }: LegacyTaskMigrationRequest): Promise<LegacyTaskMigrationResult> {
    let step: LegacyTaskMigrationStep = 'admission';
    const fail = (reason: string): LegacyTaskMigrationResult => ({
      status: 'failed',
      step,
      reason,
    });
    /** Rule J: no later call can progress and none can duplicate the Bot. */
    const terminal = async (
      reason: string,
    ): Promise<LegacyTaskMigrationResult> => {
      await rm(path(taskId), { force: true });
      return fail(reason);
    };
    /** Rule J: a Bot the person retired ends it; a later fresh one may follow. */
    const inactive = async (
      botId: BotId,
    ): Promise<LegacyTaskMigrationResult> =>
      (await deps.readBotState(botId)) === 'retired'
        ? await terminal('bot_inactive')
        : fail('bot_inactive');
    try {
      // Rule K: before anything is read or written.
      if (!isBotTaskId(taskId)) return fail('not_a_task');
      let journal = await readJournal(taskId);
      if (journal === 'unreadable') return fail('journal_unreadable');
      const unwritten = journal === null;
      if (journal === null) {
        // Rule V: a first request the journal could not reload writes nothing.
        const first = JournalSchema.safeParse({
          version: 1,
          taskId,
          phase: 'creating',
          handoffText,
          create: { ...bot, idempotencyKey: `legacy-task-${randomUUID()}` },
          userMessageId: randomUUID(),
          updatedAt: new Date().toISOString(),
        });
        if (!first.success) return fail('invalid_request');
        journal = first.data;
      }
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
        // Rule J: Bot-bound provisioning refuses an archived Bot before the
        // check below can run, so read strictly first, and again on a refusal
        // (an archive racing it). Only an unreadable registry stays pending.
        const retired = async (): Promise<boolean> => {
          await deps.loadRegistry();
          return (
            !deps.isBotActive(botId) &&
            (await deps.readBotState(botId)) === 'retired'
          );
        };
        if (await retired()) return await terminal('bot_inactive');
        try {
          await deps.ensurePrimary(botId);
        } catch (error) {
          if (await retired()) return await terminal('bot_inactive');
          throw error;
        }
        await deps.loadRegistry();
        if (!deps.isBotActive(botId)) return await inactive(botId);
        const primary = deps.readPrimaryChatId(botId);
        if (primary === null) return { status: 'pending', step };
        journal = await write({
          ...journal,
          phase: 'sending',
          chatId: primary,
        });
      }
      const { chatId } = journal;
      if (chatId === undefined) return fail('journal_unreadable');

      if (journal.phase === 'sending') {
        step = 'send';
        await deps.loadRegistry();
        if (!deps.isBotActive(botId)) return await inactive(botId);
        if (deps.readPrimaryChatId(botId) !== chatId) {
          // Rule J rewind: before delivery a handed-off Primary sends afresh
          // to the new one, in the same Bot, under a new id.
          await write({
            ...journal,
            phase: 'created',
            userMessageId: randomUUID(),
            chatId: undefined,
            dispatched: undefined,
            delivered: undefined,
          });
          return { status: 'pending', step };
        }
        if (journal.dispatched?.userMessageId !== journal.userMessageId) {
          let outcome = await send(botId, journal, chatId);
          if (outcome === 'already_accepted') {
            // Only main's early receipt is known for this id: a send refused
            // after it, or one whose reply was lost. That id never reaches
            // the provider again, so the handoff goes afresh under a new one.
            journal = await write({ ...journal, userMessageId: randomUUID() });
            outcome = await send(botId, journal, chatId);
          }
          if (outcome === 'timeout') return { status: 'pending', step };
          if (outcome !== 'dispatched') {
            sends.delete(taskId);
            return outcome === 'refused'
              ? fail('send_refused')
              : { status: 'pending', step };
          }
          journal = await write(dispatched(journal, journal.userMessageId));
          // Kept until written, so a failed write leaves it to the late writer.
          sends.delete(taskId);
        }
        // Rule F: `dispatched` is not enough alone; the handoff must also be
        // durably in the Primary's history. Until it reads back, stay pending
        // and never resend (a replay of this id only answers `already_accepted`).
        if (
          !(await deps.hasPersistedMessage(
            scope(botId),
            chatId,
            journal.userMessageId,
          ))
        )
          return { status: 'pending', step };
        journal = await write(delivered(journal));
      }

      step = 'commit';
      const row = await taskRow(taskId);
      if (row === 'absent' && journal.phase === 'archiving')
        return await archived(journal, botId);
      if (row === 'unreadable') return { status: 'pending', step };
      // The archive never removes the registry file, so a missing one is not
      // "archived": like an absent row, it fails with the journal kept.
      if (row !== 'present') return fail('task_not_listed');
      if (journal.delivered?.userMessageId !== journal.userMessageId)
        return fail('not_accepted');
      await deps.loadRegistry();
      // Rule J: once delivered, the Primary is not checked. The handoff is in
      // the Bot, and a handed-off Primary stays there as an ordinary chat.
      const bound = (): string | null =>
        admit(taskId) ?? (deps.isBotActive(botId) ? null : 'bot_inactive');
      const early = bound();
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
          admit: () => {
            lock.refusal = bound();
            if (lock.refusal !== null) throw new Error(lock.refusal);
          },
        });
      } catch {
        const after = await taskRow(taskId);
        // Rule B′/H (CAN-9618): with the row still listed, this admission
        // classifies the throw, whichever archive guard raised it (its busy
        // guard runs before `admit`), so a typed refusal wins.
        const refusal = after === 'present' ? (lock.refusal ?? bound()) : null;
        if (refusal !== null) {
          step = 'commit';
          await write({ ...journal, phase: 'accepted' });
          return refusal === 'bot_inactive'
            ? await inactive(botId)
            : fail(refusal);
        }
        if (after === 'present') return fail('archive_failed');
        if (after !== 'absent') return { status: 'pending', step };
        return await archived(journal, botId);
      }
      await rm(path(taskId), { force: true });
      return { status: 'done', botId };
    } catch {
      // Unknown outcome: the journal holds what is known; call again.
      return { status: 'pending', step };
    }
  }

  return (request) => serialize(request.taskId, () => run(request));
}

/**
 * Rule E: a host send with no queue row takes ordinary admission, which
 * issues the dispatch capability the chat service requires (contracts §6).
 * The admission is held only while a turn this send started runs: any other
 * result, `already_accepted` included, releases it, as `hook-chat.ts` does
 * for `already_claimed`. Otherwise every later send to the chat is refused.
 */
export function dispatchUnderAdmission<Authorization>(
  runAdmitted: (
    target: { projectId: string; worktreeId: string; chatId: string },
    userMessageId: string,
    run: (authorization: Authorization | undefined) => Promise<boolean>,
  ) => Promise<void>,
  send: (
    request: ChatSendMessageRequest,
    authorization: Authorization | undefined,
  ) => Promise<ChatSendMessageDisposition>,
): LegacyTaskMigrationDependencies['dispatch'] {
  return async (request) => {
    const sent: { disposition?: ChatSendMessageDisposition } = {};
    await runAdmitted(
      {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      request.userMessageId,
      async (authorization) => {
        sent.disposition = await send(request, authorization);
        return sent.disposition === 'dispatched';
      },
    );
    if (sent.disposition === undefined)
      throw new Error('The handoff was not dispatched.');
    return sent.disposition;
  };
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
  const [registry, registryLoad, queue, advisor, chatService] =
    await Promise.all([
      import('./registry-store'),
      import('../project-discovery/bots/registry'),
      import('../services/chat-queue-service'),
      import('../app-advisor/chat-service'),
      import('../services/chat-service'),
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
    isBotActive: (botId) => {
      const record = registry
        .getBotRegistryStore()
        .snapshot()
        .find((entry) => entry.botId === botId);
      return record?.deletedAt === null && record.archive === undefined;
    },
    readBotState: async (botId) => {
      const { status, record } = await registry.readBotRegistryLoadState(
        registry.getBotRegistryStore(),
        botId,
        { readOnly: true },
      );
      if (status === 'unreadable' || status === 'unsupported') return 'unknown';
      if (record === null || record.deletedAt !== null) return 'retired';
      if (record.archive === undefined) return 'active';
      return record.archive.state === 'archived' ? 'retired' : 'unknown';
    },
    dispatch: dispatchUnderAdmission(
      queue.runAdmittedDirectDispatch,
      (request, authorization) => {
        const surfaces = chatService.getRegisteredAppAdvisorSurfaces();
        if (surfaces === undefined)
          throw new Error('The Orchestrator is not ready.');
        return advisor.dispatchAppAdvisorChatMessage(request, {
          getMainWindow: surfaces.getMainWindow,
          getAppAdvisorWindow: surfaces.getAppAdvisorWindow,
          toolSurfaces: surfaces,
          ...(authorization ? { authorization } : {}),
        });
      },
    ),
    hasPersistedMessage: (scope, chatId, userMessageId) =>
      chatService.isWorktreeChatMessageCommitted(
        { ...scope, chatId },
        userMessageId,
      ),
    archiveWorkEntry,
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
