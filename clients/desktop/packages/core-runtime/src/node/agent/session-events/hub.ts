import {
  matchesTurn,
  SessionEventPostSchema,
} from '@canopy/protocol/agent-host';
import { WorkerAgentSessionEventSchema } from '@canopy/protocol/canopy-core';
import type {
  SessionEventScope,
  WorkerAgentSessionEvent,
  WorkerAgentSessionEventsItem,
  WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { canopyCapabilityUnavailableError } from '../../../runtime/errors';
import type {
  CanopyDispatcherStreamHandlerMap,
  CanopyStreamSink,
} from '../../../runtime/types';

type Handlers = CanopyDispatcherStreamHandlerMap<
  typeof WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS
>;
type Batch = { sink: CanopyStreamSink<WorkerAgentSessionEventsItem> };
type Turn = {
  active: boolean;
  held: number;
  coalesced: Map<string, Entry>;
  optional: number;
};
interface Entry extends WorkerAgentSessionEventsItem {
  turn: Turn;
  coalesceKey?: string;
}
export interface SessionEventTurn {
  receive(post: unknown): boolean;
  release(): void;
}

// Four dispatcher windows fit a full 256-frame queue. A new open supplies
// credit for exactly one window. Keep it until the writer confirms receipt,
// even if the owner's connection closes after emit but before consumption.
const WINDOW = 64;
const MAX_TURNS = 32;
export type TransientRetrySessionEvent = Extract<
  WorkerAgentSessionEvent,
  { kind: 'transientRetry' }
>;
export interface AgentSessionEventHubOptions {
  /** Every admitted retry signal, in arrival order (CAN-9908). */
  readonly onTransientRetry?: (event: TransientRetrySessionEvent) => void;
}
export class AgentSessionEventHub {
  private readonly turns = new Map<string, Turn>();
  private readonly queue: Entry[] = [];
  private sequence = 0;
  private waiting?: Batch;
  private sent?: { seq: number; count: number };

  constructor(private readonly options: AgentSessionEventHubOptions = {}) {}

  get pending(): number {
    return this.queue.length;
  }

  admit(scope: SessionEventScope, turnId: string): SessionEventTurn {
    const id = scope.turnRunId;
    // Validate the largest mandatory projection before starting the provider.
    // In particular a long or heavily escaped composite id must never silently
    // remove a retry or quota event from an otherwise admitted turn.
    const fits = SessionEventPostSchema.safeParse({
      kind: 'session.event',
      turnRunId: id,
      event: {
        kind: 'transientRetry',
        scope,
        turnId,
        attempt: Number.MAX_SAFE_INTEGER,
        retryAfterMs: Number.MAX_SAFE_INTEGER,
        verdict: 'terminal_error',
        errorClass: 'provider_temporarily_unavailable',
      },
    }).success;
    if (!fits || this.turns.has(id))
      throw canopyCapabilityUnavailableError(
        'Session event admission is invalid.',
      );
    if (this.turns.size >= MAX_TURNS && !this.sent) {
      // Only a completed turn with no mandatory items can make room.
      for (const [oldId, old] of this.turns) {
        if (old.active || old.held !== old.optional) continue;
        for (let i = this.queue.length - 1; i >= 0; i--)
          if (this.queue[i].turn === old) this.queue.splice(i, 1);
        old.coalesced.clear();
        this.turns.delete(oldId);
        break;
      }
    }
    if (this.turns.size >= MAX_TURNS)
      throw canopyCapabilityUnavailableError(
        'Session event capacity is unavailable.',
      );
    const turn: Turn = {
      active: true,
      held: 0,
      optional: 0,
      coalesced: new Map(),
    };
    this.turns.set(id, turn);
    let limited = false,
      ended = false,
      retries = 0;
    const receive = (post: unknown): boolean => {
      const parsed = SessionEventPostSchema.safeParse(post);
      if (
        !turn.active ||
        !parsed.success ||
        parsed.data.turnRunId !== id ||
        !matchesTurn(scope, turnId, parsed.data.event)
      )
        return false;
      // Only malformed or misaddressed posts are protocol refusals.
      // Consume valid duplicates and quota overflow without a host reply.
      const incoming = parsed.data.event;
      const event =
        incoming.kind === 'diagnostic' && !incoming.scope
          ? { ...incoming, scope }
          : incoming;
      let key: string | undefined;
      switch (event.kind) {
        case 'usageLimited':
          if (limited) return true;
          limited = true;
          break;
        case 'sessionEnded':
          if (ended) return true;
          ended = true;
          break;
        case 'transientRetry':
          if (retries >= 16) return true;
          retries++;
          break;
        default: {
          key = event.kind === 'attention' ? 'attention' : event.code;
          const previous = turn.coalesced.get(key);
          if (previous) {
            const index = this.queue.indexOf(previous);
            if (index >= (this.sent?.count ?? 0)) {
              const replacement = merge(previous.event, event);
              if (!WorkerAgentSessionEventSchema.safeParse(replacement).success)
                return false;
              previous.event = replacement;
              return true;
            }
          }
          // Six optional slots leave all eighteen mandatory slots reserved.
          if (turn.optional >= 6) return true;
          turn.optional++;
        }
      }
      const entry: Entry = { seq: ++this.sequence, event, turn };
      if (key) {
        entry.coalesceKey = key;
        turn.coalesced.set(key, entry);
      }
      this.queue.push(entry);
      turn.held++;
      this.flush();
      // CAN-9908: the daemon's own retry scheduler reads each admitted
      // retry signal in process, whether or not an owner is connected.
      if (event.kind === 'transientRetry' && this.options.onTransientRetry)
        try {
          this.options.onTransientRetry(event);
        } catch {
          // An observer never refuses or drops the owner's delivery.
        }
      return true;
    };
    return {
      receive,
      release: () => {
        if (!turn.active) return;
        turn.active = false;
        if (!turn.held) this.turns.delete(id);
      },
    };
  }

  handlers(): Handlers {
    return {
      'worker.agent.session.events': ({ ack }, _context, sink) => {
        if (this.sent && this.sent.seq === ack) {
          for (const entry of this.queue.splice(0, this.sent.count)) {
            const { turn, coalesceKey } = entry;
            if (coalesceKey !== undefined) {
              turn.optional--;
              // A newer item with this key may be waiting behind the sent window.
              if (turn.coalesced.get(coalesceKey) === entry)
                turn.coalesced.delete(coalesceKey);
            }
            turn.held--;
          }
          for (const [id, turn] of this.turns)
            if (!turn.active && !turn.held) this.turns.delete(id);
        }
        this.sent = undefined;
        const old = this.waiting;
        const owner = { sink };
        this.waiting = owner;
        old?.sink.end('cancelled');
        this.flush();
        return Promise.resolve(() => {
          if (this.waiting === owner) this.waiting = undefined;
        });
      },
    };
  }

  private flush(): void {
    const owner = this.waiting;
    if (!owner || !this.queue.length) return;
    this.waiting = undefined;
    const count = Math.min(this.queue.length, WINDOW);
    this.sent = { seq: this.queue[count - 1].seq, count };
    for (const { seq, event } of this.queue.slice(0, count)) {
      if (!owner.sink.emit({ seq, event })) return;
    }
    owner.sink.end('completed');
  }
}

function merge(
  old: WorkerAgentSessionEvent,
  next: WorkerAgentSessionEvent,
): WorkerAgentSessionEvent {
  if (old.kind !== 'diagnostic' || next.kind !== 'diagnostic') return next;
  return {
    ...next,
    count: Math.min(2147483647, old.count + next.count),
    severity: old.severity === 'error' ? 'error' : next.severity,
  };
}
