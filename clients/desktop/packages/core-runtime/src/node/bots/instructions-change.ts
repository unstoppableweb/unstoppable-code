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

export type BotInstructionsChangeFailure =
  | 'text_not_found'
  | 'text_ambiguous'
  | 'too_long'
  | 'changed'
  | 'unknown_change'
  | 'unknown_bot'
  | 'idempotency_conflict';

export class BotInstructionsChangeError extends Error {
  constructor(
    readonly reason: BotInstructionsChangeFailure,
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
  return before === '' || before.endsWith('\n')
    ? `${before}${after.replace(/^(?:[ \t]*\n)+/, '')}`
    : `${before}${after}`;
}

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

export interface BotInstructionsChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface BotInstructionsChatChanges {
  save(input: {
    chat: BotInstructionsChat;
    botId: BotId;
    edit: BotInstructionsEdit;
    requestKey?: string;
    beforeWrite: () => void | Promise<void>;
  }): Promise<{ changeId: string }>;
  undo(input: {
    chat: BotInstructionsChat;
    botId: BotId;
    changeId: string;
    requestKey?: string;
    beforeWrite: () => void | Promise<void>;
  }): Promise<void>;
}

const MAX_CHANGES = 50;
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

type RequestMemo<T> = Map<string, { fingerprint: string; result: Promise<T> }>;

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

export function createBotInstructionsChatChanges(dependencies: {
  io: BotInstructionsIo;
  isBotLive: (botId: BotId) => Promise<boolean>;
}): BotInstructionsChatChanges {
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
        const changeId = `bot_instructions_change_${randomUUID()}`;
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
