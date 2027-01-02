import { createHash } from 'node:crypto';
import { clampId } from '@canopy/desktop-shared/lib/telemetry-mapping';
import type {
  AgentAuditEntry,
  AgentAuditEventType,
} from '@canopy/execution-engine/types/observability';
import { MAX_TELEMETRY_CLIENT_ID_LENGTH } from '@canopy/protocol/telemetry';
import {
  clearProductActivityRetryTimers,
  reportDesktopChatTurnActivity,
} from '../canopy-cloud/product-activity-events';
import {
  ambientWorkOwnerContext,
  resolveWorkOwnerOrganization,
} from '../lib/work-owner';
import { getObservabilityService } from '../observability';
import {
  getEffectiveUsageDataPolicy,
  getUsageDataPolicy,
} from '../lib/usage-data-policy';

const COUNTED_EVENT_TYPES: ReadonlySet<AgentAuditEventType> =
  new Set<AgentAuditEventType>([
    'worktree_chat',
    'standalone_chat',
    'app_advisor',
    'worktree_plan_chat',
  ]);

const MAX_SEEN_TURN_IDS = 2_000;

interface ReporterLifecycle {
  readonly seen: Set<string>;
  unsubscribe: () => void;
  unsubscribePolicy: () => void;
}

let lifecycle: ReporterLifecycle | null = null;

function turnKeyFor(entryId: string): string {
  return createHash('sha256')
    .update(clampId(entryId, MAX_TELEMETRY_CLIENT_ID_LENGTH), 'utf8')
    .digest('hex');
}

async function ownerOrganizationFor(
  entry: AgentAuditEntry,
): Promise<string | undefined> {
  if (!entry.projectId || !entry.worktreeId) return undefined;
  try {
    const owner = await resolveWorkOwnerOrganization(
      { projectId: entry.projectId, worktreeId: entry.worktreeId },
      ambientWorkOwnerContext,
    );
    return owner.kind === 'organization' ? owner.organizationId : undefined;
  } catch {
    return undefined;
  }
}

async function reportTurn(
  current: ReporterLifecycle,
  entry: AgentAuditEntry,
): Promise<void> {
  const organizationExternalId = await ownerOrganizationFor(entry);
  if (lifecycle !== current) return;
  if (
    !getUsageDataPolicy().allowsForOrganization(
      'activeUseSignal',
      organizationExternalId,
    )
  )
    return;
  await reportDesktopChatTurnActivity({
    turnKey: turnKeyFor(entry.id),
    organizationExternalId,
  });
}

function observeEntry(
  current: ReporterLifecycle,
  entry: AgentAuditEntry,
): void {
  if (entry.status !== 'running') return;
  if (!COUNTED_EVENT_TYPES.has(entry.eventType)) return;
  if (entry.autonomous === true) return;
  if (current.seen.has(entry.id)) return;

  current.seen.add(entry.id);
  if (current.seen.size > MAX_SEEN_TURN_IDS) {
    const oldest = current.seen.values().next().value;
    if (oldest !== undefined) current.seen.delete(oldest);
  }
  if (!getEffectiveUsageDataPolicy().activeUseSignal) return;

  void reportTurn(current, entry).catch(() => undefined);
}

export function initializeProductActivityReporter(): void {
  if (lifecycle) return;
  const current: ReporterLifecycle = {
    seen: new Set(),
    unsubscribe: (): void => undefined,
    unsubscribePolicy: (): void => undefined,
  };
  lifecycle = current;
  current.unsubscribe = getObservabilityService().subscribe((event) => {
    if (event.type !== 'entries') return;
    for (const entry of event.entries) observeEntry(current, entry);
  });
  const unsubscribePolicy = getUsageDataPolicy().subscribe((snapshot) => {
    if (!snapshot.effective.activeUseSignal) clearProductActivityRetryTimers();
  });
  current.unsubscribePolicy = unsubscribePolicy;
}

export function disposeProductActivityReporter(): void {
  const current = lifecycle;
  lifecycle = null;
  if (current) {
    current.unsubscribe();
    current.unsubscribePolicy();
    current.seen.clear();
  }
  clearProductActivityRetryTimers();
}
