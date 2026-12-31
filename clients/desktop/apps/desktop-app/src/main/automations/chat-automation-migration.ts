import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  logMainProcessError,
  logMainProcessInfo,
} from '../lib/main-process-logging';
import {
  convertsToOwnedChatPipeline,
  OwnedChatConversionError,
  ownedChatConversionRefusal,
  saveOwnedChatPipeline,
  type OwnedChatConversionFailure,
} from './chat-automation-conversion';
import { recordChatAutomationMigration } from './chat-automation-migration-telemetry';
import type {
  AutomationsService,
  OwnedPipelineReplaceFailure,
} from './service';

export function migratesChatAutomation(activity: ScheduledActivity): boolean {
  return convertsToOwnedChatPipeline(activity);
}

export type ChatAutomationMigrationFailure =
  | OwnedChatConversionFailure
  | 'activity_running'
  | 'not_found'
  | 'automations_write'
  | 'unknown';

export type ChatAutomationNativeReason =
  | 'native_send'
  | 'agent_route'
  | 'agent_settings'
  | 'target_requirement';

export interface ChatAutomationMigrationResult {
  converted: string[];
  failed: string[];
  skipped: string[];
  failureCounts: Record<ChatAutomationMigrationFailure, number>;
  nativeCounts: Record<ChatAutomationNativeReason, number>;
}

class ChatAutomationNotMigratedError extends Error {
  constructor() {
    super('This schedule is no longer migrated.');
    this.name = 'ChatAutomationNotMigratedError';
  }
}

function emptyFailureCounts(): Record<ChatAutomationMigrationFailure, number> {
  return {
    activity_running: 0,
    not_found: 0,
    not_a_chat_action: 0,
    native_send: 0,
    agent_route: 0,
    agent_settings: 0,
    target_requirement: 0,
    pipeline_save: 0,
    owner_not_recorded: 0,
    settings_not_recorded: 0,
    plugins_not_recorded: 0,
    automations_write: 0,
    unknown: 0,
  };
}

function nativeCounts(
  activities: readonly ScheduledActivity[],
): Record<ChatAutomationNativeReason, number> {
  const counts: Record<ChatAutomationNativeReason, number> = {
    native_send: 0,
    agent_route: 0,
    agent_settings: 0,
    target_requirement: 0,
  };
  for (const activity of activities) {
    const refusal = ownedChatConversionRefusal(activity);
    if (refusal !== undefined && refusal !== 'not_a_chat_action')
      counts[refusal] += 1;
  }
  return counts;
}

function failureReason(
  failure: OwnedPipelineReplaceFailure,
): ChatAutomationMigrationFailure | 'skipped' {
  switch (failure.stage) {
    case 'not_found':
    case 'activity_running':
    case 'automations_write':
      return failure.stage;
    case 'changed':
      return 'skipped';
    case 'save':
      if (failure.cause instanceof ChatAutomationNotMigratedError)
        return 'skipped';
      return failure.cause instanceof OwnedChatConversionError
        ? failure.cause.reason
        : 'unknown';
  }
}

const FAILURE_REASONS: readonly ChatAutomationMigrationFailure[] = [
  'activity_running',
  'not_found',
  'not_a_chat_action',
  'native_send',
  'agent_route',
  'agent_settings',
  'target_requirement',
  'pipeline_save',
  'owner_not_recorded',
  'settings_not_recorded',
  'plugins_not_recorded',
  'automations_write',
  'unknown',
];

function failedReasons(
  counts: Record<ChatAutomationMigrationFailure, number>,
): Partial<Record<ChatAutomationMigrationFailure, number>> {
  const reasons: Partial<Record<ChatAutomationMigrationFailure, number>> = {};
  for (const reason of FAILURE_REASONS)
    if (counts[reason] > 0) reasons[reason] = counts[reason];
  return reasons;
}

export async function migrateChatAutomations(
  service: AutomationsService,
): Promise<ChatAutomationMigrationResult> {
  const activities = await service.listActivitiesForChatAutomationMigration();
  const result: ChatAutomationMigrationResult = {
    converted: [],
    failed: [],
    skipped: [],
    failureCounts: emptyFailureCounts(),
    nativeCounts: nativeCounts(activities),
  };
  const candidates = activities.filter(migratesChatAutomation);
  for (const { id } of candidates) {
    const converted = await service.replaceWithOwnedPipeline(
      id,
      async (fresh) => {
        if (!migratesChatAutomation(fresh))
          throw new ChatAutomationNotMigratedError();
        return saveOwnedChatPipeline(fresh);
      },
    );
    if (converted.ok) {
      result.converted.push(id);
      continue;
    }
    const reason = failureReason(converted.failure);
    if (reason === 'skipped') {
      result.skipped.push(id);
      continue;
    }
    result.failed.push(id);
    result.failureCounts[reason] += 1;
  }
  if (candidates.length > 0) {
    logMainProcessInfo('Migrated chat automations to workflows', {
      operation: 'migrate-chat-automations',
      converted: result.converted.length,
      failed: result.failed.length,
      skipped: result.skipped.length,
      failedReasons: failedReasons(result.failureCounts),
    });
    recordChatAutomationMigration(result);
  }
  return result;
}

export interface ChatAutomationMigrationTrigger {
  service: AutomationsService;
}

export function startChatAutomationMigration({
  service,
}: ChatAutomationMigrationTrigger): void {
  void migrateChatAutomations(service).catch((error: unknown) =>
    logMainProcessError('Failed to migrate chat automations', error),
  );
}
