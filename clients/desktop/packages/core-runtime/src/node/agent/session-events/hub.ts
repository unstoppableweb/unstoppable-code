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

const WINDOW = 64;
const MAX_TURNS = 512;
export type TransientRetrySessionEvent = Extract<
  WorkerAgentSessionEvent,
  { kind: 'transientRetry' }
>;
export interface AgentSessionEventHubOptions {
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
    if (this.turns.size >= MAX_TURNS) this.dropOldestEndedTurn();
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
      if (event.kind === 'transientRetry' && this.options.onTransientRetry)
        try {
          this.options.onTransientRetry(event);
        } catch {}
      return true;
    };
    return {
      receive,
      release: () => {
        if (!turn.active) return;
        turn.active = false;
        this.turns.delete(id);
        if (turn.held) this.turns.set(id, turn);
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

  private dropOldestEndedTurn(): void {
    const sent = this.sent?.count ?? 0;
    const kept = new Set<Turn>();
    for (const [index, { event, turn }] of this.queue.entries())
      if (index < sent || event.kind === 'usageLimited') kept.add(turn);
    const ended = Array.from(this.turns).filter(
      ([, turn]) => !turn.active && !kept.has(turn),
    );
    const oldest =
      ended.find(([, turn]) => !turn.coalesced.has('attention')) ?? ended[0];
    if (!oldest) return;
    const [id, turn] = oldest;
    for (let i = this.queue.length - 1; i >= sent; i--)
      if (this.queue[i].turn === turn) this.queue.splice(i, 1);
    turn.coalesced.clear();
    this.turns.delete(id);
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
