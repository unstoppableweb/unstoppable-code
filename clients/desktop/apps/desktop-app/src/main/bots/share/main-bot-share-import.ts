import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { SharedBotSource } from '@canopy/protocol/bots/share-desktop';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import { readPersonCredential } from '../../canopy-cloud/person-credential';
import { getPublicBotShareSnapshot } from '../../canopy-cloud/public-share-client';
import { readBotSettingsForArchive } from '../bot-settings';
import { isBotsExperimentEnabled } from '../gate';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import type {
  AutomationCreateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { PERSON_WORKFLOW_ACTOR } from '@canopy/protocol/pipelines';
import type {
  SharedBotRoutineCreate,
  SharedBotRoutineKey,
} from '@canopy/core-runtime/node/bots/share/routine-install';
import {
  SHARED_WORKFLOW_OWNER,
  type SharedBotWorkflowRoutineDependencies,
} from './bot-workflow-routine-install';
import { readVisibleBots } from '../visibility';
import { botShareClient } from './bot-share-client';
import {
  type FetchedSharedBot,
  type SharedBotPluginsOnComputer,
  sharedBotCloudId,
} from './import-shared-bot';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { SharedBotPluginOutcome } from '@canopy/protocol/bots/share-desktop';

export async function resolveSharedBotPluginsCacheOnly(
  refs: readonly ShareablePluginRef[],
): Promise<SharedBotPluginsOnComputer | null> {
  if (refs.length === 0)
    return { missingRefs: [], uninstallableRefs: [], present: [] };
  const [plugins, skills, lock, resolution] = await Promise.all([
    import('../../plugins/plugin-service'),
    import('../../skills/skill-service'),
    import('../../skills/lock-file'),
    import('../../plugins/shareable-plugin-resolution'),
  ]);
  const lockRead = lock.readLockFileStatus();
  if (lockRead.status !== 'ok' && lockRead.status !== 'missing') return null;
  const installedSkills = skills.loadSkills();
  if (!installedSkills.success || installedSkills.data === undefined)
    return null;
  const cache = await plugins.loadMarketplacesCacheOnly();
  if (!cache.success || cache.data === undefined) return null;
  if (
    cache.data.lastRefreshed === '' &&
    refs.some((ref) => ref.type !== 'skill')
  )
    return null;
  const missing: ShareablePluginRef[] = [];
  const present: Array<SharedBotPluginsOnComputer['present'][number]> = [];
  const catalog = await resolution.importablePluginCatalog(
    refs,
    {
      skills: installedSkills.data,
      marketplaces: cache.data.marketplaces,
    },
    await plugins.readRefusedSharedPlugins(),
  );
  for (const match of resolution.resolveShareablePluginRefs(refs, catalog)) {
    const key = getShareablePluginRefKey(match.ref);
    if (match.matchState === 'unmatched') missing.push(match.ref);
    else present.push({ key, selection: match.selection });
  }
  return {
    missingRefs: missing.map(getShareablePluginRefKey),
    uninstallableRefs: resolution.uninstallablePluginRefs(missing, catalog),
    present,
  };
}

export async function installSharedBotPlugins(
  refs: readonly ShareablePluginRef[],
  signal?: AbortSignal,
): Promise<readonly SharedBotPluginOutcome[]> {
  if (refs.length === 0) return [];
  if (signal?.aborted) {
    return refs.map((ref): SharedBotPluginOutcome => ({
      key: getShareablePluginRefKey(ref),
      outcome: 'failed',
      reason: 'install_failed',
    }));
  }
  const [prepare, handlers, plugins, skills, inventory, skillEvents] =
    await Promise.all([
      import('../../plugins/workspace-template-import'),
      import('../../plugins/plugin-handlers'),
      import('../../plugins/plugin-service'),
      import('../../skills/skill-service'),
      import('../../plugins/invocable-inventory-service'),
      import('../../skills/skill-change-events'),
    ]);
  if (signal?.aborted) {
    return refs.map((ref): SharedBotPluginOutcome => ({
      key: getShareablePluginRefKey(ref),
      outcome: 'failed',
      reason: 'install_failed',
    }));
  }
  const abortError = (): Error => new Error('Plugin installation cancelled.');
  const outcomes: readonly SharedBotPluginOutcome[] = await prepare
    .prepareDesktopWorkspaceTemplateRefs(
      refs,
      {
        addMarketplace: (repo) => {
          if (signal?.aborted) return Promise.reject(abortError());
          return handlers.addMarketplaceForCaller(repo);
        },
        installPlugin: (marketplaceId, pluginName, sourceUrl, revision) => {
          if (signal?.aborted) return Promise.reject(abortError());
          return handlers.installPluginForImport({
            marketplaceId,
            pluginName,
            sourceUrl,
            revision,
            remote: true,
          });
        },
        installSkills: (...args) => {
          if (signal?.aborted) return Promise.reject(abortError());
          return skills.installSkillsReporting(...args);
        },
        recordShared: (...args) => {
          if (signal?.aborted) return Promise.reject(abortError());
          return plugins.recordSharedPluginRefs(...args);
        },
      },
      { keepExistingSkills: true },
    )
    .catch((error: unknown) =>
      error instanceof prepare.SharedRefInstallError
        ? error.outcomes
        : refs.map((ref): SharedBotPluginOutcome => ({
            key: getShareablePluginRefKey(ref),
            outcome: 'failed',
            reason: 'install_failed',
          })),
    );
  if (outcomes.some((row) => row.outcome === 'installed')) {
    inventory.refreshInvocableInventoryAfterMutation('bots:share:import');
    skillEvents.notifyRenderersSkillsChanged();
  }
  return outcomes;
}

export async function currentPersonAccount(): Promise<string | null> {
  return (await readPersonCredential())?.account ?? null;
}

export async function fetchSharedBot(
  source: SharedBotSource,
): Promise<FetchedSharedBot> {
  if (source.kind === 'public') {
    const linkId = source.linkId ?? source.externalId;
    const snapshot = await getPublicBotShareSnapshot(linkId);
    return {
      source: { kind: 'public', externalId: snapshot.externalId, linkId },
      document: snapshot.bot,
      contentHash: snapshot.contentHash,
      authorUsername: snapshot.authorUsername,
      reader: null,
    };
  }
  const credential = await readPersonCredential();
  if (credential === null)
    throw new CanopyCloudClientError(
      'missing-api-key',
      'Log in to read this shared Bot.',
    );
  const detail = await botShareClient.get(
    source.sharedBotId,
    credential.context,
  );
  return {
    source,
    document: detail.bot,
    contentHash: detail.contentHash,
    authorUsername: null,
    reader: credential.account,
  };
}

export async function listCloudBotIdsHere(): Promise<string[]> {
  const ids: string[] = [];
  for (const bot of await readVisibleBots()) {
    if (bot.kind !== 'custom' || bot.botId === APP_ADVISOR_BOT_ID) continue;
    const { installedFrom, share } = await readBotSettingsForArchive(
      bot.botId,
      { strictRead: true, strictProvenance: true },
    );
    if (installedFrom !== null)
      ids.push(sharedBotCloudId(installedFrom.source));
    if (share !== null) ids.push(share.sharedBotId);
  }
  return ids;
}

async function findSharedBotRoutine(key: SharedBotRoutineKey): Promise<{
  readonly routine: ScheduledActivity | undefined;
  readonly activities: readonly ScheduledActivity[];
}> {
  const { getAutomationsService } = await import('../../automations/service');
  const activities = await getAutomationsService().allActivities();
  return {
    activities,
    routine: activities.find(
      (activity) =>
        activity.sharedBotImport?.importKey === key.importKey &&
        activity.sharedBotImport.sharedRoutineId === key.sharedRoutineId,
    ),
  };
}

export const sharedWorkflowStores: Omit<
  SharedBotWorkflowRoutineDependencies,
  'createRoutine'
> = {
  hasRoutine: async (key) =>
    (await findSharedBotRoutine(key)).routine !== undefined,
  readPipeline: async (pipelineId) => {
    const [{ getStoredPipelineBySource }, { readUserPipelineMetadata }] =
      await Promise.all([
        import('../../pipelines/pipeline-service'),
        import('../../pipelines/pipeline-local-metadata-store'),
      ]);
    const metadata = await readUserPipelineMetadata(pipelineId, 'ownership');
    if (!metadata) throw new Error('Workflow owners are unreadable.');
    const stored = getStoredPipelineBySource('user', pipelineId);
    if (!stored.success || !stored.data) return null;
    return {
      rawContent: stored.data.rawContent,
      owner: metadata.owner,
    };
  },
  savePipeline: async ({ pipelineId, name, rawContent }) => {
    const [
      { parsePipelineText },
      { saveUserPipeline },
      { AUTOMATION_PIPELINE_CALLER },
      { markUserPipelineInstalledCopy },
    ] = await Promise.all([
      import('@canopy/execution-engine/pipelines/parse-pipeline'),
      import('../../canopy-runtime/pipeline-definition-dispatch'),
      import('../../automations/chat-automation-conversion'),
      import('../../pipelines/pipeline-local-metadata-store'),
    ]);
    if (!(await markUserPipelineInstalledCopy(pipelineId)))
      throw new Error("A shared workflow couldn't be marked as installed.");
    await saveUserPipeline(
      {
        createId: pipelineId,
        name,
        description: '',
        icon: '',
        content: parsePipelineText(rawContent),
        rawContent,
        owner: { owner: SHARED_WORKFLOW_OWNER, agentAuthor: null },
      },
      AUTOMATION_PIPELINE_CALLER,
      {
        author: null,
        owner: SHARED_WORKFLOW_OWNER,
        provenance: { actor: PERSON_WORKFLOW_ACTOR, via: 'desktop' },
      },
    );
  },
  claimPipeline: async (key, pipelineId) => {
    const { routine, activities } = await findSharedBotRoutine(key);
    await claimSharedWorkflow(activities, routine, pipelineId);
  },
};

export async function claimSharedWorkflow(
  activities: readonly ScheduledActivity[],
  routine: ScheduledActivity | undefined,
  pipelineId: string,
): Promise<void> {
  if (routine === undefined) throw new Error('No shared routine to claim.');
  const { claimPipelineForSchedule } =
    await import('../../automations/workflow-schedules');
  if (
    (await claimPipelineForSchedule(activities, routine, pipelineId)) ===
    'failed'
  )
    throw new Error("The routine's claim on its workflow wasn't recorded.");
}

function isValidatedAutomationCreateRequest(
  value: unknown,
): value is AutomationCreateRequest {
  return validateAutomationCreateRequest(value) === null;
}

export async function createSharedBotRoutineFromWire(
  rawRequest: unknown,
  key: SharedBotRoutineKey,
  signal?: AbortSignal,
): Promise<SharedBotRoutineCreate> {
  if (signal?.aborted) return 'refused';
  if (!isValidatedAutomationCreateRequest(rawRequest)) return 'refused';
  return createSharedBotRoutine(rawRequest, key, signal);
}

export async function createSharedBotRoutine(
  request: AutomationCreateRequest,
  key: SharedBotRoutineKey,
  signal?: AbortSignal,
): Promise<SharedBotRoutineCreate> {
  if (signal?.aborted) return 'refused';
  const { getAutomationsService } = await import('../../automations/service');
  if (signal?.aborted) return 'refused';
  let labsOff = false;
  const created = await getAutomationsService().create(request, {
    agentAuthor: null,
    sharedBotImport: key,
    authorize: () => {
      if (signal?.aborted) return Promise.resolve(false);
      labsOff = !isBotsExperimentEnabled();
      return Promise.resolve(!labsOff);
    },
  });
  if (!created.ok) return labsOff ? 'labs_off' : 'refused';
  if (key.turnOn === true && !signal?.aborted) {
    const { convertCreatedSharedBotRoutine } =
      await import('../../automations/chat-automation-save');
    await convertCreatedSharedBotRoutine(created);
  }
  return 'saved';
}
