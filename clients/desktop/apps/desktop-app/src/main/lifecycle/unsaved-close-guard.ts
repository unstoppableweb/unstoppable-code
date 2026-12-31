export type UnsavedCloseReason = 'close' | 'quit';

export interface UnsavedCloseRequest {
  requestId: string;
  reason: UnsavedCloseReason;
}

export interface ShouldInterceptUnsavedCloseInput {
  dirty: boolean;
  alreadyConfirmed: boolean;
  quitting: boolean;
  hidingToTray: boolean;
}

export function shouldInterceptUnsavedClose(
  input: ShouldInterceptUnsavedCloseInput,
): boolean {
  if (!input.dirty) return false;
  if (input.alreadyConfirmed) return false;
  if (input.quitting) return false;
  if (input.hidingToTray) return false;
  return true;
}

export interface PreventableEvent {
  preventDefault(): void;
}

export interface UnsavedCloseGuardDeps {
  revealWindow: () => void;
  sendRequest: (request: UnsavedCloseRequest) => boolean;
  ackTimeoutMs?: number;
  onDirtyChange?: (dirty: boolean) => void;
}

export interface InterceptOptions {
  quitting: boolean;
  hidingToTray: boolean;
}

export interface UnsavedCloseGuard {
  setDirty(dirty: boolean): void;
  isDirty(): boolean;
  intercept(
    event: PreventableEvent,
    reason: UnsavedCloseReason,
    options: InterceptOptions,
    resume: () => void,
  ): boolean;
  handleShown(requestId: string): void;
  handleDecision(requestId: string, proceed: boolean): void;
  handleRendererGone(): void;
}

export const UNSAVED_CLOSE_ACK_TIMEOUT_MS = 3000;

interface PendingPrompt {
  requestId: string;
  reason: UnsavedCloseReason;
  resume: () => void;
  shown: boolean;
  ackTimer: ReturnType<typeof setTimeout> | null;
}

let requestCounter = 0;

function createRequestId(): string {
  requestCounter += 1;
  return `unsaved-close-${Date.now()}-${requestCounter}`;
}

export function createUnsavedCloseGuard(
  deps: UnsavedCloseGuardDeps,
): UnsavedCloseGuard {
  const ackTimeoutMs = deps.ackTimeoutMs ?? UNSAVED_CLOSE_ACK_TIMEOUT_MS;

  let dirty = false;
  let confirmed = false;
  let confirmedTimer: ReturnType<typeof setTimeout> | null = null;
  let pending: PendingPrompt | null = null;

  function setDirty(next: boolean): void {
    if (dirty === next) return;
    dirty = next;
    deps.onDirtyChange?.(dirty);
  }

  function clearConfirmed(): void {
    confirmed = false;
    if (confirmedTimer !== null) clearTimeout(confirmedTimer);
    confirmedTimer = null;
  }

  function settle(proceed: boolean): void {
    const prompt = pending;
    if (!prompt) return;
    pending = null;
    if (prompt.ackTimer !== null) clearTimeout(prompt.ackTimer);
    if (!proceed) return;
    clearConfirmed();
    confirmed = true;
    confirmedTimer = setTimeout(clearConfirmed, ackTimeoutMs);
    prompt.resume();
  }

  return {
    setDirty,
    isDirty(): boolean {
      return dirty;
    },
    intercept(event, reason, options, resume): boolean {
      if (pending) {
        event.preventDefault();
        if (reason === 'quit' && pending.reason === 'close') {
          pending.reason = 'quit';
          pending.resume = resume;
        }
        return true;
      }
      const alreadyConfirmed = confirmed;
      clearConfirmed();
      if (
        !shouldInterceptUnsavedClose({
          dirty,
          alreadyConfirmed,
          quitting: options.quitting,
          hidingToTray: options.hidingToTray,
        })
      ) {
        return false;
      }
      event.preventDefault();
      const prompt: PendingPrompt = {
        requestId: createRequestId(),
        reason,
        resume,
        shown: false,
        ackTimer: null,
      };
      pending = prompt;
      deps.revealWindow();
      const sent = deps.sendRequest({ requestId: prompt.requestId, reason });
      if (!sent) {
        settle(true);
        return true;
      }
      prompt.ackTimer = setTimeout(() => {
        if (pending === prompt && !prompt.shown) {
          settle(true);
        }
      }, ackTimeoutMs);
      return true;
    },
    handleShown(requestId: string): void {
      if (!pending || pending.requestId !== requestId) return;
      pending.shown = true;
      if (pending.ackTimer !== null) clearTimeout(pending.ackTimer);
      pending.ackTimer = null;
    },
    handleDecision(requestId: string, proceed: boolean): void {
      if (!pending || pending.requestId !== requestId) return;
      if (proceed) setDirty(false);
      settle(proceed);
    },
    handleRendererGone(): void {
      setDirty(false);
      settle(true);
    },
  };
}
