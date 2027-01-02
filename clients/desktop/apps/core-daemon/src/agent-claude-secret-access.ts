import type { ClaudeLiveWork } from './agent-claude-kept-sessions';
import type { RequestSender } from './agent-message-secrets';
import type { DaemonSecretGuard } from './agent-secret-guard';

export interface ClaudeSecretAccessStart {
  readonly guard: Pick<DaemonSecretGuard, 'heldSince'> | undefined;
  readonly work: Pick<ClaudeLiveWork, 'tasks' | 'jobs'>;
  readonly sender: RequestSender;
  readonly opensValues: boolean;
  readonly offersTools: boolean;
}

export class ClaudeSecretAccess {
  private received = false;
  private openSince: number | undefined;
  private personsWork: ReadonlySet<string> | undefined;

  constructor(
    private readonly start: ClaudeSecretAccessStart,
    private readonly now: () => number = Date.now,
  ) {
    if (start.sender !== 'person') this.personsWork = new Set();
    else if (start.opensValues) this.openSince = now();
  }

  staysApartFrom(sender: RequestSender): boolean {
    if (sender === 'unclear') return false;
    if (sender === 'agent') return this.mayHaveValues();
    return (
      !this.start.offersTools ||
      (this.runsOthersWork() && this.heldSince(this.now()))
    );
  }

  close(): void {
    this.received = this.mayHaveValues();
    this.openSince = undefined;
    if (!this.runsOthersWork()) this.personsWork = new Set(this.workIds());
  }

  openForPerson(): boolean {
    if (this.runsOthersWork()) return false;
    this.personsWork = undefined;
    if (this.start.opensValues) this.openSince ??= this.now();
    return true;
  }

  isClosedToPersonsWork(): boolean {
    const persons = this.personsWork;
    return (
      this.start.opensValues &&
      persons !== undefined &&
      this.workIds().some((id) => persons.has(id))
    );
  }

  runsOthersWork(): boolean {
    const persons = this.personsWork;
    return (
      persons !== undefined && this.workIds().some((id) => !persons.has(id))
    );
  }

  private mayHaveValues(): boolean {
    return (
      this.received ||
      (this.openSince !== undefined && this.heldSince(this.openSince))
    );
  }

  private heldSince(time: number): boolean {
    return this.start.guard?.heldSince(time) === true;
  }

  private workIds(): string[] {
    return [...this.start.work.tasks.keys(), ...this.start.work.jobs.keys()];
  }
}
