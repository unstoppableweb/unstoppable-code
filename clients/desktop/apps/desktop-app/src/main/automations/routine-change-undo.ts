import { createHash, randomUUID } from 'node:crypto';
import {
  allowedBotRoutineAction,
  BOT_ROUTINE_EXTRA_KEYS,
  definedKeys,
  plainBotRoutine,
} from '@canopy/desktop-shared/lib/bot-always-allow';
import {
  validateAutomationActionForWrite,
  validateAutomationTrigger,
} from '@canopy/desktop-shared/lib/automations';
import type {
  RoutineChangeApplied,
  RoutineChangedField,
} from '@canopy/desktop-shared/lib/bot-proposals';
import type {
  AutomationAction,
  AutomationMutationResponse,
  AutomationTrigger,
  AutomationUpdateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type {
  BotRoutineUndo,
  BotRoutineUndoEntry,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { BotProposalStore } from '@canopy/core-runtime/node/bots/proposal-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  OWNED_PIPELINE_SHARED_FOR_AGENT,
  undoAgentAutomationUpdate,
} from './chat-automation-save';
import { withNativeGrantAuthority } from './chat-automation-native-grant';
import {
  scheduleApprovalConfiguration,
  withResolvedWorktreeReferences,
  type ScheduleApprovalConfiguration,
} from './owned-chat-projection';
import { DESKTOP_SCHEDULE_AUTHOR } from './schedule-provenance';
import {
  automationActionWithCurrentWorktreeReferences,
  getAutomationsService,
} from './service';

export type { RoutineChangeApplied };

export interface RoutineChangeMaker {
  chatId: string;
  botId: BotRoutineUndoEntry['botId'];
}

function same(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

function configurationOf(
  activity: ScheduledActivity,
): ScheduleApprovalConfiguration {
  return withResolvedWorktreeReferences(
    scheduleApprovalConfiguration(activity),
    automationActionWithCurrentWorktreeReferences,
  );
}

function definitionSha256(
  activity: ScheduledActivity,
  { details, binding }: ScheduleApprovalConfiguration,
): string {
  return createHash('sha256')
    .update(
      stableStringify({
        details,
        binding: { ...binding, agentAuthor: activity.agentAuthor?.chat },
      }),
    )
    .digest('hex');
}

function savedBackAction({
  details,
  binding,
}: ScheduleApprovalConfiguration): AutomationAction {
  const { action } = details;
  return action.type === 'app_advisor_prompt' &&
    binding.action.type === 'worktree_pipeline'
    ? withNativeGrantAuthority(action, binding.keptSettings)
    : action;
}

function undoOf(
  before: ScheduleApprovalConfiguration | null,
  activity: ScheduledActivity,
): { undo: BotRoutineUndo | null; changed: RoutineChangedField[] } {
  const after = configurationOf(activity);
  const digest = definitionSha256(activity, after);
  if (before === null)
    return {
      undo: after.details.enabled
        ? { kind: 'create', definitionSha256: digest }
        : null,
      changed: [],
    };
  const { details } = after;
  const judged = withResolvedWorktreeReferences(
    before,
    automationActionWithCurrentWorktreeReferences,
  );
  const saved = savedBackAction(judged);
  const old = {
    ...judged.details,
    action: same(judged.details.action, details.action)
      ? details.action
      : saved,
  };
  const restores: Extract<BotRoutineUndo, { kind: 'update' }>['before'] = {
    ...(old.name === details.name ? {} : { name: old.name }),
    ...(old.enabled === details.enabled ? {} : { enabled: old.enabled }),
    ...(same(old.schedule, details.schedule)
      ? {}
      : { schedule: { ...old.schedule } }),
    ...(same(old.action, details.action) ? {} : { action: { ...old.action } }),
  };
  const promptOf = (action: AutomationAction): string | undefined =>
    'prompt' in action ? action.prompt : undefined;
  const changed: RoutineChangedField[] = [
    ...(restores.name === undefined ? [] : (['name'] as const)),
    ...(restores.schedule === undefined ? [] : (['schedule'] as const)),
    ...(restores.action === undefined
      ? []
      : promptOf(old.action) === promptOf(details.action)
        ? (['settings'] as const)
        : (['prompt'] as const)),
    ...(restores.enabled === undefined ? [] : (['enabled'] as const)),
  ];
  if (changed.length === 0) return { undo: null, changed };
  return {
    undo:
      changed.length === 1 && restores.enabled === true
        ? { kind: 'pause', definitionSha256: digest }
        : { kind: 'update', definitionSha256: digest, before: restores },
    changed,
  };
}

async function proposalStore(): Promise<BotProposalStore> {
  const { getFallbackBotProposalStore } =
    await import('../lib/daemon-bots-route');
  return getFallbackBotProposalStore();
}

export async function recordRoutineChange(
  by: RoutineChangeMaker,
  before: ScheduleApprovalConfiguration | null | undefined,
  response: AutomationMutationResponse,
): Promise<RoutineChangeApplied | undefined> {
  if (before === undefined || !response.ok || !response.activity)
    return undefined;
  const { activity } = response;
  const undoId = `routine_undo_${randomUUID()}`;
  try {
    const { undo, changed } = undoOf(before, activity);
    if (before !== null && changed.length === 0) return undefined;
    const applied: RoutineChangeApplied = {
      undoId,
      change:
        before === null
          ? 'create'
          : undo?.kind === 'pause'
            ? 'pause'
            : 'update',
      changed,
    };
    if (undo !== null)
      await (
        await proposalStore()
      )
        .run((tx) =>
          tx.writeRoutineUndoEntries([
            ...tx.routineUndoEntries,
            {
              undoId,
              ...by,
              routineId: activity.id,
              appliedAt: tx.now.toISOString(),
              undo,
            },
          ]),
        )
        .catch(() => undefined);
    return applied;
  } catch {
    logMainProcessWarn('Could not keep what a routine change replaced', {
      operation: 'record-routine-change',
    });
    return undefined;
  }
}

function wouldRunAtOnce(schedule: AutomationTrigger, now: Date): boolean {
  return (
    schedule.kind === 'one_time' && Date.parse(schedule.runAt) <= now.getTime()
  );
}

function canResumeRoutine(
  activity: ScheduledActivity,
  { details, binding }: ScheduleApprovalConfiguration,
  botId: string,
  now: Date,
): boolean {
  return (
    plainBotRoutine(
      {
        action: details.action,
        keptKeys: definedKeys(binding.keptSettings ?? {}),
      },
      botId,
    ) &&
    !activity.ifCommand?.trim() &&
    BOT_ROUTINE_EXTRA_KEYS.every((key) => activity[key] === undefined) &&
    activity.executionContext !== undefined &&
    !wouldRunAtOnce(details.schedule, now)
  );
}

const isTrigger = (value: unknown): value is AutomationTrigger =>
  validateAutomationTrigger(value) === null;
const isAction = (value: unknown): value is AutomationAction =>
  validateAutomationActionForWrite(value) === null;

function restoringUpdate(
  entry: BotRoutineUndoEntry,
  undo: BotRoutineUndo,
): AutomationUpdateRequest | null {
  const id = entry.routineId;
  if (undo.kind !== 'update') return { id, enabled: undo.kind === 'pause' };
  const { schedule, action, ...rest } = undo.before;
  if (schedule !== undefined && !isTrigger(schedule)) return null;
  if (
    action !== undefined &&
    !(isAction(action) && allowedBotRoutineAction(action, entry.botId))
  )
    return null;
  return {
    id,
    ...rest,
    ...(schedule === undefined ? {} : { schedule }),
    ...(action === undefined ? {} : { action }),
  };
}

type Verdict = 'write' | 'done' | 'undo_changed' | 'undo_gone';

function judgeRoutineUndo(
  entry: BotRoutineUndoEntry,
  undo: BotRoutineUndo,
  activity: ScheduledActivity,
  now: Date,
): Verdict {
  const update = restoringUpdate(entry, undo);
  if (update === null) return 'undo_gone';
  const current = configurationOf(activity);
  const { details } = current;
  const { id: _id, ...fields } = update;
  void _id;
  if (Object.entries(fields).every(([key, value]) => same(value, details[key])))
    return 'done';
  if (definitionSha256(activity, current) !== undo.definitionSha256)
    return 'undo_changed';
  if (undo.kind === 'create') return 'write';
  if (undo.kind === 'pause')
    return canResumeRoutine(activity, current, entry.botId, now)
      ? 'write'
      : 'undo_gone';
  if (update.enabled === true && activity.executionContext === undefined)
    return 'undo_gone';
  return (update.enabled ?? details.enabled) &&
    wouldRunAtOnce(update.schedule ?? details.schedule, now)
    ? 'undo_gone'
    : 'write';
}

async function restoreRoutine(
  entry: BotRoutineUndoEntry,
  undo: BotRoutineUndo,
  signal?: AbortSignal,
): Promise<Exclude<Verdict, 'write'> | 'try_again'> {
  if (signal?.aborted) return 'try_again';
  const service = getAutomationsService();
  const stored = await service.findActivityForBackgroundAuthorization(
    entry.routineId,
  );
  if (signal?.aborted) return 'try_again';
  if (stored === undefined) return 'undo_gone';
  const update = restoringUpdate(entry, undo);
  if (update === null) return 'undo_gone';
  const judged = judgeRoutineUndo(entry, undo, stored, new Date());
  if (judged !== 'write') return judged;
  const authorize = (fresh: ScheduledActivity): Promise<boolean> =>
    Promise.resolve(
      !signal?.aborted &&
        judgeRoutineUndo(entry, undo, fresh, new Date()) === 'write',
    );
  const callerContext =
    stored.executionContext === undefined
      ? undefined
      : parseWorkspaceContext(stored.executionContext);
  if (callerContext === null) return 'undo_gone';
  if (signal?.aborted) return 'try_again';
  const response =
    undo.kind === 'update'
      ? await undoAgentAutomationUpdate(
          update,
          stored,
          { authorize, ...(callerContext ? { callerContext } : {}) },
          service,
        )
      : await service.update(update, authorize, callerContext, {
          provenance: DESKTOP_SCHEDULE_AUTHOR,
        });
  if (response.ok) return 'done';
  if (signal?.aborted) return 'try_again';
  const latest = await service.findActivityForBackgroundAuthorization(
    entry.routineId,
  );
  const now =
    latest === undefined
      ? 'undo_gone'
      : judgeRoutineUndo(entry, undo, latest, new Date());
  if (now !== 'write') return now;
  return response.error === OWNED_PIPELINE_SHARED_FOR_AGENT
    ? 'undo_gone'
    : 'try_again';
}

export async function canResumeRoutineForDaemon(
  botId: BotRoutineUndoEntry['botId'],
  routineId: string,
): Promise<'available' | 'open' | null> {
  const activity =
    await getAutomationsService().findActivityForBackgroundAuthorization(
      routineId,
    );
  if (activity === undefined) return null;
  return canResumeRoutine(
    activity,
    configurationOf(activity),
    botId,
    new Date(),
  )
    ? 'available'
    : 'open';
}

export async function restoreRoutineForDaemon(
  entry: Omit<BotRoutineUndoEntry, 'undo'> & { readonly undo: BotRoutineUndo },
  signal?: AbortSignal,
): Promise<Exclude<Verdict, 'write'> | 'try_again'> {
  return getAutomationsService().whileEditingSchedule(entry.routineId, () =>
    restoreRoutine(entry, entry.undo, signal),
  );
}
