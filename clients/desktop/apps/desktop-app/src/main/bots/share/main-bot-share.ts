/**
 * Main's wiring for sharing a Bot (CAN-9525): the real Bot files, and its
 * routines (CAN-9528), behind `ipc/bot-share.ts`. Loaded on first use, off
 * the startup path. Rule M: it reads the plugin catalog from this computer's
 * cache and never refreshes it.
 */
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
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
import { loadMarketplacesCacheOnly } from '../../plugins/plugin-service';
import { captureBackgroundExecutionContext } from '../../services/background-execution-context';
import { pipelineMarkerRefusalMessage } from '../../pipelines/pipeline-local-metadata-store';
import { readBotInstructions } from '../bot-home';
import { readBotSettings } from '../bot-settings';
import { readVisibleBot } from '../visibility';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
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
 * Workflow targets come from `readShareWorkflow`, the authorized target
 * read the Automations page uses, which never fetches or installs a
 * definition. A workflow whose target is a Bot also carries the stored text
 * that same read authorized (CAN-9550).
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
  const reads = new Map<
    string,
    { target?: WorkflowTarget; storedText?: string }
  >();
  // One at a time, as the Automations page reads them.
  for (const activity of workflows)
    reads.set(
      activity.id,
      await service.readShareWorkflow(activity, callerContext),
    );
  const all = await service.allActivities();
  return withOwnedChatProjectionPass(() => {
    const project = ownedChatProjector();
    return visible.map((activity) => {
      const { target, storedText } = reads.get(activity.id) ?? {};
      // Only the projection below may say what an owned pipeline stands for.
      const { ownedPipeline, workflowSchedule, ...stored } = activity;
      void ownedPipeline;
      void workflowSchedule;
      if (target === undefined) return stored;
      if (target.kind !== 'bot') return { ...stored, target };
      return {
        ...stored,
        target,
        ...(storedText !== undefined ? { workflowText: storedText } : {}),
        ...ownedChatProjection(project, stored, all),
      };
    });
  });
}

function ownedChatProjection(
  project: OwnedChatProjector,
  activity: ScheduledActivity,
  all: readonly ScheduledActivity[],
): Pick<
  ShareListedActivity,
  'ownedPipeline' | 'workflowSchedule' | 'workflowAuthorUnknown'
> {
  try {
    const { ownedPipeline, workflowSchedule } = project(activity, all);
    return {
      ...(ownedPipeline === undefined ? {} : { ownedPipeline }),
      ...(workflowSchedule === undefined ? {} : { workflowSchedule }),
      // While an agent's save is not yet recorded, its runs are refused.
      ...(workflowSchedule !== undefined &&
      pipelineMarkerRefusalMessage(workflowSchedule.pipelineId) !== undefined
        ? { workflowAuthorUnknown: true }
        : {}),
    };
  } catch {
    return {};
  }
}

/** Rule M: the cached catalog, or null when it was never refreshed here. */
async function readCachedMarketplaces(): Promise<
  readonly MarketplaceInfo[] | null
> {
  const cache = await loadMarketplacesCacheOnly();
  return cache.success &&
    cache.data !== undefined &&
    cache.data.lastRefreshed !== ''
    ? cache.data.marketplaces
    : null;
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
    readMarketplaces: readCachedMarketplaces,
    listActivities: listShareActivities,
    // The one install gate (CAN-9523), as the import uses.
    checkInstallable: checkSharedBotDocumentInstallable,
  });
}

/**
 * CAN-9910: the copies one core-daemon share call may need, one per
 * include choice, built read-only from one read of the Bot's files, its
 * routines and the cached catalog. Each build runs the one install gate.
 */
export async function buildMainSharedBotDocuments(
  botId: BotId,
  includes: readonly SharedBotInclude[],
): Promise<
  ReadonlyArray<{
    readonly include: SharedBotInclude;
    readonly built: PromiseSettledResult<BuiltSharedBotDocument>;
  }>
> {
  const once = <T>(read: () => Promise<T>): (() => Promise<T>) => {
    let value: Promise<T> | null = null;
    return () => (value ??= read());
  };
  const readBot = once(() => readVisibleBot(botId));
  const readInstructions = once(
    async () => (await readBotInstructions(botId)).content,
  );
  const readPluginSelections = once(
    async () => (await readBotSettings(botId)).definition.pluginSelections,
  );
  const listActivities = once(listShareActivities);
  const readMarketplaces = once(readCachedMarketplaces);
  const built: Array<{
    readonly include: SharedBotInclude;
    readonly built: PromiseSettledResult<BuiltSharedBotDocument>;
  }> = [];
  // One at a time: the reads are shared, and each build is quick after them.
  for (const include of includes) {
    const [result] = await Promise.allSettled([
      buildSharedBotDocument(botId, include, {
        readBot: () => readBot(),
        readInstructions: () => readInstructions(),
        readPluginSelections: () => readPluginSelections(),
        readMarketplaces,
        listActivities,
        checkInstallable: checkSharedBotDocumentInstallable,
      }),
    ]);
    built.push({ include, built: result });
  }
  return built;
}
