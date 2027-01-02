import {
  getSession,
  hasAgentSessionRuntime,
} from '@canopy/core-runtime/node/agent/session';

const calls = new WeakMap<AbortSignal, ChatCloseReplay>();

export const CHAT_CLOSE_ORPHAN_LIMIT_MS = 60_000;

export class ChatCloseReplay {
  private wait?: Promise<void>;
  private release?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private orphan = false;
  constructor(
    private readonly controller: AbortController,
    private readonly deadlineAt: string,
  ) {
    calls.set(controller.signal, this);
    controller.signal.addEventListener('abort', this.resume, { once: true });
    this.boundByRequest();
  }
  private bound(ms: number, over: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(over, Math.max(0, ms));
    this.timer.unref?.();
  }
  private boundByRequest(): void {
    this.bound(Date.parse(this.deadlineAt) - Date.now(), () => {
      if (this.wait) this.orphaned();
      else this.controller.abort();
    });
  }
  get paused(): Promise<void> | undefined {
    return this.wait;
  }
  get isOrphan(): boolean {
    return this.orphan;
  }
  orphaned(): void {
    if (this.controller.signal.aborted || this.orphan) return;
    this.orphan = true;
    this.bound(CHAT_CLOSE_ORPHAN_LIMIT_MS, () => this.controller.abort());
    this.resume();
  }
  replayed(): void {
    if (this.orphan) {
      this.orphan = false;
      this.boundByRequest();
    }
    this.resume();
  }
  pause(): void {
    if (this.controller.signal.aborted || this.wait || this.orphan) return;
    this.wait = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }
  readonly resume = (): void => {
    this.release?.();
    this.release = undefined;
    this.wait = undefined;
  };
  dispose(): void {
    clearTimeout(this.timer);
    this.controller.signal.removeEventListener('abort', this.resume);
    calls.delete(this.controller.signal);
  }
}

export function chatCloseReplay(
  signal?: AbortSignal,
): ChatCloseReplay | undefined {
  return signal ? calls.get(signal) : undefined;
}

export function captureCloseSession(
  target: { projectId: string; worktreeId: string; chatId: string },
  signal?: AbortSignal,
): () => boolean {
  if (!signal) return () => true;
  const session = (): ReturnType<typeof getSession> =>
    hasAgentSessionRuntime()
      ? getSession(target.projectId, target.worktreeId, target.chatId)
      : undefined;
  const original = session();
  return () =>
    !signal.aborted &&
    session() === original &&
    (original !== undefined || calls.get(signal)?.isOrphan !== true);
}
