import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { BotMemoryTurn } from '../canopy-runtime/core-memory-adapter';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getBotChatMemorySessionsFilePath } from '../lib/paths';
import {
  createBotChatMemorySessionStore,
  loggedCode,
  type BotChatMemorySessionStore,
} from '@canopy/core-runtime/node/bots/registry-store';

export interface BotChatMemorySession {
  tools: boolean;
  memoryOn: boolean;
}

const OFF: BotChatMemorySession = { tools: false, memoryOn: false };

export function harnessRegistersBotMemoryTools(
  executionHarness: string | undefined,
): boolean {
  return executionHarness === 'claude' || executionHarness === 'codex';
}

interface BotChatRecord {
  projectId: string;
  session: BotChatMemorySession;
  sessionCaptured: boolean;
  executionHarness?: string;
  providerSessionId?: string;
  localPersonTurn: symbol | false;
}

const chats = new Map<string, BotChatRecord>();

let store: BotChatMemorySessionStore | null = null;
function sessionStore(): BotChatMemorySessionStore {
  return (store ??= createBotChatMemorySessionStore({
    filePath: getBotChatMemorySessionsFilePath,
    log: (message, code): void => logMainProcessWarn(`[bots] ${message}`, code),
  }));
}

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
        loggedCode(error),
      );
    });
  pendingWrites.set(chatId, next);
  return next.then(() => {
    if (pendingWrites.get(chatId) === next) pendingWrites.delete(chatId);
  });
}

export function captureBotChatMemorySession(options: {
  projectId: string;
  chatId: string;
  startsNewSession: boolean;
  experimentOn: boolean;
  memoryOn: boolean;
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
  void storeWrite(options.chatId, (sessions) =>
    sessions.remove(options.chatId),
  );
  return session;
}

export async function prepareBotChatMemorySession(options: {
  projectId: string;
  chatId: string;
  startsNewSession: boolean;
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

export function recordBotChatTurnOrigin(
  options: {
    projectId: string;
    chatId: string;
    localPersonTurn: boolean;
  },
  owner = Symbol(),
): void {
  if (!isBotProjectId(options.projectId)) return;
  const existing = chats.get(options.chatId);
  if (existing?.projectId === options.projectId) {
    chats.set(options.chatId, {
      ...existing,
      localPersonTurn: options.localPersonTurn ? owner : false,
    });
    return;
  }
  chats.set(options.chatId, {
    projectId: options.projectId,
    session: OFF,
    sessionCaptured: false,
    localPersonTurn: options.localPersonTurn ? owner : false,
  });
}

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

export function endBotChatTurn(
  options: {
    projectId: string;
    chatId: string;
  },
  owner?: symbol,
): void {
  if (!isBotProjectId(options.projectId)) return;
  const existing = chats.get(options.chatId);
  if (existing === undefined || !existing.localPersonTurn) return;
  if (
    existing.projectId !== options.projectId ||
    (owner !== undefined && existing.localPersonTurn !== owner)
  )
    return;
  chats.set(options.chatId, { ...existing, localPersonTurn: false });
}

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

export function isLocalPersonBotMemoryTurn(turn: BotMemoryTurn): boolean {
  const record = chats.get(turn.chatId);
  return (
    record !== undefined &&
    record.projectId === turn.projectId &&
    botIdForProjectId(turn.projectId) === turn.botId &&
    record.session.tools &&
    record.localPersonTurn !== false
  );
}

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
    record.localPersonTurn !== false
  );
}

export function botChatSessionHasMemoryTools(options: {
  projectId: string;
  chatId: string;
}): boolean {
  const record = chats.get(options.chatId);
  return record?.projectId === options.projectId && record.session.tools;
}

export function botChatTurnGetsMemoryBlock(options: {
  projectId: string;
  chatId: string;
}): boolean {
  const record = chats.get(options.chatId);
  return (
    record?.projectId === options.projectId &&
    record.session.tools &&
    record.localPersonTurn !== false
  );
}

interface BotTerminalInputWindow {
  projectId: string;
  wroteInput: boolean;
  otherInput: boolean;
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

export function forgetBotTerminalInput(options: {
  projectId: string;
  chatId: string;
}): void {
  if (terminalInputs.get(options.chatId)?.projectId === options.projectId)
    terminalInputs.delete(options.chatId);
}
