/** A desktop-reported terminal failure, not a transport timeout or proof of no write. */
export class RemoteControlCommandFailure extends Error {}

export interface RemoteControlCommandAnswers {
  readonly completedCommandIds: readonly string[];
  readonly completedCommandResults: Readonly<Record<string, unknown>>;
  readonly failedCommandErrors: Readonly<Record<string, string>>;
}

interface CommandContext {
  readonly sessionId: string | null;
  readonly enabled: boolean;
  readonly state: RemoteControlCommandAnswers;
}

interface PendingCommand {
  readonly commandId: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly unconfirmed: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

const UNCONFIRMED =
  "The desktop hasn't confirmed the removal. Review the worktree before trying again.";

/** Settles from the session event stream, including answers received before POST returns. */
export class RemoteControlCommandCompletion {
  private current: CommandContext = {
    sessionId: null,
    enabled: false,
    state: {
      completedCommandIds: [],
      completedCommandResults: {},
      failedCommandErrors: {},
    },
  };
  private readonly pending = new Set<PendingCommand>();

  constructor(sessionId: string | null = null, enabled = false) {
    this.current = { ...this.current, sessionId, enabled };
  }

  update(context: CommandContext): void {
    if (context.sessionId !== this.current.sessionId || !context.enabled)
      this.disconnect();
    this.current = context;
    for (const waiter of this.pending) {
      const error = context.state.failedCommandErrors[waiter.commandId];
      if (error !== undefined) this.finish(waiter, error, true);
      else if (context.state.completedCommandIds.includes(waiter.commandId))
        this.finish(waiter);
    }
  }

  disconnect(): void {
    this.current = { ...this.current, enabled: false };
    for (const waiter of this.pending) this.finish(waiter, waiter.unconfirmed);
  }

  waitFor(
    sessionId: string | null,
    enabled: boolean,
    commandId: string,
    unconfirmed = UNCONFIRMED,
  ): Promise<unknown> {
    const current = this.current;
    if (
      !sessionId ||
      !enabled ||
      !current.enabled ||
      current.sessionId !== sessionId
    )
      return Promise.reject(new Error(unconfirmed));
    const error = current.state.failedCommandErrors[commandId];
    if (error !== undefined)
      return Promise.reject(new RemoteControlCommandFailure(error));
    if (current.state.completedCommandIds.includes(commandId))
      return Promise.resolve(current.state.completedCommandResults[commandId]);
    return new Promise((resolve, reject) => {
      const waiter: PendingCommand = {
        commandId,
        unconfirmed,
        resolve,
        reject,
        timer: setTimeout(() => this.finish(waiter, unconfirmed), 120_000),
      };
      this.pending.add(waiter);
    });
  }

  private finish(
    waiter: PendingCommand,
    error?: string,
    reported = false,
  ): void {
    if (!this.pending.delete(waiter)) return;
    clearTimeout(waiter.timer);
    if (error !== undefined)
      waiter.reject(
        reported ? new RemoteControlCommandFailure(error) : new Error(error),
      );
    else
      waiter.resolve(
        this.current.state.completedCommandResults[waiter.commandId],
      );
  }
}
