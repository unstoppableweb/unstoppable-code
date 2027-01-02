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
  if (pipelineId === undefined)
    return { bots, steps: [], checkedAtRun: 0, wholeRunCheckedAtRun: true };
  return { bots, ...classSteps(pipelineId) };
}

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

function withFacts(
  activity: ScheduledActivity,
  facts: BotModeRunFacts | undefined,
): ScheduledActivity {
  const next: ScheduledActivity = { ...activity };
  delete next.botModeRun;
  return facts === undefined ? next : { ...next, botModeRun: facts };
}
