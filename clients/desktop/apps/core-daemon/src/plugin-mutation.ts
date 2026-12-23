import { catalogMutationRoute } from './route-registry/catalog-codex-install';
import type { CodexInstallHost } from './codex-install-host';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_PLUGIN_MUTATION_INSTRUCTION_DEFINITIONS,
  PLUGIN_MUTATION_HOLD_MS,
  PLUGIN_MUTATION_TICKET_LOST,
  type CodexPluginCommand,
  type CodexPluginOutcome,
  PLUGIN_MUTATION_WAIT_MS,
  type PluginMutationRequest,
} from '@canopy/protocol/canopy-core';

interface Ticket {
  readonly leaseId: string;
  readonly ticket: string;
}
interface Waiter extends Ticket {
  readonly deadline: number;
  readonly grant: () => void;
  readonly cancel: () => void;
  readonly timeout: () => void;
}
interface Admission {
  held: boolean;
}

/** One FIFO per daemon root. A shared client lease may have many independent tickets. */
export class PluginMutationQueue {
  private readonly waiting = new Set<Waiter>();
  private owner?: Ticket;
  private expiry?: NodeJS.Timeout;
  private expiresAt = 0;

  private codex?: CodexInstallHost;
  private draining?: Promise<void>;

  attachCodex(host: CodexInstallHost): void {
    if (this.codex || this.owner)
      throw new Error('Plugin writer already active.');
    this.codex = host;
  }

  /**
   * Runs one Codex command on the checked writer for the ticket that holds
   * the queue now (CAN-9911 L5: the daemon's installed-item uninstall). The
   * writer rechecks the unique installed id and drains a sent write before
   * the queue can hand off.
   */
  async runCodex(
    leaseId: string,
    ticket: string,
    command: CodexPluginCommand,
    signal: AbortSignal,
  ): Promise<CodexPluginOutcome> {
    const writer = this.codex;
    const owner = this.current(leaseId, ticket);
    if (!writer || !owner || signal.aborted)
      throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
    return writer.run(owner, command, signal);
  }

  current(leaseId: string, ticket: string): Ticket | undefined {
    const owner = this.owner;
    return owner &&
      owner.leaseId === leaseId &&
      owner.ticket === ticket &&
      Date.now() < this.expiresAt
      ? owner
      : undefined;
  }

  // Lease loss revokes unsent writes immediately. A sent write can outlive
  // its caller, so even a new lease must wait for the provider to finish.
  drainBeforeHandoff(settled: Promise<void>): void {
    this.draining = settled;
    void settled.then(() => {
      if (this.draining !== settled) return;
      this.draining = undefined;
      if (!this.owner) this.release();
    });
  }

  private hold(owner: Ticket): void {
    clearTimeout(this.expiry);
    this.owner = owner;
    this.expiresAt = Date.now() + PLUGIN_MUTATION_HOLD_MS;
    this.expiry = setTimeout(() => this.release(), PLUGIN_MUTATION_HOLD_MS);
    this.expiry.unref();
  }

  private release(): void {
    clearTimeout(this.expiry);
    this.owner = undefined;
    if (this.draining) return;
    for (const waiter of this.waiting) {
      // The event loop may have been suspended past the timeout.
      if (Date.now() >= waiter.deadline) {
        waiter.timeout();
        continue;
      }
      waiter.grant();
      break;
    }
  }

  leaseEnded(leaseId: string): void {
    // Drop this lease's waiters before releasing its owner.
    for (const waiter of this.waiting) {
      if (waiter.leaseId === leaseId) waiter.cancel();
    }
    if (this.owner?.leaseId === leaseId) this.release();
  }

  close(): void {
    for (const waiter of this.waiting) waiter.cancel();
    this.release();
  }

  async request(
    leaseId: string,
    { action, ticket }: PluginMutationRequest,
    signal: AbortSignal,
  ): Promise<Admission> {
    if (signal.aborted || action === 'codex')
      throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
    if (this.owner && Date.now() >= this.expiresAt) this.release();
    const matches = (entry: Ticket): boolean =>
      entry.leaseId === leaseId && entry.ticket === ticket;
    if (this.owner && matches(this.owner)) {
      if (action === 'release') this.release();
      else if (action === 'renew') this.hold(this.owner);
      return { held: action !== 'release' };
    }
    const pending = Array.from(this.waiting).find(matches);
    if (action !== 'acquire') {
      if (action === 'release') pending?.cancel();
      return { held: false };
    }
    // Leave room on the shared connection for release, renew and nested writes.
    if (pending)
      throw new CanopyOperationError({
        kind: 'conflict',
        code: 'core.catalog.plugin.mutation.duplicateTicket',
        message: 'This plugin change is already waiting.',
        retry: { kind: 'never' },
      });
    if (this.waiting.size >= 64)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        code: 'core.catalog.plugin.mutation.waiterCap',
        message:
          "Couldn't queue another plugin change. Try again when other changes finish.",
        retry: { kind: 'same_request', delayMs: 1000 },
      });
    if (!this.owner && !this.draining) {
      this.hold({ leaseId, ticket });
      return { held: true };
    }
    return new Promise<Admission>((resolve, reject) => {
      const remove = (): void => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', waiter.cancel);
        this.waiting.delete(waiter);
      };
      const waiter: Waiter = {
        leaseId,
        ticket,
        deadline: Date.now() + PLUGIN_MUTATION_WAIT_MS,
        grant: () => {
          remove();
          this.hold({ leaseId, ticket });
          resolve({ held: true });
        },
        cancel: () => {
          remove();
          reject(new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST));
        },
        timeout: () => {
          remove();
          reject(
            new CanopyOperationError({
              kind: 'deadline_exceeded',
              code: 'core.catalog.plugin.mutation.waitTimeout',
              message:
                "Couldn't start the plugin change after waiting ten minutes. Try again.",
              retry: { kind: 'same_request' },
            }),
          );
        },
      };
      const timeout = setTimeout(waiter.timeout, PLUGIN_MUTATION_WAIT_MS);
      timeout.unref();
      signal.addEventListener('abort', waiter.cancel, { once: true });
      this.waiting.add(waiter);
    });
  }

  module(): RuntimeModule {
    return defineRuntimeModule({
      name: 'core.catalog.plugin.mutation',
      plane: 'core',
      definitions: {
        queries: {},
        instructions: CORE_CATALOG_PLUGIN_MUTATION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.catalog.plugin.mutation': catalogMutationRoute(
            this,
            () => this.codex,
          ),
        },
        streams: {},
      },
    });
  }
}
