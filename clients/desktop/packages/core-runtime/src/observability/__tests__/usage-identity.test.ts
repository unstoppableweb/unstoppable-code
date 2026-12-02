// CAN-4179 capture: usage aggregation counts an execution once however many
// clients or hosts record it (CAN-5078 identity), pinned before telemetry is
// separated from interface instrumentation.
import type {
  AgentAuditEntry,
  PlanUsageEvent,
  UsageMetricEvent,
} from '@canopy/protocol/observability';
import { countPlanUsageEvent, upsertUsageEventById } from '../usage-identity';

function event(
  id: string,
  timestamp: string,
  workspaceLabel: string,
): UsageMetricEvent {
  return {
    version: 1,
    id,
    type: 'worktree_created',
    timestamp,
    workspaceId: 'w1',
    workspaceLabel,
    worktreeCreatedAt: timestamp,
    repos: [],
  };
}

function plan(id: string, type: PlanUsageEvent['type']): PlanUsageEvent {
  return { id, type } as PlanUsageEvent;
}

describe('usage counted once across clients (CAN-4179 capture)', () => {
  it('keeps one event when two clients record the same id', () => {
    const byId = new Map<string, UsageMetricEvent>();
    upsertUsageEventById(
      byId,
      event('e1', '2026-11-27T10:00:00.000Z', 'desktop'),
    );
    upsertUsageEventById(byId, event('e1', '2026-11-27T10:00:00.000Z', 'web'));
    expect(byId.size).toBe(1);
    expect(byId.get('e1')?.workspaceLabel).toBe('web');
  });

  it('lets a later re-record replace the earlier copy, and never an older one', () => {
    const byId = new Map<string, UsageMetricEvent>();
    upsertUsageEventById(
      byId,
      event('e1', '2026-11-27T10:00:00.000Z', 'first'),
    );
    upsertUsageEventById(
      byId,
      event('e1', '2026-11-27T10:05:00.000Z', 'later'),
    );
    upsertUsageEventById(
      byId,
      event('e1', '2026-11-27T09:00:00.000Z', 'older'),
    );
    expect(byId.get('e1')?.workspaceLabel).toBe('later');
  });

  it('counts a plan event once, however often the entry is reloaded', () => {
    const entry = {} as AgentAuditEntry;
    expect(countPlanUsageEvent(entry, plan('p1', 'plan_created'))).toBe(true);
    expect(countPlanUsageEvent(entry, plan('p1', 'plan_created'))).toBe(false);
    expect(countPlanUsageEvent(entry, plan('p2', 'plan_approved'))).toBe(true);
    const reloaded = JSON.parse(JSON.stringify(entry)) as AgentAuditEntry;
    expect(countPlanUsageEvent(reloaded, plan('p2', 'plan_approved'))).toBe(
      false,
    );
    expect(reloaded.planEvents).toEqual({
      created: 1,
      approved: 1,
      eventIds: ['p1', 'p2'],
    });
  });

  it('never counts a plan update', () => {
    const entry = {} as AgentAuditEntry;
    expect(countPlanUsageEvent(entry, plan('u1', 'plan_updated'))).toBe(false);
    expect(entry.planEvents).toBeUndefined();
  });
});
