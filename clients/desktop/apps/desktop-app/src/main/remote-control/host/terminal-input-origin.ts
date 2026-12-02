/**
 * Who wrote each Claude terminal prompt (CAN-8335). A terminal prompt reaches
 * the CLI as raw input, so it carries no mark of its own: main keeps, per
 * chat, whether another computer wrote any of the input since the terminal
 * last submitted a prompt, and the terminal session takes that answer when
 * the next prompt is submitted. Held in Electron main only, and bounded.
 */

/**
 * Who wrote a Claude terminal launch's initial prompt: another computer (or
 * a caller main can't place), this computer's window, or main itself (a
 * hook's or an automation's launch), whose prompt decides nothing.
 */
export type TerminalLaunchPromptOrigin = 'remote' | 'local' | 'main';

interface TerminalInputWindow {
  /** Some input was written since the last submitted prompt. */
  wroteInput: boolean;
  /** Some of that input came from another computer, or from a caller main can't place. */
  remoteInput: boolean;
  /**
   * The previous prompt had remote typed input. Input written after its
   * Enter but before main saw it submitted belongs to this prompt, so this
   * prompt is not this computer's alone either.
   */
  carriedRemote: boolean;
  /**
   * Who wrote a launch's initial prompt. It decides the first prompt only,
   * and is never carried: a launch prompt is submitted whole.
   */
  launch?: TerminalLaunchPromptOrigin;
}

const windows = new Map<string, TerminalInputWindow>();
const WINDOW_LIMIT = 512;

/**
 * Chats whose latest remote prompt decision failed to commit: their turn
 * reads remote until a later decision commits that sets the latch or starts
 * a turn, so a failed write never makes another computer's turn read local.
 */
const remotePending = new Set<string>();

function setWindow(chatId: string, next: TerminalInputWindow): void {
  windows.delete(chatId);
  windows.set(chatId, next);
  while (windows.size > WINDOW_LIMIT) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) break;
    windows.delete(oldest);
  }
}

function emptyWindow(): TerminalInputWindow {
  return { wroteInput: false, remoteInput: false, carriedRemote: false };
}

/** Records one write of input into a chat's Claude terminal, before it reaches the terminal. */
export function recordTerminalInput(chatId: string, remote: boolean): void {
  const existing = windows.get(chatId) ?? emptyWindow();
  setWindow(chatId, {
    ...existing,
    wroteInput: true,
    remoteInput: existing.remoteInput || remote,
  });
}

/**
 * Who wrote the input of the prompt the terminal just submitted: `remote`
 * when another computer wrote any of it, or of the input carried from the
 * previous prompt, `local` when only this computer did, `main` when only
 * main wrote a launch's prompt, `none` when nothing was recorded (after a
 * restart, or typed before main saw it). A typed prompt consumes the record
 * and starts the next prompt's; a prompt main submitted itself only reads
 * it, so typing in progress stays with the next typed prompt.
 */
export function takeTerminalPromptOrigin(
  chatId: string,
  consume: boolean,
): 'none' | 'main' | 'local' | 'remote' {
  const existing = windows.get(chatId);
  if (consume)
    setWindow(chatId, {
      ...emptyWindow(),
      carriedRemote: existing?.remoteInput ?? false,
    });
  // A launch's origin decides exactly one prompt, whichever kind it is.
  else if (existing?.launch !== undefined)
    setWindow(chatId, withoutLaunch(existing));
  if (
    existing?.remoteInput ||
    existing?.carriedRemote ||
    existing?.launch === 'remote'
  )
    return 'remote';
  if (existing?.wroteInput || existing?.launch === 'local') return 'local';
  return existing?.launch === 'main' ? 'main' : 'none';
}

/**
 * Who wrote a launch's initial prompt, recorded by the terminal session just
 * before it starts the terminal that submits it, so a launch that never
 * starts records nothing and an earlier session's cleanup can't erase it.
 */
export function recordTerminalLaunchPrompt(
  chatId: string,
  origin: TerminalLaunchPromptOrigin,
): void {
  setWindow(chatId, {
    ...(windows.get(chatId) ?? emptyWindow()),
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

/** A launch that recorded its prompt's origin never started: drop it. */
export function discardTerminalLaunchPrompt(
  chatId: string,
  origin: TerminalLaunchPromptOrigin,
): void {
  const existing = windows.get(chatId);
  if (existing?.launch === origin) setWindow(chatId, withoutLaunch(existing));
}

/**
 * The chat's terminal ended: what was written into it goes with it, and so
 * does a remote decision still uncommitted, whose turn ended with it.
 */
export function forgetTerminalInput(chatId: string): void {
  windows.delete(chatId);
  remotePending.delete(chatId);
}

/**
 * Records that a running terminal's decision committed (or failed to). The
 * terminal session calls it only while that terminal still owns the chat.
 */
export function noteTerminalPromptCommit(
  chatId: string,
  decision: { remote: boolean; startsTurn: boolean },
  committed: boolean,
): void {
  if (!committed) {
    if (decision.remote) remotePending.add(chatId);
  } else if (decision.remote || decision.startsTurn) {
    remotePending.delete(chatId);
  }
}

/** Whether a chat's remote prompt decision is still uncommitted. */
export function isTerminalRemotePending(chatId: string): boolean {
  return remotePending.has(chatId);
}

/** How many chats hold terminal input state, for the bound's golden. */
export function trackedTerminalChatsForTests(): number {
  return new Set([...windows.keys(), ...remotePending]).size;
}

export function resetTerminalInputOriginForTests(): void {
  windows.clear();
  remotePending.clear();
}
