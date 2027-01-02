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

async function listShareActivities(): Promise<ShareListedActivity[]> {
  const service = getAutomationsService();
  const callerContext = await captureBackgroundExecutionContext();
  let visible: AutomationsListResponse['activities'];
  if (callerContext === undefined) {
    visible = await service.allActivities();
  } else {
    const context = parseWorkspaceContext(callerContext);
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
      ...(workflowSchedule !== undefined &&
      pipelineMarkerRefusalMessage(workflowSchedule.pipelineId) !== undefined
        ? { workflowAuthorUnknown: true }
        : {}),
    };
  } catch {
    return {};
  }
}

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
