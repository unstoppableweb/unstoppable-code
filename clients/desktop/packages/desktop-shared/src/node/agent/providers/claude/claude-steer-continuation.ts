type Frame = Record<string, unknown>;

function isRecord(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRoot(frame: Frame): boolean {
  return frame.parent_tool_use_id == null;
}

function canContinueAfter(result: Frame): boolean {
  if (result.canopy_plan_handoff === true) return false;
  if (result.terminal_reason === 'aborted_streaming') return true;
  return result.subtype === 'success' && result.is_error !== true;
}

const HOLD_DEADLINE_MS = 10_000;

export class ClaudeSteerContinuation {
  private readonly toolCallsInFlight = new Set<string>();
  private pending: Set<string> | undefined;
  private hold:
    | {
        readonly result: Frame;
        readonly steers: Set<string>;
        readonly buffered: Frame[];
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private sink: ((frame: Frame) => void) | undefined;

  constructor(
    private readonly isRootTerminal: (frame: Frame) => boolean,
    private readonly deadlineMs = HOLD_DEADLINE_MS,
  ) {}

  setSink(sink: ((frame: Frame) => void) | undefined): void {
    this.sink = sink;
  }

  claimInterrupt(attemptId: string): boolean {
    if (this.hold) {
      this.hold.steers.add(attemptId);
      return false;
    }
    if (this.pending) {
      this.pending.add(attemptId);
      return false;
    }
    if (this.toolCallsInFlight.size > 0) return false;
    this.pending = new Set([attemptId]);
    return true;
  }

  interruptFailed(): void {
    this.pending = undefined;
  }

  accept(frame: Frame, early = false): void {
    const hold = this.hold;
    if (hold) {
      if (early) hold.buffered.push(frame);
      else this.decide(hold, frame);
      return;
    }
    if (
      !early &&
      this.pending &&
      frame.type === 'result' &&
      this.isRootTerminal(frame) &&
      canContinueAfter(frame)
    ) {
      const steers = this.pending;
      this.pending = undefined;
      const timer = setTimeout(() => this.release(), this.deadlineMs);
      timer.unref?.();
      this.hold = { result: frame, steers, buffered: [], timer };
      return;
    }
    if (this.isRootTerminal(frame)) this.pending = undefined;
    else if (this.pending) this.settlePending(frame);
    this.forward(frame);
  }

  release(): void {
    this.pending = undefined;
    if (this.hold) this.flush(false);
  }

  private settlePending(frame: Frame): void {
    const uuid = frame.command_uuid;
    if (
      !this.pending ||
      !isRoot(frame) ||
      frame.type !== 'command_lifecycle' ||
      (frame.state !== 'started' && frame.state !== 'cancelled') ||
      typeof uuid !== 'string'
    )
      return;
    this.pending.delete(uuid);
    if (this.pending.size === 0) this.pending = undefined;
  }

  private decide(
    hold: NonNullable<ClaudeSteerContinuation['hold']>,
    frame: Frame,
  ): void {
    if (!isRoot(frame)) {
      hold.buffered.push(frame);
      return;
    }
    if (frame.type === 'command_lifecycle') {
      const uuid = frame.command_uuid;
      const ours = typeof uuid === 'string' && hold.steers.has(uuid);
      if (frame.state === 'started') {
        this.flush(ours, frame);
        return;
      }
      hold.buffered.push(frame);
      if (frame.state === 'cancelled' && ours && typeof uuid === 'string') {
        hold.steers.delete(uuid);
        if (hold.steers.size === 0) this.flush(false);
      }
      return;
    }
    if (
      frame.type === 'assistant' ||
      frame.type === 'user' ||
      frame.type === 'result' ||
      frame.type === 'error' ||
      frame.type === 'stream_event'
    ) {
      this.flush(false, frame);
      return;
    }
    hold.buffered.push(frame);
  }

  private flush(continued: boolean, trigger?: Frame): void {
    const hold = this.hold;
    if (!hold) return;
    this.hold = undefined;
    clearTimeout(hold.timer);
    if (continued) hold.result.canopy_session_continues = true;
    this.forward(hold.result);
    for (const frame of hold.buffered) {
      if (
        continued &&
        isRoot(frame) &&
        frame.type === 'system' &&
        frame.subtype === 'session_state_changed' &&
        frame.state === 'idle'
      )
        continue;
      this.forward(frame);
    }
    if (trigger) this.accept(trigger);
  }

  private forward(frame: Frame): void {
    this.observeToolCalls(frame);
    this.sink?.(frame);
  }

  private observeToolCalls(frame: Frame): void {
    if (!isRoot(frame)) return;
    if (frame.type === 'result' || this.isRootTerminal(frame)) {
      this.toolCallsInFlight.clear();
      return;
    }
    const message = frame.message;
    if (!isRecord(message) || !Array.isArray(message.content)) return;
    for (const part of message.content) {
      if (!isRecord(part)) continue;
      if (
        frame.type === 'assistant' &&
        part.type === 'tool_use' &&
        typeof part.id === 'string'
      )
        this.toolCallsInFlight.add(part.id);
      else if (
        frame.type === 'user' &&
        part.type === 'tool_result' &&
        typeof part.tool_use_id === 'string'
      )
        this.toolCallsInFlight.delete(part.tool_use_id);
    }
  }
}
