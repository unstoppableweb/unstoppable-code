import { createHash, randomUUID } from 'node:crypto';
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  type BotInstructionsEdit,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { OrchestratorInstructionsConflictError } from '@canopy/protocol/remote-control/shell';
import { UnsupportedInstructionLayoutError } from '../workspace/instruction-files';
import {
  BotHomeUnavailableError,
  BotInstructionsConflictError,
} from './bot-home';

/**
 * Changes to a Bot's instructions asked for in chat (CAN-8696). An edit is
 * applied to the text as it is when it is saved, through the same revision
 * check as the Bot settings editor (CAN-7410), so neither side silently
 * overwrites the other.
 */

export type BotInstructionsChangeFailure =
  /** The text to replace or remove isn't in the instructions. */
  | 'text_not_found'
  /** The text to replace or remove appears more than once. */
  | 'text_ambiguous'
  /** The result would pass the instructions limit. */
  | 'too_long'
  /** The instructions changed meanwhile, or can't be edited as one text. */
  | 'changed'
  /** No saved change with that ID for this Bot and chat. */
  | 'unknown_change'
  /** The Bot was deleted, or Bots are off. */
  | 'unknown_bot'
  /** The same tool call already asked for something else. */
  | 'idempotency_conflict';

export class BotInstructionsChangeError extends Error {
  constructor(
    readonly reason: BotInstructionsChangeFailure,
    /** For too_long: the length the change would have made. */
    readonly length?: number,
  ) {
    super(reason);
    this.name = 'BotInstructionsChangeError';
  }
}

export interface BotInstructionsLoadResponse {
  readonly content: string;
  readonly revision: string;
}

export interface BotInstructionsSaveRequest {
  readonly content: string;
  readonly revision: string;
}

/** The Bot instructions I/O the settings editor uses. */
export interface BotInstructionsIo {
  read(botId: BotId): Promise<BotInstructionsLoadResponse>;
  save(botId: BotId, request: BotInstructionsSaveRequest): Promise<string>;
}

function onlyIndexOf(content: string, find: string): number {
  const first = content.indexOf(find);
  if (first === -1) throw new BotInstructionsChangeError('text_not_found');
  if (content.indexOf(find, first + 1) !== -1)
    throw new BotInstructionsChangeError('text_ambiguous');
  return first;
}

/** The instructions after `edit`; pure. */
export function applyBotInstructionsEdit(
  content: string,
  edit: BotInstructionsEdit,
): string {
  if (edit.op === 'append') {
    const base = content.trimEnd();
    const text = edit.text.trim();
    return base === '' ? `${text}\n` : `${base}\n\n${text}\n`;
  }
  const at = onlyIndexOf(content, edit.find);
  const before = content.slice(0, at);
  const after = content.slice(at + edit.find.length);
  if (edit.op === 'replace') return `${before}${edit.replaceWith}${after}`;
  // A removed line or paragraph leaves no run of blank lines behind it.
  return before === '' || before.endsWith('\n')
    ? `${before}${after.replace(/^(?:[ \t]*\n)+/, '')}`
    : `${before}${after}`;
}

/**
 * What a save is about to write, by content digest: kept before the write so
 * an accept interrupted after it can tell whether its save landed without
 * re-reading the edit against text that may already hold it.
 */
export interface BotInstructionsWritePlan {
  beforeSha256: string;
  afterSha256: string;
}

export function botInstructionsWritePlan(
  before: string,
  after: string,
): BotInstructionsWritePlan {
  return { beforeSha256: sha256(before), afterSha256: sha256(after) };
}

function isConflict(error: unknown): boolean {
  return (
    error instanceof BotInstructionsConflictError ||
    error instanceof OrchestratorInstructionsConflictError ||
    (error instanceof Error &&
      (error.name === 'InstructionsChangedError' ||
        error.constructor?.name === 'InstructionsChangedError'))
  );
}

/**
 * Saves `next(current)` against the revision just read. A save that lost a
 * race with another writer reads again once; a second loss, or a layout the
 * editor can't save (AGENTS.md and CLAUDE.md differ), is `changed`.
 * `beforeWrite` re-checks the caller's admission just before each write and
 * gets the text it is about to replace and write.
 */
async function saveAgainstCurrent(
  io: BotInstructionsIo,
  botId: BotId,
  next: (current: BotInstructionsLoadResponse) => string | null,
  beforeWrite: (planned: {
    before: string;
    after: string;
  }) => void | Promise<void>,
): Promise<{ before: string; after: string }> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await io.read(botId);
    const content = next(current);
    if (content === null)
      return { before: current.content, after: current.content };
    if (content.length > BOT_INSTRUCTIONS_MAX_LENGTH)
      throw new BotInstructionsChangeError('too_long', content.length);
    await beforeWrite({ before: current.content, after: content });
    try {
      await io.save(botId, { content, revision: current.revision });
      return { before: current.content, after: content };
    } catch (error) {
      if (error instanceof UnsupportedInstructionLayoutError)
        throw new BotInstructionsChangeError('changed');
      if (!isConflict(error)) throw error;
      if (attempt > 0) throw new BotInstructionsChangeError('changed');
    }
  }
}

/**
 * Applies `edit` to the Bot's current instructions and saves them.
 * `beforeWrite` gets the plan of each write just before it, so the caller can
 * keep it. `interrupted` is the plan an earlier, interrupted attempt kept:
 * instructions that hold what it wrote are left as they are, instructions
 * that still hold what it read get the edit, and anything else is `changed`.
 * The edit is never matched against text that may already hold it, so a
 * replacement containing the text it replaces is not applied twice.
 */
export async function saveBotInstructionsEdit(
  io: BotInstructionsIo,
  botId: BotId,
  edit: BotInstructionsEdit,
  options: {
    beforeWrite?: (plan: BotInstructionsWritePlan) => void | Promise<void>;
    interrupted?: BotInstructionsWritePlan | null;
  } = {},
): Promise<{ before: string; after: string }> {
  const { beforeWrite, interrupted } = options;
  return saveAgainstCurrent(
    io,
    botId,
    (current) => {
      if (interrupted !== undefined && interrupted !== null) {
        const digest = sha256(current.content);
        if (digest === interrupted.afterSha256) return null;
        if (digest !== interrupted.beforeSha256)
          throw new BotInstructionsChangeError('changed');
      }
      return applyBotInstructionsEdit(current.content, edit);
    },
    async ({ before, after }) => {
      await beforeWrite?.(botInstructionsWritePlan(before, after));
    },
  ).catch(refuseForGood);
}

/**
 * Saves a new Bot's starting instructions (CAN-9969), left alone when they
 * are there already.
 */
export async function saveNewBotInstructions(
  io: BotInstructionsIo,
  botId: BotId,
  instructions: string,
): Promise<void> {
  await saveAgainstCurrent(
    io,
    botId,
    ({ content }) => (content === instructions ? null : instructions),
    () => undefined,
  ).catch(refuseForGood);
}

/**
 * CAN-9969: a Bot that is gone, or files the app can't edit, is a definite
 * refusal. Trying again can't get past it, so a card must not wait on it.
 */
function refuseForGood(error: unknown): never {
  if (error instanceof UnsupportedInstructionLayoutError)
    throw new BotInstructionsChangeError('changed');
  if (
    error instanceof BotHomeUnavailableError &&
    error.reason !== 'experiment_off'
  )
    throw new BotInstructionsChangeError(
      error.reason === 'not_contained' ? 'changed' : 'unknown_bot',
    );
  throw error;
}

/**
 * Puts back the instructions a change replaced (CAN-9953), only while they
 * still hold exactly what it saved; already restored ones are left alone.
 */
export async function restoreBotInstructions(
  io: BotInstructionsIo,
  botId: BotId,
  undo: { before: string; afterSha256: string },
): Promise<void> {
  await saveAgainstCurrent(
    io,
    botId,
    ({ content }) => {
      if (content === undo.before) return null;
      if (sha256(content) !== undo.afterSha256)
        throw new BotInstructionsChangeError('changed');
      return undo.before;
    },
    () => undefined,
  );
}

/** The calling chat, from the trusted host. */
export interface BotInstructionsChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface BotInstructionsChatChanges {
  /** Saves a change the person asked for; returns its ID for undo. */
  save(input: {
    chat: BotInstructionsChat;
    botId: BotId;
    edit: BotInstructionsEdit;
    requestKey?: string;
    beforeWrite: () => void | Promise<void>;
  }): Promise<{ changeId: string }>;
  /**
   * Restores the instructions from before a change this chat saved, only
   * while they still hold exactly what that change saved.
   */
  undo(input: {
    chat: BotInstructionsChat;
    botId: BotId;
    changeId: string;
    requestKey?: string;
    beforeWrite: () => void | Promise<void>;
  }): Promise<void>;
}

/** Undoable changes kept per process; an older one can't be undone. */
const MAX_CHANGES = 50;
/** Tool calls remembered so a retried call doesn't apply its edit twice. */
const MAX_REQUESTS = 200;

interface ChangeRecord {
  botId: BotId;
  chatKey: string;
  before: string;
  after: string;
  undone: boolean;
}

function chatKeyOf(chat: BotInstructionsChat): string {
  return `${chat.projectId}\0${chat.worktreeId}\0${chat.chatId}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

/** Tool calls already run, by chat and call: their fingerprint and outcome. */
type RequestMemo<T> = Map<string, { fingerprint: string; result: Promise<T> }>;

/** A retried tool call gets its first call's outcome, never a second write. */
function once<T>(
  memo: RequestMemo<T>,
  chat: BotInstructionsChat,
  requestKey: string | undefined,
  fingerprint: string,
  run: () => Promise<T>,
): Promise<T> {
  if (requestKey === undefined) return run();
  const key = sha256(`${chatKeyOf(chat)}\0${requestKey}`);
  const earlier = memo.get(key);
  if (earlier !== undefined)
    return earlier.fingerprint === fingerprint
      ? earlier.result
      : Promise.reject(new BotInstructionsChangeError('idempotency_conflict'));
  const result = run();
  remember(memo, key, { fingerprint, result }, MAX_REQUESTS);
  return result;
}

/**
 * Direct instructions changes and their undo (CAN-8696). Held in process
 * memory: undo is for the conversation at hand, and after a restart a
 * change is undone in Bot settings. Each tool call applies at most once.
 */
export function createBotInstructionsChatChanges(dependencies: {
  io: BotInstructionsIo;
  /** Whether the Bot is live and visible now; checked before each write. */
  isBotLive: (botId: BotId) => Promise<boolean>;
  newChangeId?: () => string;
}): BotInstructionsChatChanges {
  const newChangeId = dependencies.newChangeId ?? newBotInstructionsChangeId;
  /** A deleted Bot's home is never written again (it would be recreated). */
  const admitted =
    (botId: BotId, beforeWrite: () => void | Promise<void>) =>
    async (): Promise<void> => {
      if (!(await dependencies.isBotLive(botId)))
        throw new BotInstructionsChangeError('unknown_bot');
      await beforeWrite();
    };
  const changes = new Map<string, ChangeRecord>();
  const saves: RequestMemo<{ changeId: string }> = new Map();
  const undos: RequestMemo<void> = new Map();

  return {
    save({ chat, botId, edit, requestKey, beforeWrite }) {
      const fingerprint = sha256(
        stableStringify({ kind: 'save', botId, edit }) ?? '',
      );
      return once(saves, chat, requestKey, fingerprint, async () => {
        const saved = await saveBotInstructionsEdit(
          dependencies.io,
          botId,
          edit,
          { beforeWrite: admitted(botId, beforeWrite) },
        );
        const changeId = newChangeId();
        remember(
          changes,
          changeId,
          { botId, chatKey: chatKeyOf(chat), ...saved, undone: false },
          MAX_CHANGES,
        );
        return { changeId };
      });
    },

    undo({ chat, botId, changeId, requestKey, beforeWrite }) {
      const fingerprint = sha256(
        stableStringify({ kind: 'undo', botId, changeId }) ?? '',
      );
      return once(undos, chat, requestKey, fingerprint, async () => {
        const record = changes.get(changeId);
        if (
          record === undefined ||
          record.botId !== botId ||
          record.chatKey !== chatKeyOf(chat)
        )
          throw new BotInstructionsChangeError('unknown_change');
        if (record.undone) return;
        await saveAgainstCurrent(
          dependencies.io,
          botId,
          (current) => {
            // Anything else changed them since: undo would lose that edit.
            if (current.content !== record.after)
              throw new BotInstructionsChangeError('changed');
            return record.before;
          },
          admitted(botId, beforeWrite),
        );
        record.undone = true;
      });
    },
  };
}

export function newBotInstructionsChangeId(): string {
  return `bot_instructions_change_${randomUUID()}`;
}
