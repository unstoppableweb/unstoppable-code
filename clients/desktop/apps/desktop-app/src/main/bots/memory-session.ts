import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { BotMemoryTurn } from '../canopy-runtime/core-memory-adapter';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getBotChatMemorySessionsFilePath } from '../lib/paths';
import {
  createBotChatMemorySessionStore,
  type BotChatMemorySessionStore,
} from '@canopy/core-runtime/node/bots/registry-store';

/**
 * What a Bot chat's provider session started with (BOTS-25 phase 02c). The
 * memory tools, the memory paragraph and the memory block belong to a
 * session that started while the `bots` experiment was on, and the session
 * keeps them for its life: turning the experiment on later needs a new
 * session, and a resumed session keeps the prompt it started with, also
 * after an app restart. Only a harness that registers the memory tools gets
 * any of them.
 */
export interface BotChatMemorySession {
  /** The session started with SaveMemory, SearchMemory and ReadMemory. */
  tools: boolean;
  /** Local memory was on when the session started (picks the prompt text). */
  memoryOn: boolean;
}

const OFF: BotChatMemorySession = { tools: false, memoryOn: false };

/**
 * Whether a session on this execution harness registers SaveMemory,
 * SearchMemory and ReadMemory. Only the Claude provider (Ollama included,
 * it runs on the Claude harness) and the Codex provider register them;
 * Copilot, OpenCode, Cursor, Google and any unknown harness do not, so a
 * Bot chat on one of those gets no memory paragraph, block or tools.
 */
export function harnessRegistersBotMemoryTools(
  executionHarness: string | undefined,
): boolean {
  return executionHarness === 'claude' || executionHarness === 'codex';
}

interface BotChatRecord {
  projectId: string;
  session: BotChatMemorySession;
  /**
   * This process captured or restored the session record. A record made
   * only by a turn origin (the first dispatch after an app restart) has not.
   */
  sessionCaptured: boolean;
  /** The execution harness the session started on, when it has memory. */
  executionHarness?: string;
  /** The provider session (Claude session or Codex thread), once known. */
  providerSessionId?: string;
  /**
   * The person at this computer started the chat's current turn and every
   * input steered into it since; false once the turn ends.
   */
  localPersonTurn: boolean;
}

/**
 * Held in Electron main. A session that has the memory tools is also stored
 * once its provider session ID is known, so the same session resumed after
 * an app restart keeps them (R7-D02). Turn origins are never stored.
 */
const chats = new Map<string, BotChatRecord>();

let store: BotChatMemorySessionStore | null = null;
function sessionStore(): BotChatMemorySessionStore {
  return (store ??= createBotChatMemorySessionStore({
    filePath: getBotChatMemorySessionsFilePath,
    log: (message, error): void =>
      logMainProcessWarn(`[bots] ${message}`, error),
  }));
}

/** Stored-record writes this process started, per chat, in order. */
const pendingWrites = new Map<string, Promise<void>>();
function storeWrite(
  chatId: string,
  write: (sessions: BotChatMemorySessionStore) => Promise<void>,
): Promise<void> {
  const previous = pendingWrites.get(chatId) ?? Promise.resolve();
  const next = previous
    .then(() => write(sessionStore()))
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[bots] Could not store a Bot chat memory session',
        error,
      );
    });
  pendingWrites.set(chatId, next);
  return next.then(() => {
    if (pendingWrites.get(chatId) === next) pendingWrites.delete(chatId);
  });
}

/**
 * The session's memory capture for one dispatch. A new provider session
 * records what it starts with and replaces any stored record; a live or
 * restored session keeps its record, and a resumed session with none gets
 * none. The dispatch's execution harness must register the memory tools,
 * and a session keeps them only on the harness it started on: otherwise
 * the record turns off for the rest of the session (fail closed). The chat
 * service calls `prepareBotChatMemorySession`, which first restores a
 * stored record after an app restart.
 */
export function captureBotChatMemorySession(options: {
  projectId: string;
  chatId: string;
  startsNewSession: boolean;
  experimentOn: boolean;
  memoryOn: boolean;
  /** The dispatch's authoritative execution harness. */
  executionHarness: string | undefined;
}): BotChatMemorySession {
  if (!isBotProjectId(options.projectId)) return OFF;
  const existing = chats.get(options.chatId);
  const harnessHasTools = harnessRegistersBotMemoryTools(
    options.executionHarness,
  );
  if (!options.startsNewSession) {
    if (existing?.projectId !== options.projectId) return OFF;
    if (
      existing.session.tools &&
      (!harnessHasTools ||
        existing.executionHarness !== options.executionHarness)
    ) {
      chats.set(options.chatId, {
        projectId: existing.projectId,
        session: OFF,
        sessionCaptured: true,
        localPersonTurn: existing.localPersonTurn,
      });
      void storeWrite(options.chatId, (sessions) =>
        sessions.remove(options.chatId),
      );
      return OFF;
    }
    return existing.session;
  }
  const session: BotChatMemorySession =
    options.experimentOn && harnessHasTools
      ? { tools: true, memoryOn: options.memoryOn }
      : OFF;
  chats.set(options.chatId, {
    projectId: options.projectId,
    session,
    sessionCaptured: true,
    ...(session.tools ? { executionHarness: options.executionHarness } : {}),
    localPersonTurn: existing?.localPersonTurn ?? false,
  });
  // The new provider session replaces the old one's stored record; it is
  // stored again once its own provider session ID is known.
  void storeWrite(options.chatId, (sessions) =>
    sessions.remove(options.chatId),
  );
  return session;
}

/**
 * Restores a resumed session's stored record when this process has none
 * (after an app restart), then captures the dispatch's memory session and
 * waits for the record's stored state to settle. A stored record comes back
 * only for the same Bot chat and provider session, while the `bots`
 * experiment is on, on the harness the session started on, and only when
 * that harness registers the memory tools; otherwise the session stays off
 * for its life and the stored record is removed. Turn origins are never
 * restored: each turn records its own.
 */
export async function prepareBotChatMemorySession(options: {
  projectId: string;
  chatId: string;
  startsNewSession: boolean;
  /** The provider session the dispatch resumes, when it resumes one. */
  sdkSessionId: string | undefined;
  experimentOn: boolean;
  memoryOn: boolean;
  executionHarness: string | undefined;
}): Promise<BotChatMemorySession> {
  if (!isBotProjectId(options.projectId)) return OFF;
  const restorable = (): boolean => {
    const existing = chats.get(options.chatId);
    return (
      !options.startsNewSession &&
      options.sdkSessionId !== undefined &&
      !(existing?.projectId === options.projectId && existing.sessionCaptured)
    );
  };
  if (restorable()) {
    await pendingWrites.get(options.chatId);
    const stored = await sessionStore().read(options.chatId);
    // Another dispatch of this chat may have captured a record meanwhile.
    if (restorable()) {
      const existing = chats.get(options.chatId);
      const restored =
        stored !== undefined &&
        stored.projectId === options.projectId &&
        stored.providerSessionId === options.sdkSessionId &&
        options.experimentOn &&
        harnessRegistersBotMemoryTools(options.executionHarness) &&
        stored.executionHarness === options.executionHarness;
      chats.set(options.chatId, {
        projectId: options.projectId,
        session:
          restored && stored !== undefined
            ? { tools: true, memoryOn: stored.memoryOn }
            : OFF,
        sessionCaptured: true,
        ...(restored && stored !== undefined
          ? {
              executionHarness: stored.executionHarness,
              providerSessionId: stored.providerSessionId,
            }
          : {}),
        localPersonTurn:
          existing?.projectId === options.projectId
            ? existing.localPersonTurn
            : false,
      });
      if (!restored && stored !== undefined)
        void storeWrite(options.chatId, (sessions) =>
          sessions.remove(options.chatId),
        );
    }
  }
  const session = captureBotChatMemorySession(options);
  await pendingWrites.get(options.chatId);
  return session;
}

/**
 * The provider reported the chat's provider session ID (its `system/init`
 * event). A session that has the memory tools is stored under that ID, so
 * the same session resumed after an app restart keeps them. Resolves once
 * the record is stored (a failed write is logged, never thrown).
 */
export async function bindBotChatMemorySession(options: {
  projectId: string;
  chatId: string;
  providerSessionId: string;
}): Promise<void> {
  if (!isBotProjectId(options.projectId)) return;
  const existing = chats.get(options.chatId);
  if (
    existing?.projectId !== options.projectId ||
    !existing.sessionCaptured ||
    !existing.session.tools ||
    existing.providerSessionId === options.providerSessionId
  )
    return;
  const executionHarness = existing.executionHarness;
  if (executionHarness !== 'claude' && executionHarness !== 'codex') return;
  chats.set(options.chatId, {
    ...existing,
    providerSessionId: options.providerSessionId,
  });
  const memoryOn = existing.session.memoryOn;
  await storeWrite(options.chatId, (sessions) =>
    sessions.put({
      chatId: options.chatId,
      projectId: options.projectId,
      providerSessionId: options.providerSessionId,
      memoryOn,
      executionHarness,
    }),
  );
}

/**
 * Records who started the chat's current turn. Only a message typed in this
 * computer's window counts as the person's; every other dispatch (Portal,
 * paired viewer, bridge, agent send, automation, hook, watcher, delegate)
 * records false. The latest dispatch wins.
 */
export function recordBotChatTurnOrigin(options: {
  projectId: string;
  chatId: string;
  localPersonTurn: boolean;
}): void {
  if (!isBotProjectId(options.projectId)) return;
  const existing = chats.get(options.chatId);
  if (existing?.projectId === options.projectId) {
    chats.set(options.chatId, {
      ...existing,
      localPersonTurn: options.localPersonTurn,
    });
    return;
  }
  chats.set(options.chatId, {
    projectId: options.projectId,
    session: OFF,
    sessionCaptured: false,
    localPersonTurn: options.localPersonTurn,
  });
}

/**
 * One input into a Bot chat, as the chat send request carries it: who sent
 * it and where it came from. The origin is `desktop` or `portal` when the
 * input went through the chat input ledger, and absent on a direct dispatch.
 */
export interface BotChatInput {
  projectId: string;
  chatId: string;
  userMessageId: string;
  agentSent?: unknown;
  agentSenderProvenance?: unknown;
  watcherFired?: unknown;
  watcherDeliveryId?: unknown;
  asyncQuestionId?: unknown;
  managedDelegationDeliveryId?: unknown;
  automationName?: unknown;
  initiationSource?: unknown;
  origin?: unknown;
  remoteInput?: unknown;
}

/**
 * Whether the person at this computer typed this input in a local app
 * window (R8-D02): the chat IPC marked it, and nothing says an agent, a
 * watcher, an answer, a delegate, an automation or the Portal sent it.
 * Anything unknown is not the person's.
 */
function isLocalPersonBotInput(input: BotChatInput): boolean {
  return (
    input.agentSent === undefined &&
    input.agentSenderProvenance === undefined &&
    input.watcherFired === undefined &&
    input.watcherDeliveryId === undefined &&
    input.asyncQuestionId === undefined &&
    input.managedDelegationDeliveryId === undefined &&
    input.automationName === undefined &&
    (input.initiationSource === undefined ||
      input.initiationSource === 'user') &&
    (input.origin === undefined || input.origin === 'desktop') &&
    // Another computer's input never takes this computer's mark, even when
    // it reuses a marked message id (CAN-8555).
    input.remoteInput === undefined &&
    isLocalPersonBotMessage(input)
  );
}

/** Records the origin of an input that starts a new turn in a Bot chat. */
export function recordBotChatDispatchOrigin(input: BotChatInput): void {
  recordBotChatTurnOrigin({
    projectId: input.projectId,
    chatId: input.chatId,
    localPersonTurn: isLocalPersonBotInput(input),
  });
}

/**
 * Records an input steered into the chat's running turn. The turn then
 * answers that input too, so it keeps Bot memory only while every input it
 * answers is the person's: a steered input never grants memory, and any
 * steered input that is not the person's (Portal, paired viewer, bridge,
 * agent, watcher, automation, delegate or unknown) withdraws it for the rest
 * of the turn. Runs before the provider receives the input.
 */
export function recordBotChatSteeredInput(input: BotChatInput): void {
  recordBotChatSteeredOrigin({
    projectId: input.projectId,
    chatId: input.chatId,
    localPersonInput: isLocalPersonBotInput(input),
  });
}

/**
 * The same rule for an input whose origin is already decided (terminal
 * mode): a steered input never grants memory, and one that is not the
 * person's withdraws it for the rest of the turn.
 */
export function recordBotChatSteeredOrigin(options: {
  projectId: string;
  chatId: string;
  localPersonInput: boolean;
}): void {
  if (!isBotProjectId(options.projectId)) return;
  if (options.localPersonInput) return;
  const existing = chats.get(options.chatId);
  if (existing === undefined || !existing.localPersonTurn) return;
  chats.set(options.chatId, { ...existing, localPersonTurn: false });
}

/**
 * The chat's turn ended: its admission ends with it. The next turn records
 * its own origin when it is dispatched.
 */
export function endBotChatTurn(options: {
  projectId: string;
  chatId: string;
}): void {
  if (!isBotProjectId(options.projectId)) return;
  const existing = chats.get(options.chatId);
  if (existing === undefined || !existing.localPersonTurn) return;
  chats.set(options.chatId, { ...existing, localPersonTurn: false });
}

/**
 * Message IDs the person at this computer typed into a Bot chat in a local
 * app window. The chat IPC marks one before the send enters the chat queue;
 * the App Advisor chat service reads the mark when the message is
 * dispatched. Held in Electron main only and bounded; a message without a
 * mark (Portal, paired viewer, bridge, agent send, automation, hook,
 * watcher, delegate, or a queued send after a restart) is not the person's.
 */
const localPersonMessages = new Map<string, true>();
const LOCAL_PERSON_MESSAGE_LIMIT = 512;

const messageKey = (chatId: string, userMessageId: string): string =>
  `${chatId}\u0000${userMessageId}`;

export function markLocalPersonBotMessage(options: {
  projectId: string;
  chatId: string;
  userMessageId: string;
}): void {
  if (!isBotProjectId(options.projectId)) return;
  const key = messageKey(options.chatId, options.userMessageId);
  localPersonMessages.delete(key);
  localPersonMessages.set(key, true);
  while (localPersonMessages.size > LOCAL_PERSON_MESSAGE_LIMIT) {
    const oldest = localPersonMessages.keys().next().value;
    if (oldest === undefined) break;
    localPersonMessages.delete(oldest);
  }
}

export function isLocalPersonBotMessage(options: {
  chatId: string;
  userMessageId: string;
}): boolean {
  return localPersonMessages.has(
    messageKey(options.chatId, options.userMessageId),
  );
}

/**
 * The desktop memory host's turn-origin answer (R8-D02): true only for the
 * Bot's own chat, in a session that started with the memory tools, on a
 * turn the person at this computer started.
 */
export function isLocalPersonBotMemoryTurn(turn: BotMemoryTurn): boolean {
  const record = chats.get(turn.chatId);
  return (
    record !== undefined &&
    record.projectId === turn.projectId &&
    botIdForProjectId(turn.projectId) === turn.botId &&
    record.session.tools &&
    record.localPersonTurn
  );
}

/**
 * Whether the chat's running turn answers only input the person at this
 * computer typed in a local app window into this Bot's own chat (R8-D02's
 * turn origin, without the memory-tools condition). CAN-8696 saves an
 * instructions change directly only on such a turn. A turn started or
 * steered by anything else, or a chat with no recorded turn, is not.
 */
export function isLocalPersonBotChatTurn(turn: {
  botId: string;
  projectId: string;
  chatId: string;
}): boolean {
  const record = chats.get(turn.chatId);
  return (
    record !== undefined &&
    record.projectId === turn.projectId &&
    botIdForProjectId(turn.projectId) === turn.botId &&
    record.localPersonTurn
  );
}

/** Whether the chat's current session started with the memory tools. */
export function botChatSessionHasMemoryTools(options: {
  projectId: string;
  chatId: string;
}): boolean {
  const record = chats.get(options.chatId);
  return record?.projectId === options.projectId && record.session.tools;
}

/**
 * Whether this turn's prompt may carry the Bot memory block: the same rule
 * as the memory tools (R8-D02), a session that started with them on a turn
 * the person at this computer started. A Portal, paired-viewer, bridge,
 * agent, watcher, automation or delegate turn gets no block.
 */
export function botChatTurnGetsMemoryBlock(options: {
  projectId: string;
  chatId: string;
}): boolean {
  const record = chats.get(options.chatId);
  return (
    record?.projectId === options.projectId &&
    record.session.tools &&
    record.localPersonTurn
  );
}

/**
 * What was typed into a Bot chat's Claude Code terminal since its last
 * submitted prompt (CAN-7385). In terminal mode a prompt reaches the CLI as
 * raw terminal input, so main cannot read who sent it from the prompt: it
 * keeps who wrote the input instead. Held in Electron main only and bounded.
 */
interface BotTerminalInputWindow {
  projectId: string;
  /** Some input was written since the last submitted prompt. */
  wroteInput: boolean;
  /** Some of that input did not come from the person at this computer. */
  otherInput: boolean;
  /**
   * The previous prompt had input that was not the person's. Input written
   * after its Enter but before main saw it submitted belongs to this prompt,
   * so this prompt is not the person's either.
   */
  carriedOtherInput: boolean;
}

const terminalInputs = new Map<string, BotTerminalInputWindow>();
const TERMINAL_INPUT_LIMIT = 512;

function setTerminalInput(
  chatId: string,
  inputs: BotTerminalInputWindow,
): void {
  terminalInputs.delete(chatId);
  terminalInputs.set(chatId, inputs);
  while (terminalInputs.size > TERMINAL_INPUT_LIMIT) {
    const oldest = terminalInputs.keys().next().value;
    if (oldest === undefined) break;
    terminalInputs.delete(oldest);
  }
}

/**
 * Records one write of input into a Bot chat's Claude Code terminal. Only
 * input typed in this computer's own app window (the main window or the
 * Orchestrator window) counts as the person's; a Portal, paired-viewer or
 * bridge write, another window's write and a write main cannot place all
 * count against it. Runs before the input reaches the terminal.
 */
export function recordBotTerminalInput(options: {
  projectId: string;
  chatId: string;
  localPersonInput: boolean;
}): void {
  if (!isBotProjectId(options.projectId)) return;
  const existing = terminalInputs.get(options.chatId);
  const same = existing?.projectId === options.projectId ? existing : null;
  setTerminalInput(options.chatId, {
    projectId: options.projectId,
    wroteInput: true,
    otherInput: (same?.otherInput ?? false) || !options.localPersonInput,
    carriedOtherInput: same?.carriedOtherInput ?? false,
  });
}

/**
 * Whether the prompt the terminal just submitted is the person's (R8-D02 in
 * terminal mode), and starts the next prompt's record. It is the person's
 * only when it carries no main-retained input marker (an agent send, an
 * automation, a hook, a watcher or a delegate) and
 * every input written for it came from this computer's own app window.
 * A prompt with no recorded input (after a restart, or typed before main
 * saw it) is not the person's. A deferred-tools reload continuation is main's
 * own prompt and is never taken here, so the record carries over the reload.
 */
export function takeBotTerminalPromptOrigin(options: {
  projectId: string;
  chatId: string;
  carriesInputMarker: boolean;
}): boolean {
  if (!isBotProjectId(options.projectId)) return false;
  const existing = terminalInputs.get(options.chatId);
  const same = existing?.projectId === options.projectId ? existing : null;
  setTerminalInput(options.chatId, {
    projectId: options.projectId,
    wroteInput: false,
    otherInput: false,
    carriedOtherInput: same?.otherInput ?? false,
  });
  return (
    !options.carriesInputMarker &&
    same !== null &&
    same.wroteInput &&
    !same.otherInput &&
    !same.carriedOtherInput
  );
}

/** The chat's terminal ended: what was typed into it goes with it. */
export function forgetBotTerminalInput(options: {
  projectId: string;
  chatId: string;
}): void {
  if (terminalInputs.get(options.chatId)?.projectId === options.projectId)
    terminalInputs.delete(options.chatId);
}
