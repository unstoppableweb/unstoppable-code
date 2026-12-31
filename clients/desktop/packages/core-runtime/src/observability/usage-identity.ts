import type {
  AgentAuditEntry,
  PlanUsageEvent,
  UsageMetricEvent,
} from '@canopy/protocol/observability';

export function upsertUsageEventById(
  eventsById: Map<string, UsageMetricEvent>,
  event: UsageMetricEvent,
): void {
  const previous = eventsById.get(event.id);
  if (!previous || previous.timestamp <= event.timestamp) {
    eventsById.set(event.id, event);
  }
}

function hasCountedPlanUsageEvent(
  entry: AgentAuditEntry,
  eventId: string,
): boolean {
  return entry.planEvents?.eventIds?.includes(eventId) === true;
}

export function countPlanUsageEvent(
  entry: AgentAuditEntry,
  event: PlanUsageEvent,
): boolean {
  if (
    event.type === 'plan_updated' ||
    hasCountedPlanUsageEvent(entry, event.id)
  ) {
    return false;
  }
  const prior = entry.planEvents;
  entry.planEvents = {
    created: (prior?.created ?? 0) + (event.type === 'plan_created' ? 1 : 0),
    approved: (prior?.approved ?? 0) + (event.type === 'plan_approved' ? 1 : 0),
    eventIds: [...(prior?.eventIds ?? []), event.id],
  };
  return true;
}
