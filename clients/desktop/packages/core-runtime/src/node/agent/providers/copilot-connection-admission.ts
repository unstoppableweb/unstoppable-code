import { randomUUID } from 'node:crypto';
import {
  isWorkerAgentCopilotConnectionMutation,
  WORKER_AGENT_COPILOT_CONNECTION_CODES,
  WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_COPILOT_CONNECTION_READ_MS,
  WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS,
  WORKER_AGENT_COPILOT_CONNECTION_TICKETS_MAX,
  type WorkerAgentCopilotConnectionAction,
  type WorkerAgentCopilotConnectionAdmitResult,
  type WorkerAgentCopilotConnectionCancelResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';

interface Attempt {
  readonly owner: string;
  readonly action: WorkerAgentCopilotConnectionAction;
  readonly mutation: boolean;
  timer: ReturnType<typeof setTimeout>;
  stopping: boolean;
}

export const COPILOT_CONNECTION_STOPPING_MS = 15_000;

export interface CopilotConnectionAdmissionOptions {
  readonly setupMs?: number;
  readonly readMs?: number;
  readonly stoppingMs?: number;
  readonly now?: () => number;
}

function busy(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: WORKER_AGENT_COPILOT_CONNECTION_CODES.busy,
    message: 'Copilot setup is already running.',
    retry: { kind: 'never' },
  });
}

function full(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'resource_exhausted',
    message: 'Too many Copilot connection attempts are running.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

export class CopilotConnectionAdmission {
  private readonly attempts = new Map<string, Attempt>();
  private readonly setupMs: number;
  private readonly readMs: number;
  private readonly stoppingMs: number;
  private readonly now: () => number;

  constructor(options: CopilotConnectionAdmissionOptions = {}) {
    this.setupMs = options.setupMs ?? WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS;
    this.readMs = options.readMs ?? WORKER_AGENT_COPILOT_CONNECTION_READ_MS;
    this.stoppingMs = options.stoppingMs ?? COPILOT_CONNECTION_STOPPING_MS;
    this.now = options.now ?? Date.now;
  }

  admit(
    owner: string,
    action: WorkerAgentCopilotConnectionAction,
  ): WorkerAgentCopilotConnectionAdmitResult {
    const mutation = isWorkerAgentCopilotConnectionMutation(action);
    if (action !== 'status') {
      for (const attempt of this.attempts.values())
        if (attempt.mutation) throw busy();
    }
    if (this.attempts.size >= WORKER_AGENT_COPILOT_CONNECTION_TICKETS_MAX)
      throw full();
    const supersedes: string[] = [];
    if (mutation)
      for (const [ticket, attempt] of Array.from(this.attempts))
        if (attempt.action !== 'status' && !attempt.stopping) {
          this.retire(ticket);
          supersedes.push(ticket);
        }
    const ticket = randomUUID();
    const window = mutation ? this.setupMs : this.readMs;
    const timer = setTimeout(() => this.retire(ticket), window);
    timer.unref?.();
    this.attempts.set(ticket, {
      owner,
      action,
      mutation,
      timer,
      stopping: false,
    });
    return { ticket, deadlineAtMs: this.now() + window, supersedes };
  }

  settle(ticket: string): boolean {
    const stopping = this.attempts.get(ticket)?.stopping === true;
    return this.retire(ticket) && !stopping;
  }

  cancel(owner: string): WorkerAgentCopilotConnectionCancelResult {
    const cancelled: string[] = [];
    for (const [ticket, attempt] of Array.from(this.attempts))
      if (
        attempt.owner === owner &&
        attempt.action !== 'status' &&
        !attempt.stopping
      ) {
        if (attempt.mutation) this.hold(ticket, attempt);
        else this.retire(ticket);
        cancelled.push(ticket);
      }
    return { cancelled };
  }

  live(): readonly {
    readonly ticket: string;
    readonly action: WorkerAgentCopilotConnectionAction;
    readonly stopping: boolean;
  }[] {
    return Array.from(this.attempts, ([ticket, { action, stopping }]) => ({
      ticket,
      action,
      stopping,
    }));
  }

  close(): void {
    for (const ticket of Array.from(this.attempts.keys())) this.retire(ticket);
  }

  private hold(ticket: string, attempt: Attempt): void {
    clearTimeout(attempt.timer);
    attempt.stopping = true;
    attempt.timer = setTimeout(() => this.retire(ticket), this.stoppingMs);
    attempt.timer.unref?.();
  }

  private retire(ticket: string): boolean {
    const attempt = this.attempts.get(ticket);
    if (!attempt) return false;
    clearTimeout(attempt.timer);
    this.attempts.delete(ticket);
    return true;
  }
}

export function createWorkerAgentCopilotConnectionModule(
  admission: CopilotConnectionAdmission = new CopilotConnectionAdmission(),
): RuntimeModule {
  return defineRuntimeModule({
    name: 'worker.agent.copilotConnection',
    plane: 'worker',
    services: [
      {
        name: 'worker.agent.copilotConnection',
        plane: 'worker',
        stop: { 3: () => admission.close() },
      },
    ],
    definitions: {
      queries: {},
      instructions: WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'worker.agent.copilotConnection.admit': (params) =>
          new Promise((resolve) => {
            resolve(admission.admit(params.owner, params.action));
          }),
        'worker.agent.copilotConnection.settle': (params) =>
          Promise.resolve({ applied: admission.settle(params.ticket) }),
        'worker.agent.copilotConnection.cancel': (params) =>
          Promise.resolve(admission.cancel(params.owner)),
      },
      streams: {},
    },
  });
}
