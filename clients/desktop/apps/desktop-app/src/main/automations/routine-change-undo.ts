/**
 * CAN-9953: the person takes back a routine change a Bot made without a card.
 * What the change replaced is kept in the proposal store's undo file; the
 * routine itself is compared and written here, in Electron main, which owns
 * routines.
 *
 * Lock order: nothing here waits on the automation queue while it holds the
 * store's, or the other way round. A proposal holds the store while it waits
 * on the automation queue (CAN-9960), so the reverse would hang both.
 */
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
  BotRoutineUndoView,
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

/** The Bot that made a card-free change, and the chat that shows its line. */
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

/**
 * A digest of what the card and the stale check compare. The author counts by
 * its chat only: every agent write restamps its time, and undoing the newer
 * of two changes must give back the routine the older one left.
 */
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

/** The action as an agent's update without one would save it back. */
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
      // One saved turned off has nothing to turn off.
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
    // A setting that no longer counted is nothing the change replaced, whether
    // the change left it in the workflow or dropped it.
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

/**
 * Keeps what a card-free change replaced. Called only when Always
 * allow skipped the card: any other change keeps nothing and shows no line.
 * `before`
 * is the configuration the Always allow rule judged, which the write proved
 * unchanged in its queue; null for a new routine. The change stays, without a
 * button, if the file can't be written.
 */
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
    // Read before anything is waited for, so it is what the change left.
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
        .catch(() => undefined); // The store logs it.
    return applied;
  } catch {
    logMainProcessWarn('Could not keep what a routine change replaced', {
      operation: 'record-routine-change',
    });
    return undefined;
  }
}

/** A one-time time that has passed: turned on, the routine would run at once. */
function wouldRunAtOnce(schedule: AutomationTrigger, now: Date): boolean {
  return (
    schedule.kind === 'one_time' && Date.parse(schedule.runAt) <= now.getTime()
  );
}

/**
 * Whether the line may turn a paused routine back on. Any routine of the Bot
 * may be paused without a card, so one with more than a plain prompt, or with
 * no organization on record, is opened instead.
 */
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

/** What undoing writes; null when what was kept is no plain routine's. */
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

/**
 * Whether undo may write over the routine as it is now. `done` when every
 * field the change altered holds its old value already. Synchronous: it also
 * runs inside the automation queue, where the ownership read would wait for
 * itself.
 */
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
  // Turned back on with no organization on record, it would join the one
  // selected now.
  if (update.enabled === true && activity.executionContext === undefined)
    return 'undo_gone';
  return (update.enabled ?? details.enabled) &&
    wouldRunAtOnce(update.schedule ?? details.schedule, now)
    ? 'undo_gone'
    : 'write';
}

async function readEntry(
  chatId: string,
  undoId: string,
): Promise<{
  entry: BotRoutineUndoEntry | undefined;
  /** A newer change to the same routine can still be undone. */
  newer: boolean;
  readable: boolean;
}> {
  return (await proposalStore()).run((tx) => {
    const entries = tx.routineUndoEntries;
    const at = entries.findIndex(
      (candidate) => candidate.undoId === undoId && candidate.chatId === chatId,
    );
    const entry = entries[at];
    return Promise.resolve({
      entry,
      newer:
        entry !== undefined &&
        entries
          .slice(at + 1)
          .some(
            (other) =>
              other.routineId === entry.routineId && other.undo !== null,
          ),
      readable: tx.undoReadable,
    });
  });
}

/** What the line of a card-free routine change offers now. */
export async function readRoutineUndo(
  chatId: string,
  undoId: string,
): Promise<BotRoutineUndoView> {
  const { entry } = await readEntry(chatId, undoId);
  if (entry === undefined) return { state: null, error: null };
  if (entry.undo === null) return { state: 'undone', error: null };
  if (entry.undo.kind !== 'pause') return { state: 'available', error: null };
  const activity =
    await getAutomationsService().findActivityForBackgroundAuthorization(
      entry.routineId,
    );
  return {
    state:
      activity === undefined
        ? null
        : canResumeRoutine(
              activity,
              configurationOf(activity),
              entry.botId,
              new Date(),
            )
          ? 'available'
          : 'open',
    error: null,
  };
}

/** Restores the routine, or says why not; nothing is written then. */
async function restoreRoutine(
  entry: BotRoutineUndoEntry,
  undo: BotRoutineUndo,
): Promise<Exclude<Verdict, 'write'> | 'try_again'> {
  const service = getAutomationsService();
  const stored = await service.findActivityForBackgroundAuthorization(
    entry.routineId,
  );
  if (stored === undefined) return 'undo_gone';
  const update = restoringUpdate(entry, undo);
  if (update === null) return 'undo_gone';
  const judged = judgeRoutineUndo(entry, undo, stored, new Date());
  if (judged !== 'write') return judged;
  // Judged again in the queue, over the routine the write would replace.
  const authorize = (fresh: ScheduledActivity): Promise<boolean> =>
    Promise.resolve(
      judgeRoutineUndo(entry, undo, fresh, new Date()) === 'write',
    );
  // The routine's own organization, never the one selected now.
  const callerContext =
    stored.executionContext === undefined
      ? undefined
      : parseWorkspaceContext(stored.executionContext);
  if (callerContext === null) return 'undo_gone';
  const response =
    undo.kind === 'update'
      ? await undoAgentAutomationUpdate(
          update,
          stored,
          { authorize, ...(callerContext ? { callerContext } : {}) },
          service,
        )
      : // On or off alone, as `automation.disable` writes it: the author, the
        // workflow and its saved settings stay.
        await service.update(update, authorize, callerContext, {
          provenance: DESKTOP_SCHEDULE_AUTHOR,
        });
  if (response.ok) return 'done';
  // Refused, so nothing was written: by `authorize`, or by a check of the
  // save's own. What the routine is now says which, not the error's text.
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

/**
 * The person's Undo, Turn off or Resume. Never reachable by an agent: the
 * route admits only this computer's own app window, for the chat that shows
 * the line.
 */
export async function undoRoutineChange(
  chatId: string,
  undoId: string,
): Promise<BotRoutineUndoView> {
  try {
    const { entry, newer, readable } = await readEntry(chatId, undoId);
    if (entry === undefined)
      return { state: null, error: readable ? 'undo_gone' : 'try_again' };
    if (entry.undo === null) return { state: 'undone', error: null };
    // The older of two changes waits for the newer one, as Bot changes do.
    const outcome = newer
      ? 'undo_changed'
      : await restoreRoutine(entry, entry.undo);
    if (outcome !== 'done') return { state: 'available', error: outcome };
    // If this write fails the next click finds the old values and only marks
    // it.
    await (
      await proposalStore()
    ).run((tx) =>
      tx.writeRoutineUndoEntries(
        tx.routineUndoEntries.map((candidate) =>
          candidate.undoId === undoId
            ? { ...candidate, undo: null }
            : candidate,
        ),
      ),
    );
    return { state: 'undone', error: null };
  } catch {
    logMainProcessWarn('Could not undo a routine change', {
      operation: 'undo-routine-change',
    });
    return { state: 'available', error: 'try_again' };
  }
}
