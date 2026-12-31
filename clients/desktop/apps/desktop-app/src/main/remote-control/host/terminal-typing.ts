import { createHash } from 'node:crypto';
import type { ClaudeTerminalChatTarget } from '../../terminal/daemon-claude-terminal-chat-record';
import { chatKey, noteKey } from '../../terminal/claude-terminal-keys';

export interface TerminalSubmission {
  readonly sessionKey: string;
  readonly sequence: number;
}

interface UnseenPrompt {
  readonly submission: TerminalSubmission;
  readonly digest: string | undefined;
  readonly ended: boolean;
}

interface ChatTyping {
  typedAt: number;
  usedAt: number;
  emptiedAt: number;
  command: string | null;
  unreported: boolean;
  unseen: readonly UnseenPrompt[];
  latestSubmission?: TerminalSubmission;
  ownWrite: boolean;
  enteredAt: number;
  compactingUntil: number;
}

const UNUSED: ChatTyping = {
  typedAt: 0,
  usedAt: 0,
  emptiedAt: 0,
  command: '',
  unreported: false,
  unseen: [],
  ownWrite: false,
  enteredAt: 0,
  compactingUntil: 0,
};

export type TerminalTypingMark = number;

const chats = new Map<string, ChatTyping>();
const CHAT_LIMIT = 512;
const UNSEEN_LIMIT = 8;
const submitted = new Set<string>();
const SUBMITTED_LIMIT = 2_048;

let clock = 0;

function digestOf(prompt: string | undefined): string | undefined {
  return prompt === undefined
    ? undefined
    : createHash('sha256').update(prompt).digest('hex');
}

function update(key: string, change: Partial<ChatTyping>): void {
  const next = { ...UNUSED, ...chats.get(key), ...change };
  chats.delete(key);
  chats.set(key, next);
  const oldest = chats.keys().next().value;
  if (chats.size > CHAT_LIMIT && oldest !== undefined) chats.delete(oldest);
}

export function announceTerminalWrite(
  chat: ClaudeTerminalChatTarget,
  own: boolean,
): void {
  const key = chatKey(chat);
  if ((chats.get(key)?.ownWrite ?? false) !== own)
    update(key, { ownWrite: own });
}

const INPUT =
  // eslint-disable-next-line no-control-regex
  /(\x1b\[<(?:3[2-9]|[4-9]\d|\d{3,});\d+;\d+[Mm]|\x1b\[M[^ -?][^][^]|\x1b\[[IO]|\x1b\[[\d;?>]*(?:[Rcnt]|\$y)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)|(\x1b\[<[\d;]+[Mm]|\x1b\[M[^]{3}|\x1b\[[\d;]*[ABCDFHPQSZ]|\x1bO[ABCDFHPQRS]|\x1b\[(?:[124-8]|1\d|2[0-4])(?:;\d+)?~|\x1b(?=\x1b|$)|\x03)|(\r)|(\x1b?[^\x1b\r\x03]+|\x1b?[^])/g;

const COMMAND = /^\/[\w:-]{0,63}$/;
const PASTE_START = '\x1b[200~';

const ENTER_SETTLE_MS = 2_000;
const COMPACT_LIMIT_MS = 5 * 60_000;

const mayCompact = (command: string): boolean =>
  command.length > 1 && '/compact'.startsWith(command);

export function noteTerminalTyping(
  chat: ClaudeTerminalChatTarget,
  data?: string,
): void {
  const key = chatKey(chat);
  if (chats.get(key)?.ownWrite) {
    if (data?.startsWith(PASTE_START)) update(key, { command: null });
    else if (data === '\x1b') update(key, { command: '' });
    return;
  }
  const parts: Iterable<readonly (string | undefined)[]> =
    data === undefined ? [[]] : data.matchAll(INPUT);
  for (const [, report, nonTextKey, enter, text] of parts) {
    if (report !== undefined) continue;
    clock += 1;
    const { command } = chats.get(key) ?? UNUSED;
    if (enter !== undefined)
      update(key, {
        enteredAt: Date.now(),
        ...(command !== null &&
          mayCompact(command) && {
            compactingUntil: Date.now() + COMPACT_LIMIT_MS,
          }),
      });
    if (nonTextKey !== undefined || (enter !== undefined && command === ''))
      update(key, { usedAt: clock });
    else if (enter !== undefined && command !== null)
      update(key, { usedAt: clock, emptiedAt: clock, command: '' });
    else {
      const typed =
        command === null || text === undefined ? null : command + text;
      update(key, {
        usedAt: clock,
        typedAt: clock,
        command: typed !== null && COMMAND.test(typed) ? typed : null,
      });
    }
  }
}

const PROMPT_MARKERS = /<!-- canopy-terminal-turn:([^\s<>]+) -->/g;

export function latestTerminalSubmission(
  chat: ClaudeTerminalChatTarget,
  sessionKey: string,
): TerminalSubmission | undefined {
  const latest = chats.get(chatKey(chat))?.latestSubmission;
  return latest?.sessionKey === sessionKey ? latest : undefined;
}

function nextSubmission(
  chat: ClaudeTerminalChatTarget,
  sessionKey: string,
): TerminalSubmission {
  const previous = latestTerminalSubmission(chat, sessionKey);
  return { sessionKey, sequence: (previous?.sequence ?? 0) + 1 };
}

export function notePendingTerminalPrompt(
  chat: ClaudeTerminalChatTarget,
  sessionKey: string,
  prompt: string | undefined,
): void {
  const key = chatKey(chat);
  const submission = nextSubmission(chat, sessionKey);
  const unseen = chats.get(key)?.unseen ?? [];
  const entry = { submission, digest: digestOf(prompt), ended: false };
  update(key, {
    latestSubmission: submission,
    unseen: [...unseen, entry].slice(-UNSEEN_LIMIT),
  });
}

export function noteTerminalPrompt(
  chat: ClaudeTerminalChatTarget,
  prompt: string | undefined,
  reported: boolean,
  sessionKey = '',
): void {
  const key = chatKey(chat);
  clock += 1;
  update(key, {
    emptiedAt: clock,
    command: '',
    unreported: !reported,
    compactingUntil: 0,
  });
  if (!reported) notePendingTerminalPrompt(chat, sessionKey, prompt);
  for (const [, encoded] of prompt?.matchAll(PROMPT_MARKERS) ?? []) {
    let inputId: string;
    try {
      inputId = decodeURIComponent(encoded);
    } catch {
      continue;
    }
    const submittedKey = noteKey(chat, inputId);
    submitted.delete(submittedKey);
    submitted.add(submittedKey);
    const oldest = submitted.values().next().value;
    if (submitted.size > SUBMITTED_LIMIT && oldest !== undefined)
      submitted.delete(oldest);
  }
}

export function noteTerminalTurnKnown(chat: ClaudeTerminalChatTarget): void {
  const key = chatKey(chat);
  if (chats.get(key)?.unreported) update(key, { unreported: false });
}

export function terminalSubmissionOf(
  chat: ClaudeTerminalChatTarget,
  sessionKey: string,
  prompt: string | undefined,
): TerminalSubmission {
  const digest = digestOf(prompt);
  const noted = chats
    .get(chatKey(chat))
    ?.unseen.find(
      (entry) =>
        entry.submission.sessionKey === sessionKey && entry.digest === digest,
    );
  return noted?.submission ?? nextSubmission(chat, sessionKey);
}

export function noteTerminalPromptSeen(
  chat: ClaudeTerminalChatTarget,
  sessionKey: string,
  prompt: string | undefined,
): TerminalSubmission {
  const key = chatKey(chat);
  const unseen = chats.get(key)?.unseen ?? [];
  const digest = digestOf(prompt);
  const at = unseen.findIndex(
    (entry) =>
      entry.submission.sessionKey === sessionKey && entry.digest === digest,
  );
  if (at >= 0) {
    update(key, { unseen: unseen.slice(at + 1) });
    return unseen[at].submission;
  }
  const submission = nextSubmission(chat, sessionKey);
  update(key, { latestSubmission: submission });
  return submission;
}

export function noteTerminalTurnEnded(chat: ClaudeTerminalChatTarget): void {
  const key = chatKey(chat);
  const unseen = chats.get(key)?.unseen ?? [];
  if (unseen.some(({ ended }) => !ended))
    update(key, {
      unseen: unseen.map((entry) => ({ ...entry, ended: true })),
    });
}

export function terminalPromptUnseen(chat: ClaudeTerminalChatTarget): boolean {
  return chats.get(chatKey(chat))?.unseen.some(({ ended }) => !ended) === true;
}

export function noteTerminalCompacted(chat: ClaudeTerminalChatTarget): void {
  const key = chatKey(chat);
  if (chats.get(key)?.compactingUntil) update(key, { compactingUntil: 0 });
}

export function noteTerminalIdle(chat: ClaudeTerminalChatTarget): void {
  if (terminalMayBeWorking(chat))
    update(chatKey(chat), {
      unreported: false,
      enteredAt: 0,
      compactingUntil: 0,
    });
}

export function forgetTerminalTyping(chat: ClaudeTerminalChatTarget): void {
  const key = chatKey(chat);
  if (!chats.has(key)) return;
  clock += 1;
  update(key, {
    emptiedAt: clock,
    command: '',
    unreported: false,
    unseen: [],
    latestSubmission: undefined,
    ownWrite: false,
    enteredAt: 0,
    compactingUntil: 0,
  });
}

export function terminalTypingMark(): TerminalTypingMark {
  return clock;
}

export function terminalUsedSince(
  chat: ClaudeTerminalChatTarget,
  mark: TerminalTypingMark,
): boolean {
  const state = chats.get(chatKey(chat));
  return state !== undefined && Math.max(state.usedAt, state.emptiedAt) > mark;
}

export function terminalHoldsTyping(
  chat: ClaudeTerminalChatTarget,
  mark: TerminalTypingMark,
): boolean {
  const state = chats.get(chatKey(chat));
  return state !== undefined && state.typedAt > Math.max(mark, state.emptiedAt);
}

export function terminalTurnUnreported(
  chat: ClaudeTerminalChatTarget,
): boolean {
  return chats.get(chatKey(chat))?.unreported === true;
}

export function terminalMayBeWorking(chat: ClaudeTerminalChatTarget): boolean {
  const state = chats.get(chatKey(chat));
  if (!state) return false;
  const now = Date.now();
  return (
    state.unreported ||
    now < state.enteredAt + ENTER_SETTLE_MS ||
    now < state.compactingUntil
  );
}

export function wasTerminalInputSubmitted(
  chat: ClaudeTerminalChatTarget,
  inputId: string,
): boolean {
  return submitted.has(noteKey(chat, inputId));
}

export function resetTerminalTypingForTests(): void {
  chats.clear();
  submitted.clear();
}
