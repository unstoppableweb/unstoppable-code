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
  isBotProvisionable,
  readBotRegistryLoadState,
  writeBotFileAtomically,
  type BotCreateInput,
  type BotRegistryReceipt,
  type BotRegistryStore,
} from './registry-store';

const APP_ADVISOR_WORKTREE_ID = 'global';

function isBotTaskId(entryId: string): boolean {
  return (
    entryId !== APP_ADVISOR_WORKTREE_ID && entryId !== COWORK_HOME_WORKTREE_ID
  );
}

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

export type MigratedBotState = 'active' | 'archiving' | 'retired' | 'unknown';

export interface MigratedBotRead {
  state: MigratedBotState;
  primaryChatId: string | null;
}

export type LegacyTaskMigrationStep = BotLegacyMigrationStep;
export type LegacyTaskMigrationResult = BotLegacyMigrationRunResult;

export type LegacyTaskMigrationRequest =
  | {
      taskId: string;
      mode: 'start';
      handoffText: string;
      bot: Omit<LegacyTaskMigrationBotCreateFields, 'idempotencyKey'>;
    }
  | { taskId: string; mode: 'resume'; key: string }
  | { taskId: string; mode: 'delivered'; botId: BotId };

export type LegacyTaskMigrationJournalState =
  | { state: 'none' }
  | { state: 'unreadable' }
  | {
      state: 'journal';
      key: string;
      handoffText: string;
      bot: Omit<LegacyTaskMigrationBotCreateFields, 'idempotencyKey'>;
      botId?: BotId;
    };

export interface LegacyTaskMigrationArchivedManifest {
  readonly archivedAt: string;
  readonly lockedAt?: string;
}

export class LegacyTaskMigrationHostUnavailableError extends Error {
  public constructor(
    message = 'Desktop owner is unavailable for legacy task migration.',
  ) {
    super(message);
    this.name = 'LegacyTaskMigrationHostUnavailableError';
  }
}

class LegacyTaskMigrationArchiveRefusalError extends Error {
  public readonly refusal: 'experiment_off' | 'task_busy' | 'bot_inactive';

  public constructor(refusal: 'experiment_off' | 'task_busy' | 'bot_inactive') {
    super(refusal);
    this.name = 'LegacyTaskMigrationArchiveRefusalError';
    this.refusal = refusal;
  }
}

export interface LegacyTaskMigrationDependencies {
  journalDir: () => string;
  syncDirectory?: (directoryPath: string) => Promise<void>;
  isBotsEnabled: () => boolean;
  refreshBotsEnabled?: () => Promise<boolean>;
  readTaskRowState: (
    taskId: string,
  ) => Promise<'present' | 'absent' | 'missing-registry'>;
  assertTaskRemovable: (taskId: string) => void | Promise<void>;
  createBot: (
    request: Omit<LegacyTaskMigrationBotCreateFields, 'instructions'>,
  ) => Promise<LegacyTaskMigrationBotCreateResponse>;
  readArchivedTask: (
    taskId: string,
  ) => Promise<LegacyTaskMigrationArchivedManifest | null>;
  saveInstructions: (
    botId: BotId,
    instructions: string | undefined,
  ) => Promise<boolean>;
  ensurePrimary: (botId: BotId) => Promise<void>;
  loadRegistry: () => Promise<void>;
  readPrimaryChatId: (botId: BotId) => string | null;
  readBot: (botId: BotId) => Promise<MigratedBotRead>;
  isBotActive: (botId: BotId) => boolean;
  readBotState: (botId: BotId) => Promise<MigratedBotState>;
  archiveWorkEntry: (
    options: {
      workspaceId: string;
      entryId: string;
      lockAfterArchive: boolean;
      admit: () => void | Promise<void>;
    },
    botId?: BotId,
  ) => Promise<unknown>;
}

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

export async function readLegacyTaskMigrationJournal(
  taskId: string,
  dir: string,
): Promise<LegacyTaskMigrationJournalState> {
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

  const taskRow = async (
    taskId: string,
  ): Promise<'present' | 'absent' | 'missing-registry' | 'unreadable'> => {
    try {
      return await deps.readTaskRowState(taskId);
    } catch {
      return 'unreadable';
    }
  };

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

  async function botsEnabled(): Promise<boolean> {
    return deps.refreshBotsEnabled
      ? await deps.refreshBotsEnabled()
      : deps.isBotsEnabled();
  }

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

  async function requireActive(
    taskId: string,
    botId: BotId,
    step: LegacyTaskMigrationStep,
  ): Promise<LegacyTaskMigrationResult | null> {
    return await answerFor(taskId, await deps.readBotState(botId), step);
  }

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
    const terminal = async (
      reason: string,
    ): Promise<LegacyTaskMigrationResult> => {
      await rm(path(taskId), { force: true });
      return fail(reason);
    };
    const inactive = async (botId: BotId): Promise<LegacyTaskMigrationResult> =>
      (await requireActive(taskId, botId, step)) ?? fail('bot_inactive');
    try {
      if (!isBotTaskId(taskId)) return fail('not_a_task');
      let journal = await readJournal(taskId);
      if (journal === 'unreadable') return fail('journal_unreadable');
      if (request.mode === 'delivered') {
        if (journal === null) return { status: 'delivered' };
        if (journal.botId !== request.botId || journal.phase !== 'archiving')
          return fail('journal_changed');
        const row = await taskRow(taskId);
        if (row === 'unreadable') return { status: 'pending', step };
        if (row !== 'absent') return fail('journal_changed');
        await rm(path(taskId), { force: true });
        return { status: 'delivered' };
      }
      const unwritten = journal === null;
      if (journal === null) {
        if (request.mode === 'resume') return fail('journal_changed');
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
          const created = await deps.createBot(fields);
          if (!created.ok) {
            if (!isDefiniteCreateRefusal(created.reason))
              return { status: 'pending', step };
            return await terminal(created.reason);
          }
          made = created.bot.botId;
          journal = await write({ ...journal, botId: made });
        }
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

function migratedBotState(record: BotRecord | 'unknown'): MigratedBotState {
  if (record === 'unknown') return 'unknown';
  if (record.deletedAt !== null) return 'retired';
  if (record.archive === undefined) return 'active';
  return record.archive.state === 'archived' ? 'retired' : 'archiving';
}

export async function readMigratedBotState(
  registry: MigrationRegistry,
  botId: BotId,
): Promise<MigratedBotState> {
  return migratedBotState(await readMigratedBot(registry, botId));
}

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
        if (isBotProvisionable(options.botsCore.store, record.botId)) {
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
