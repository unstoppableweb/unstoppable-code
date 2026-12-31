import type { ClaudeTerminalChatTarget } from '../../terminal/daemon-claude-terminal-chat-record';
import { chatKey } from '../../terminal/claude-terminal-keys';
import { randomUUID } from 'node:crypto';
import {
  forgetTerminalTyping,
  noteTerminalTyping,
  resetTerminalTypingForTests,
} from './terminal-typing';

export type TerminalLaunchPromptOrigin = 'remote' | 'local' | 'main';

interface TerminalInputWindow {
  wroteInput: boolean;
  remoteInput: boolean;
  carriedRemote: boolean;
  launch?: TerminalLaunchPromptOrigin;
}

const windows = new Map<string, TerminalInputWindow>();
const evictable = new Set<string>();
const WINDOW_LIMIT = 512;

const remotePending = new Map<string, number>();

const remoteSaved = new Map<string, number>();

let lastOrder = 0;

const UNKNOWN_ORDER = 0;

const submissions = new Map<string, { key: string; order: number }>();
const SUBMISSION_LIMIT = 512;
const SUBMISSION_KEY = '__mainPromptSubmission';

export function nextTerminalPromptOrder(): number {
  lastOrder += 1;
  return lastOrder;
}

export function withTerminalPromptSubmission(
  chat: ClaudeTerminalChatTarget,
  order: number,
  payload: object,
): object {
  const key = chatKey(chat);
  const token = randomUUID();
  submissions.set(token, { key, order });
  for (const oldest of submissions.keys()) {
    if (submissions.size <= SUBMISSION_LIMIT) break;
    submissions.delete(oldest);
  }
  return { ...payload, [SUBMISSION_KEY]: token };
}

export function terminalPromptOrderOf(
  chat: ClaudeTerminalChatTarget,
  hookPayload: unknown,
): number {
  if (typeof hookPayload !== 'object' || hookPayload === null)
    return UNKNOWN_ORDER;
  const token: unknown = Reflect.get(hookPayload, SUBMISSION_KEY);
  const submission =
    typeof token === 'string' ? submissions.get(token) : undefined;
  return submission?.key === chatKey(chat) ? submission.order : UNKNOWN_ORDER;
}

export function withoutTerminalPromptSubmission(payload: unknown): unknown {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload) ||
    !(SUBMISSION_KEY in payload)
  )
    return payload;
  return Object.fromEntries(
    Object.entries(payload).filter(([name]) => name !== SUBMISSION_KEY),
  );
}

function holdRemote(key: string, order: number): void {
  remotePending.set(
    key,
    Math.max(remotePending.get(key) ?? UNKNOWN_ORDER, order),
  );
}

function setWindow(key: string, next: TerminalInputWindow): void {
  windows.set(key, next);
  evictable.delete(key);
  if (next.remoteInput || next.carriedRemote || next.launch === 'remote')
    return;
  evictable.add(key);
  if (evictable.size > WINDOW_LIMIT) {
    const oldest = evictable.values().next().value;
    if (oldest !== undefined) deleteWindow(oldest);
  }
}

function deleteWindow(key: string): void {
  windows.delete(key);
  evictable.delete(key);
}

function emptyWindow(): TerminalInputWindow {
  return { wroteInput: false, remoteInput: false, carriedRemote: false };
}

export function recordTerminalInput(
  chat: ClaudeTerminalChatTarget,
  remote: boolean,
  data?: string,
): void {
  const key = chatKey(chat);
  const existing = windows.get(key) ?? emptyWindow();
  setWindow(key, {
    ...existing,
    wroteInput: true,
    remoteInput: existing.remoteInput || remote,
  });
  noteTerminalTyping(chat, data);
}

export function takeTerminalPromptOrigin(
  chat: ClaudeTerminalChatTarget,
  consume: boolean,
): 'none' | 'main' | 'local' | 'remote' {
  if (!chat.projectId || !chat.worktreeId || !chat.chatId) return 'remote';
  const key = chatKey(chat);
  const existing = windows.get(key);
  if (consume)
    setWindow(key, {
      ...emptyWindow(),
      carriedRemote: existing?.remoteInput ?? false,
    });
  else if (existing?.launch !== undefined)
    setWindow(key, withoutLaunch(existing));
  if (
    existing?.remoteInput ||
    existing?.carriedRemote ||
    existing?.launch === 'remote'
  ) {
    holdRemote(key, lastOrder);
    return 'remote';
  }
  if (existing?.wroteInput || existing?.launch === 'local') return 'local';
  if (existing?.launch === 'main') return 'main';
  if (consume && existing) holdRemote(key, lastOrder);
  return 'none';
}

export function recordTerminalLaunchPrompt(
  chat: ClaudeTerminalChatTarget,
  origin: TerminalLaunchPromptOrigin,
): void {
  const key = chatKey(chat);
  setWindow(key, {
    ...(windows.get(key) ?? emptyWindow()),
    launch: origin,
  });
}

function withoutLaunch(window: TerminalInputWindow): TerminalInputWindow {
  return {
    wroteInput: window.wroteInput,
    remoteInput: window.remoteInput,
    carriedRemote: window.carriedRemote,
  };
}

export function discardTerminalLaunchPrompt(
  chat: ClaudeTerminalChatTarget,
  origin: TerminalLaunchPromptOrigin,
): void {
  const key = chatKey(chat);
  const existing = windows.get(key);
  if (existing?.launch !== origin) return;
  if (existing.wroteInput || existing.carriedRemote)
    setWindow(key, withoutLaunch(existing));
  else deleteWindow(key);
}

export function forgetTerminalInput(chat: ClaudeTerminalChatTarget): void {
  const key = chatKey(chat);
  deleteWindow(key);
  remotePending.delete(key);
  remoteSaved.delete(key);
  for (const [token, submission] of Array.from(submissions))
    if (submission.key === key) submissions.delete(token);
  forgetTerminalTyping(chat);
}

export function noteTerminalPromptCommit(
  chat: ClaudeTerminalChatTarget,
  decision: { remote: boolean; startsTurn: boolean },
  committed: boolean,
  order: number = UNKNOWN_ORDER,
): void {
  const { remote, startsTurn } = decision;
  if (!remote && !startsTurn) return;
  const key = chatKey(chat);
  const saved = remoteSaved.get(key) ?? UNKNOWN_ORDER;
  if (!committed) {
    if (remote) holdRemote(key, order);
    else if (saved > order) holdRemote(key, saved);
    return;
  }
  if (remote)
    remoteSaved.set(
      key,
      Math.max(saved, order === UNKNOWN_ORDER ? lastOrder + 1 : order),
    );
  else if (saved <= order) remoteSaved.delete(key);
  const held = remotePending.get(key);
  if (held !== undefined && held <= order) remotePending.delete(key);
}

export function holdTerminalPromptRemote(
  chat: ClaudeTerminalChatTarget,
  order: number = lastOrder,
): void {
  holdRemote(chatKey(chat), order);
}

export function isTerminalRemotePending(
  chat: ClaudeTerminalChatTarget,
): boolean {
  if (!chat.projectId || !chat.worktreeId || !chat.chatId) return true;
  const key = chatKey(chat);
  const window = windows.get(key);
  return (
    remotePending.has(key) ||
    window?.remoteInput === true ||
    window?.launch === 'remote'
  );
}

export function trackedTerminalChatsForTests(): number {
  return new Set([...windows.keys(), ...remotePending.keys()]).size;
}

export function resetTerminalInputOriginForTests(): void {
  windows.clear();
  evictable.clear();
  remotePending.clear();
  remoteSaved.clear();
  submissions.clear();
  lastOrder = 0;
  resetTerminalTypingForTests();
}
