/**
 * CAN-10162 R5, the schedule preflight: what a schedule's runs will meet at
 * the Bot mode gate, before they start. The Bots are the ones the scheduler
 * gives its runs (`scheduleRunAgentAuthor`, so a person's later save of the
 * workflow takes it over as it does at run time); the steps are classed by
 * the executor's own kinds (`pipelineBotModeStepKinds`) and the gate's own
 * rows (`botModeStepRequiredMode`). Interfaces read the facts against each
 * Bot's current mode, so a mode changed after the schedule was saved is
 * seen at once. Nothing here decides a run: the gate still decides each
 * step when it would run, and a step only the run can resolve is counted,
 * never guessed.
 *
 * Read for the windows' schedule list; a definition is classed once per
 * stored revision.
 */
import {
  BOT_MODE_RUN_FACTS_STEPS_MAX,
  type BotModeRunFacts,
  type BotModeRunStep,
} from '@canopy/protocol/bots/bot-mode-step-block';
import {
  authorBotModeOrigins,
  parseBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isBotModeAbove } from '@canopy/protocol/bots/bot-mode';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { pipelineBotModeStepKinds } from '@canopy/execution-engine/node/pipelines/executor/bot-mode-step-kinds';
import { botModeStepRequiredMode } from '../app-advisor/bot-mode-gate';
import {
  isBotModesEnabled,
  isBotModesShellEnabled,
} from '../bots/bot-modes-rollout';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  getStoredPipelineBySource,
  readStoredPipelineRevision,
  withStoredPipelineIndexSnapshot,
} from '../pipelines/pipeline-service';
import {
  scheduledUserPipelineId,
  scheduleRunAgentAuthor,
} from './workflow-schedules';

type StepFacts = Pick<
  BotModeRunFacts,
  'steps' | 'checkedAtRun' | 'wholeRunCheckedAtRun'
>;

/** Classed definitions by pipeline, kept while their stored revision holds. */
const classed = new Map<
  string,
  { readonly key: string; readonly facts: StepFacts }
>();

function classSteps(pipelineId: string): StepFacts {
  const revision = readStoredPipelineRevision(pipelineId);
  const shellEnabled = isBotModesShellEnabled();
  const stamp = revision?.source === 'user' ? String(revision.revision) : '';
  const key = `${stamp}\u0000${String(shellEnabled)}`;
  const cached = classed.get(pipelineId);
  if (cached?.key === key) return cached.facts;
  const stored = getStoredPipelineBySource('user', pipelineId);
  let facts: StepFacts;
  if (!stored.success || !stored.data) {
    // Nothing is known about its steps: the run decides them all.
    facts = { steps: [], checkedAtRun: 0, wholeRunCheckedAtRun: true };
  } else {
    const steps: BotModeRunStep[] = [];
    let checkedAtRun = 0;
    for (const kind of pipelineBotModeStepKinds(
      stored.data.content.jobs,
      createElectronExecutionRuntime(),
    )) {
      if ('checkedAtRun' in kind) {
        checkedAtRun += 1;
        continue;
      }
      const required = botModeStepRequiredMode(kind.step, {
        isShellEnabled: () => shellEnabled,
      });
      if (required.mode === 'read-only') continue;
      const step: BotModeRunStep = {
        name: kind.name,
        actionClass: required.actionClass,
        requiredMode: required.mode,
      };
      if (steps.length < BOT_MODE_RUN_FACTS_STEPS_MAX) {
        steps.push(step);
        continue;
      }
      // Past the cap, a step that needs more replaces one that needs less,
      // so the mode the facts call for is never too low.
      const lower = steps.findIndex((kept) =>
        isBotModeAbove(step.requiredMode, kept.requiredMode),
      );
      if (lower !== -1) steps[lower] = step;
    }
    facts = { steps, checkedAtRun };
  }
  classed.set(pipelineId, { key, facts });
  return facts;
}

/**
 * The facts for one stored schedule, or undefined when no Bot limits its
 * runs (Bot modes are off, a person's schedule) or its runs are not a
 * workflow's: a chat a schedule sends to asks the person itself. A stored
 * set that can't be read is left without facts too; the gate runs it at
 * the Read-only floor, which no Bot's mode lifts, so there is no mode to
 * review.
 */
export function botModeRunFacts(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
): BotModeRunFacts | undefined {
  if (!isBotModesEnabled() || activity.action.type !== 'worktree_pipeline')
    return undefined;
  const origins = parseBotModeOrigins(
    authorBotModeOrigins(scheduleRunAgentAuthor(activity)),
  );
  if (origins.kind !== 'set' || origins.origins.length === 0) return undefined;
  const bots = [...origins.origins];
  const pipelineId = scheduledUserPipelineId(activity);
  // A repository or shared workflow resolves only when its run starts.
  if (pipelineId === undefined)
    return { bots, steps: [], checkedAtRun: 0, wholeRunCheckedAtRun: true };
  return { bots, ...classSteps(pipelineId) };
}

/**
 * The windows' list with each stored schedule's facts. One pass reads the
 * pipeline index once for every lookup, and drops classed definitions of
 * pipelines no stored schedule runs (a scoped list must not evict another
 * context's). A schedule whose facts can't be read is left without them:
 * its runs are decided as ever.
 */
export function withBotModeRunFacts<
  T extends { readonly activities: readonly ScheduledActivity[] },
>(snapshot: T, stored: readonly ScheduledActivity[]): T {
  if (!isBotModesEnabled()) return snapshot;
  const byId = new Map(stored.map((activity) => [activity.id, activity]));
  return withStoredPipelineIndexSnapshot((): T => {
    const used = new Set<string>();
    const activities = snapshot.activities.map((listed): ScheduledActivity => {
      const record = byId.get(listed.id);
      let facts: BotModeRunFacts | undefined;
      if (record !== undefined) {
        try {
          facts = botModeRunFacts(record);
        } catch (error) {
          logMainProcessError(
            'Failed to read a schedule’s Bot mode facts',
            error,
          );
        }
      }
      return withFacts(listed, facts);
    });
    // Prune against every stored schedule, not only the listed ones: a
    // scoped list (the Orchestrator's selected context) must not evict the
    // definitions other contexts' schedules run. A record that can't be read
    // keeps the cache as it is; it never fails the list.
    try {
      for (const record of stored) {
        const pipelineId = scheduledUserPipelineId(record);
        if (pipelineId !== undefined) used.add(pipelineId);
      }
      for (const pipelineId of Array.from(classed.keys()))
        if (!used.has(pipelineId)) classed.delete(pipelineId);
    } catch (error) {
      logMainProcessError('Failed to prune classed Bot mode facts', error);
    }
    return { ...snapshot, activities };
  });
}

/** `activity` with `facts` in place of whatever a listed copy carried. */
function withFacts(
  activity: ScheduledActivity,
  facts: BotModeRunFacts | undefined,
): ScheduledActivity {
  const next: ScheduledActivity = { ...activity };
  delete next.botModeRun;
  return facts === undefined ? next : { ...next, botModeRun: facts };
}
