import { randomUUID } from 'node:crypto';
import type {
  WorkerAgentProviderUsageLoadResult,
  WorkerAgentProviderUsageRefreshParams as Request,
  WorkerAgentProviderUsageRefreshResult as Result,
} from '@canopy/protocol/canopy-core';
import { readSubscriptionUsage } from './subscription-usage-reader';
import { readConnectedUsage } from './connected-usage-reader';

type Read = Extract<Result, { kind: 'read' }>;
type Provider = Request['provider'];
type Scope = NonNullable<Request['scope']>;
type FlightKey = `${Provider}:${Scope}`;
interface Flight {
  readonly task: Read;
  readonly result: Promise<Result | undefined>;
  finish(result?: Result): void;
}

const REFRESH_TICKET_MS = 95_000;

function selectUsageSource(
  provider: Provider,
  scope: Scope,
  projection: WorkerAgentProviderUsageLoadResult['projection'],
): Read['source'] | undefined {
  if (provider === 'claude' || provider === 'codex')
    return scope === 'native'
      ? 'subscription'
      : readSubscriptionUsage(provider, projection);
  if (provider === 'cursor' || provider === 'antigravity')
    return 'subscription';
  if (provider === 'copilot' && scope === 'native') return 'copilotQuota';
  return readConnectedUsage(provider, projection);
}

export class ProviderUsageRefresh {
  private epoch = -1;
  private readonly pending = new Map<FlightKey, Flight>();

  invalidate(): void {
    for (const flight of this.pending.values()) flight.finish();
  }

  async advance(
    request: Request,
    snapshot: WorkerAgentProviderUsageLoadResult,
  ): Promise<Result | undefined> {
    const { provider, epoch, action } = request;
    const scope: Scope = request.scope ?? 'routed';
    const key: FlightKey = `${provider}:${scope}`;
    if (epoch < this.epoch) return undefined;
    if (snapshot.revision !== request.revision) {
      const current = this.pending.get(key);
      if (
        epoch === this.epoch &&
        action.kind === 'failed' &&
        current?.task.ticket === action.ticket
      )
        current.finish();
      return undefined;
    }
    if (epoch > this.epoch) {
      if (action.kind !== 'begin') return undefined;
      this.invalidate();
      this.epoch = epoch;
    }
    const source = selectUsageSource(provider, scope, snapshot.projection);
    const flight = this.pending.get(key);
    if (action.kind !== 'begin') {
      if (!flight || flight.task.ticket !== action.ticket) return undefined;
      if (action.kind === 'failed' || source !== flight.task.source) {
        flight.finish();
        return undefined;
      }
      const result = { kind: 'done', ...snapshot } as const;
      flight.finish(result);
      return result;
    }
    if (flight && source === flight.task.source) return flight.result;
    flight?.finish();
    if (!source) return undefined;
    const task = { kind: 'read', source, ticket: randomUUID() } as const;
    let resolve: (value: Result | undefined) => void = () => undefined;
    const promise = new Promise<Result | undefined>((accept) => {
      resolve = accept;
    });
    const finish = (result?: Result): void => {
      clearTimeout(timer);
      this.pending.delete(key);
      resolve(result);
    };
    const timer = setTimeout(finish, REFRESH_TICKET_MS);
    timer.unref();
    this.pending.set(key, { task, result: promise, finish });
    return task;
  }
}
