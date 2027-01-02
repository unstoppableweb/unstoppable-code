import { randomUUID } from 'node:crypto';
import {
  WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS,
  type UsageLockReply,
  type UsageLockRequest,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';

const INTERVAL = 5 * 60_000;
type Provider = UsageLockRequest['provider'];
type Action = UsageLockRequest['action'];
type Probe = Extract<Action, { kind: 'settle' }>['result'];
interface Slot {
  latch?: UsageLockReply['latch'];
  held?: UsageLockReply['held'];
  check?: UsageLockReply['check'];
  lastReached: number;
  recovered: number;
  last?: { at: number; observed: number; published: boolean; limited: boolean };
  restored?: boolean;
}

export class ProviderUsageAuthority {
  private readonly slots = new Map<Provider, Slot>();
  constructor(
    private readonly now: () => number = (): number => Date.now(),
    private readonly random: () => number = Math.random,
  ) {}
  locked(provider: Provider): boolean {
    const slot = this.slots.get(provider);
    return !slot?.restored || slot.held !== undefined;
  }
  limitOf(provider: Provider): {
    readonly restored: boolean;
    readonly limit?: {
      readonly reachedAt: number;
      readonly resetsAt?: number;
      readonly account?: string;
      readonly nextCheckAt?: number;
    };
  } {
    const slot = this.slots.get(provider);
    const { account, nextCheckAt } = slot?.held ?? {};
    return {
      restored: slot?.restored === true,
      ...(slot?.latch && {
        limit: {
          ...slot.latch,
          ...(account !== undefined && { account }),
          ...(nextCheckAt !== undefined && { nextCheckAt }),
        },
      }),
    };
  }
  private jitter(): number {
    return 5000 + Math.floor(this.random() * 30000);
  }
  apply({ provider, account, action }: UsageLockRequest): UsageLockReply {
    const now = this.now();
    const slot: Slot = this.slots.get(provider) ?? {
      lastReached: 0,
      recovered: 0,
    };
    this.slots.set(provider, slot);
    if (slot.latch?.resetsAt !== undefined && slot.latch.resetsAt <= now)
      slot.latch = undefined;
    if (slot.check && now - slot.check.startedAt >= 35_000)
      slot.check = undefined;
    const reply: UsageLockReply = { accepted: true, checking: false };
    const accepts = (at: number, limited: boolean): boolean =>
      at > (limited ? slot.recovered : slot.lastReached);
    const clear = (verified: boolean): void => {
      slot.latch = undefined;
      if (slot.held) reply.released = { verified, releasedAt: now };
      slot.held = undefined;
    };
    const mark = (at: number, resetsAt?: number): boolean => {
      if (!accepts(at, true)) return false;
      const reachedAt = Math.min(now, at);
      if (
        slot.latch &&
        (slot.latch.reachedAt > reachedAt ||
          (slot.latch.reachedAt === reachedAt &&
            slot.latch.resetsAt === resetsAt))
      )
        return false;
      slot.latch = {
        reachedAt,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
      slot.lastReached = Math.max(slot.lastReached, reachedAt);
      if (provider === 'claude' || provider === 'codex') {
        const previous = slot.held;
        slot.held = {
          ...slot.latch,
          account:
            previous?.reachedAt === reachedAt
              ? previous.account
              : (account ?? previous?.account),
          nextCheckAt:
            previous && previous.resetsAt === resetsAt
              ? previous.nextCheckAt
              : resetsAt === undefined
                ? now + INTERVAL
                : Math.max(resetsAt, now) + this.jitter(),
        };
      }
      return true;
    };
    const due = (): boolean =>
      slot.held !== undefined &&
      now >= (slot.held.resetsAt ?? slot.held.reachedAt + INTERVAL);
    const fresh = (): boolean =>
      slot.last !== undefined &&
      accepts(slot.last.observed, slot.last.limited) &&
      now - slot.last.at < INTERVAL;
    const settle = (result: Probe, startedAt: number): void => {
      const observed = result.kind === 'unknown' ? undefined : result.observed;
      const at = observed?.startedAt ?? startedAt;
      if (!accepts(at, result.kind === 'limited')) {
        reply.accepted = false;
        return;
      }
      slot.last = {
        at: now,
        observed: at,
        published: observed !== undefined,
        limited: result.kind === 'limited',
      };
      if (!slot.held) return;
      if (result.kind === 'limited') {
        const reset =
          result.resetsAt !== undefined && result.resetsAt > now
            ? result.resetsAt
            : undefined;
        if (
          !slot.latch ||
          (reset !== undefined && reset > (slot.latch.resetsAt ?? 0))
        )
          mark(at, reset);
      } else if (result.kind !== 'unknown' && due()) clear(false);
      if (slot.held?.resetsAt !== undefined && slot.held.resetsAt > now)
        slot.held.nextCheckAt = slot.held.resetsAt + this.jitter();
    };
    switch (action.kind) {
      case 'seed':
        slot.recovered = Math.max(slot.recovered, action.recoveredAt);
        break;
      case 'canRelease':
        reply.accepted = accepts(action.startedAt, false);
        break;
      case 'reconcile':
        reply.accepted = accepts(action.startedAt, false);
        if (reply.accepted) {
          slot.recovered = Math.max(slot.recovered, action.startedAt);
          clear(true);
        }
        break;
      case 'clear':
        clear(false);
        slot.restored = true;
        break;
      case 'mark':
        reply.accepted = mark(action.startedAt, action.resetsAt);
        break;
      case 'restore': {
        const { known, saved: entry } = action;
        slot.recovered = Math.max(
          slot.recovered,
          known?.subscriptionRestoredAt ?? 0,
        );
        if (slot.restored) break;
        slot.restored = true;
        if (slot.held) break;
        const key = account ?? known?.accountKey;
        if (
          !entry ||
          (entry.account && key && entry.account !== key) ||
          entry.reachedAt <= (known?.changedAt ?? 0) ||
          !accepts(entry.reachedAt, true)
        )
          break;
        slot.held = {
          ...entry,
          nextCheckAt: Math.max(entry.nextCheckAt, now + this.jitter()),
        };
        slot.lastReached = Math.max(
          slot.lastReached,
          Math.min(entry.reachedAt, now),
        );
        if (entry.resetsAt === undefined || entry.resetsAt > now)
          mark(entry.reachedAt, entry.resetsAt);
        break;
      }
      case 'check': {
        if (
          !action.scheduled &&
          fresh() &&
          (action.maxAgeMs === undefined ||
            (slot.last?.published &&
              now - slot.last.observed < action.maxAgeMs))
        )
          break;
        if (slot.check) {
          reply.retryAfterCheck = !accepts(slot.check.startedAt, false);
          break;
        }
        if (slot.held) {
          if (now < slot.held.nextCheckAt) break;
          if (!action.automatic) {
            if (due()) clear(false);
            else
              slot.held.nextCheckAt =
                slot.held.resetsAt ?? slot.held.reachedAt + INTERVAL;
            break;
          }
          slot.held.nextCheckAt = now + INTERVAL;
        } else if (action.scheduled) break;
        slot.check = { startedAt: now, token: randomUUID() };
        reply.check = slot.check;
        break;
      }
      case 'settle': {
        if (slot.check?.token !== action.token) {
          reply.accepted = false;
          break;
        }
        const startedAt = slot.check.startedAt;
        slot.check = undefined;
        settle(action.result, startedAt);
        break;
      }
    }
    return {
      ...reply,
      latch: slot.latch,
      held: slot.held ? { ...slot.held } : undefined,
      checking: !!slot.check,
      lastCheckedAt: slot.last?.at,
      ...(slot.last && fresh()
        ? {
            freshUntil: slot.last.at + INTERVAL,
            publishedAt: slot.last.published ? slot.last.observed : undefined,
          }
        : {}),
    };
  }
  module(): RuntimeModule {
    return defineRuntimeModule({
      name: 'worker.agent.usageLock',
      plane: 'worker',
      definitions: {
        queries: {},
        instructions: WORKER_AGENT_USAGE_LOCK_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'worker.agent.usageLock.apply': (params) =>
            Promise.resolve(this.apply(params)),
        },
        streams: {},
      },
    });
  }
}
