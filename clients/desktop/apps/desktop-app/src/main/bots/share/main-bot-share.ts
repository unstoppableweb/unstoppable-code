/**
 * Main's wiring for sharing a Bot (CAN-9525): the real Bot files, and its
 * routines (CAN-9528), behind `ipc/bot-share.ts`. Loaded on first use, off
 * the startup path. Rule M: it never loads the plugin catalog; plugin
 * references come from the Bot's stored selections.
 */
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import type { BotId } from '@canopy/protocol/chat-targets';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  AutomationsListResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  ownedChatProjector,
  withOwnedChatProjectionPass,
  type OwnedChatProjector,
} from '../../automations/owned-chat-projection';
import { getAutomationsService } from '../../automations/service';
import { captureBackgroundExecutionContext } from '../../services/background-execution-context';
import { readBotInstructions } from '../bot-home';
import { readBotSettings } from '../bot-settings';
import { readVisibleBot } from '../visibility';
import type { ShareListedActivity } from './bot-routines-share';
import {
  buildSharedBotDocument,
  type BuiltSharedBotDocument,
  type SharedBotInclude,
} from './build-shared-bot-document';

/**
 * Every schedule the person may see in the current context, as stored, and
 * each workflow with the Bot its Start chat step targets.
 *
 * Rule O's inputs (CAN-9528): only a workflow whose authorized target names
 * a Bot is projected, in one pass against every stored schedule (one in
 * another context may share its pipeline), and only the projection's
 * `ownedPipeline` and `workflowSchedule` are kept; the stored action stays.
 * A row the target read refused is never projected, so no prompt of a
 * workflow this context can't read is read. A projection that throws leaves
 * its row unprojected, which the collector lists as a workflow.
 *
 * Read only: `listForContext` authorizes each schedule for the caller's
 * context with the read-only check, so opening Share records no install
 * receipts (`list()` would refresh them). Without resource contexts,
 * `list()` shows every stored schedule, as `allActivities()` returns them.
 * Workflow targets come from `withWorkflowTargets`, the authorized
 * projection the Automations page uses, which never fetches or installs a
 * definition.
 */
async function listShareActivities(): Promise<ShareListedActivity[]> {
  const service = getAutomationsService();
  const callerContext = await captureBackgroundExecutionContext();
  let visible: AutomationsListResponse['activities'];
  if (callerContext === undefined) {
    visible = await service.allActivities();
  } else {
    const context = parseWorkspaceContext(callerContext);
    // Fail closed: an unreadable context authorizes nothing.
    if (context === null)
      throw new Error('Couldn’t read the current workspace context.');
    visible = (await service.listForContext(context)).activities;
  }
  const workflows = visible.filter(
    (activity) => activity.action.type === 'worktree_pipeline',
  );
  if (workflows.length === 0) return visible;
  const targeted = await service.withWorkflowTargets(
    { activities: workflows, recentRuns: [] },
    callerContext,
  );
  const targets = new Map(
    targeted.activities.map((activity) => [activity.id, activity.target]),
  );
  const all = await service.allActivities();
  return withOwnedChatProjectionPass(() => {
    const project = ownedChatProjector();
    return visible.map((activity) => {
      const target = targets.get(activity.id);
      // Only the projection below may say what an owned pipeline stands for.
      const { ownedPipeline, workflowSchedule, ...stored } = activity;
      void ownedPipeline;
      void workflowSchedule;
      if (target === undefined) return stored;
      if (target.kind !== 'bot') return { ...stored, target };
      return {
        ...stored,
        target,
        ...ownedChatProjection(project, stored, all),
      };
    });
  });
}

function ownedChatProjection(
  project: OwnedChatProjector,
  activity: ScheduledActivity,
  all: readonly ScheduledActivity[],
): Pick<ScheduledActivity, 'ownedPipeline' | 'workflowSchedule'> {
  try {
    const { ownedPipeline, workflowSchedule } = project(activity, all);
    return {
      ...(ownedPipeline === undefined ? {} : { ownedPipeline }),
      ...(workflowSchedule === undefined ? {} : { workflowSchedule }),
    };
  } catch {
    return {};
  }
}

export function buildMainSharedBotDocument(
  botId: BotId,
  include: SharedBotInclude,
): Promise<BuiltSharedBotDocument> {
  return buildSharedBotDocument(botId, include, {
    readBot: readVisibleBot,
    readInstructions: async (id) => (await readBotInstructions(id)).content,
    readPluginSelections: async (id) =>
      (await readBotSettings(id)).definition.pluginSelections,
    listActivities: listShareActivities,
    // The one install gate (CAN-9523), as the import uses.
    checkInstallable: checkSharedBotDocumentInstallable,
  });
}
