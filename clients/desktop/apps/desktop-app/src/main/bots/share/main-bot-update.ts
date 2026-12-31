import { createHash } from 'node:crypto';
import { createSharedBotUpdateReporter } from '@canopy/core-runtime/node/bots/bot-home';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import type {
  BotSharedUpdateApplyResult,
  BotSharedUpdateReviewResult,
  CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { SharedBotSource } from '@canopy/protocol/bots/share-desktop';
import { botNamesFor } from '@canopy/protocol/ui-labels';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import type {
  AutomationCreateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  getStoredPipelineIndexEntry,
  inspectStoredPipelineDocument,
  removeUnlistedStoredPipelineDocument,
} from '@canopy/execution-engine/pipelines/store';
import { PERSON_WORKFLOW_ACTOR } from '@canopy/protocol/pipelines';
import { firesLocally } from '../../automations/cloud-schedules';
import {
  markUserPipelineInstalledCopy,
  readUserPipelineMetadata,
  readUserPipelineMetadataEntries,
  type PipelineLocalMetadata,
} from '../../pipelines/pipeline-local-metadata-store';
import { withPipelineScheduleGuard } from '../../pipelines/pipeline-schedule-guard';
import {
  getBotSettingsStore,
  readBotSettings,
  updateInstalledFrom,
} from '../bot-settings';
import {
  assertCustomBotHomeAvailable,
  flushBotInstructionsDurably,
  readBotInstructions,
  saveBotInstructions,
} from '../bot-home';
import { BotRegistryError, getBotRegistryStore } from '../store-runtime';
import { isBotsExperimentEnabled } from '../gate';
import { notifyBotUpdatesChanged } from '../registry-change-events';
import { readVisibleBot, readVisibleBots } from '../visibility';
import type {
  CopyRoutine,
  SharedBotApplyDependencies,
  SharedBotWorkflowApplyDependencies,
} from './bot-update-apply';
import type * as PipelineDispatch from '../../canopy-runtime/pipeline-definition-dispatch';
import type { LocalBotCopy, ProjectedRoutineFields } from './bot-update-diff';
import type { SharedBotUpdateChecker } from './bot-update';
import { provenance } from './import-shared-bot';
import { sharedBotUpdateLogic } from './shared-bot-update-logic-lazy';
import {
  installSharedBotWorkflowRoutine,
  passesSharedWorkflowGate,
  SHARED_WORKFLOW_OWNER,
  sharedWorkflowPipelineId,
} from './bot-workflow-routine-install';
import {
  claimSharedWorkflow,
  currentPersonAccount,
  fetchSharedBot,
  sharedWorkflowStores,
} from './main-bot-share-import';

async function listCopyRoutines(botId: BotId): Promise<CopyRoutine[]> {
  const { getAutomationsService } = await import('../../automations/service');
  const { activities } = await getAutomationsService().list();
  const routines: CopyRoutine[] = [];
  for (const activity of activities) {
    const key = activity.sharedBotImport;
    if (
      key === undefined ||
      activity.action.type !== 'app_advisor_prompt' ||
      activity.action.botId !== botId
    )
      continue;
    routines.push({
      id: activity.id,
      sharedRoutineId: key.sharedRoutineId,
      fields: activity,
    });
  }
  return routines;
}

async function routineWriteGate(botId: BotId): Promise<boolean> {
  try {
    await assertCustomBotHomeAvailable(botId);
    return true;
  } catch {
    return false;
  }
}

function isCopyRoutine(
  botId: BotId,
  activity: { readonly action: { readonly type: string; botId?: string } },
): boolean {
  return (
    activity.action.type === 'app_advisor_prompt' &&
    activity.action.botId === botId
  );
}

const chatDependencies: Omit<
  SharedBotApplyDependencies,
  'listRoutines' | 'workflows' | 'provenance'
> = {
  updateInstalledFrom,
  readIdentity: async (botId) => {
    const bot = await readVisibleBot(botId);
    return {
      name: bot.name,
      description: bot.description,
      glyph: bot.glyph,
      revision: bot.revision,
    };
  },
  updateIdentity: async (botId, revision, patch) => {
    try {
      await getBotRegistryStore().update(botId, revision, patch);
      return 'ok';
    } catch (error) {
      if (
        error instanceof BotRegistryError &&
        (error.reason === 'name_conflict' ||
          error.reason === 'revision_conflict')
      )
        return error.reason;
      throw error;
    }
  },
  readInstructions: readBotInstructions,
  saveInstructions: async (botId, request) => {
    await saveBotInstructions(botId, request);
  },
  flushInstructions: flushBotInstructionsDurably,
  createRoutine: async (botId, request, key) => {
    const { getAutomationsService } = await import('../../automations/service');
    const created = await getAutomationsService().create(request, {
      agentAuthor: null,
      sharedBotImport: key,
      authorize: () => routineWriteGate(botId),
    });
    return created.ok;
  },
  rewriteRoutine: async (botId, id, request: AutomationCreateRequest) => {
    const { getAutomationsService } = await import('../../automations/service');
    const updated = await getAutomationsService().update(
      {
        id,
        name: request.name,
        schedule: request.schedule,
        action: request.action,
        enabled: false,
      },
      async (activity) =>
        isCopyRoutine(botId, activity) && (await routineWriteGate(botId)),
      undefined,
      { sharedBotUpdate: true },
    );
    return updated.ok;
  },
  deleteRoutine: async (botId, id) => {
    const { getAutomationsService } = await import('../../automations/service');
    let refused = false;
    const deleted = await getAutomationsService().delete({ id }, async () => {
      refused = !(await routineWriteGate(botId));
      return !refused;
    });
    return deleted.ok || (!refused && deleted.error === 'Activity not found.');
  },
  now: () => new Date(),
};

function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function workflowMetadata(
  pipelineId: string,
): Promise<PipelineLocalMetadata> {
  const metadata = await readUserPipelineMetadata(pipelineId, 'ownership');
  if (!metadata) throw new Error('Workflow owners are unreadable.');
  return metadata;
}

function holdsText(pipelineId: string, hash: string): boolean {
  const stored = inspectStoredPipelineDocument(pipelineId);
  return stored.kind === 'stored' && textHash(stored.rawContent) === hash;
}

async function workflowWriter(): Promise<
  Pick<typeof PipelineDispatch, 'saveUserPipeline' | 'deleteUserPipeline'> & {
    readonly caller: CanopyCallerDescriptor;
  }
> {
  const [dispatch, { AUTOMATION_PIPELINE_CALLER }] = await Promise.all([
    import('../../canopy-runtime/pipeline-definition-dispatch'),
    import('../../automations/chat-automation-conversion'),
  ]);
  return { ...dispatch, caller: AUTOMATION_PIPELINE_CALLER };
}

function copyWorkflowId(
  botId: BotId,
  { action, sharedBotImport: key }: ScheduledActivity,
): string | undefined {
  if (key === undefined || !('pipelineId' in action)) return undefined;
  const pipelineId = sharedWorkflowPipelineId(botId, key.sharedRoutineId);
  return runsWorkflow({ action }, pipelineId) ? pipelineId : undefined;
}

function runsWorkflow(
  { action }: Pick<ScheduledActivity, 'action'>,
  pipelineId: string,
): boolean {
  return (
    action.type === 'worktree_pipeline' &&
    action.pipelineId === pipelineId &&
    (action.pipelineSource === undefined || action.pipelineSource === 'user')
  );
}

function isParked(activity: ScheduledActivity): boolean {
  return (
    !activity.enabled &&
    activity.reviewHold !== undefined &&
    firesLocally(activity)
  );
}

async function listCopyWorkflows(botId: BotId): Promise<CopyRoutine[]> {
  const { getAutomationsService } = await import('../../automations/service');
  const routines: CopyRoutine[] = [];
  const activities = await getAutomationsService().allActivities();
  const entries = await readUserPipelineMetadataEntries(
    activities.flatMap((activity) => copyWorkflowId(botId, activity) ?? []),
    'ownership',
  );
  if (!entries) throw new Error('Workflow owners are unreadable.');
  for (const activity of activities) {
    const pipelineId = copyWorkflowId(botId, activity);
    if (pipelineId === undefined || activity.sharedBotImport === undefined)
      continue;
    const stored = inspectStoredPipelineDocument(pipelineId);
    if (stored.kind === 'unreadable')
      throw new Error('A shared workflow is unreadable.');
    const { id, name, schedule, action } = activity;
    routines.push({
      id,
      sharedRoutineId: activity.sharedBotImport.sharedRoutineId,
      fields: {
        name,
        schedule,
        action,
        workflow: {
          contentHash:
            stored.kind === 'stored' ? textHash(stored.rawContent) : null,
          owner: entries.get(pipelineId)?.owner,
        },
      },
    });
  }
  return routines;
}

async function parkSchedules(
  botId: BotId,
  pipelineId: string,
): Promise<boolean> {
  const { getAutomationsService } = await import('../../automations/service');
  const service = getAutomationsService();
  for (const activity of await service.allActivities()) {
    if (!runsWorkflow(activity, pipelineId) || isParked(activity)) continue;
    const parked = await service.update(
      { id: activity.id, enabled: false },
      async (stored) =>
        runsWorkflow(stored, pipelineId) && (await routineWriteGate(botId)),
      undefined,
      { sharedBotUpdate: true },
    );
    if (!parked.ok) return false;
  }
  return true;
}

async function writeSharedWorkflowText(
  pipelineId: string,
  name: string,
  rawContent: string,
): Promise<boolean> {
  const before = inspectStoredPipelineDocument(pipelineId);
  if (before.kind === 'unreadable') return false;
  if (before.kind === 'stored' && before.rawContent === rawContent) return true;
  if (
    before.kind === 'unlisted' &&
    !removeUnlistedStoredPipelineDocument(
      pipelineId,
      textHash(before.rawContent),
    ).ok
  )
    return false;
  try {
    if (before.kind === 'stored') {
      if (!(await markUserPipelineInstalledCopy(pipelineId))) return false;
      const { saveUserPipeline, caller } = await workflowWriter();
      const info = getStoredPipelineIndexEntry(pipelineId, 'user');
      await saveUserPipeline(
        {
          id: pipelineId,
          expectedRevision: before.revision,
          name,
          description: info?.description ?? '',
          icon: info?.icon ?? '',
          content: parsePipelineText(rawContent),
          rawContent,
        },
        caller,
        {
          author: null,
          provenance: { actor: PERSON_WORKFLOW_ACTOR, via: 'desktop' },
        },
      );
    } else
      await sharedWorkflowStores.savePipeline({ pipelineId, name, rawContent });
  } catch {}
  return holdsText(pipelineId, textHash(rawContent));
}

const workflowDependencies: SharedBotWorkflowApplyDependencies = {
  clearLeftover: async (botId, sharedRoutineId, writtenHashes, wantedHash) => {
    if (!(await routineWriteGate(botId))) return false;
    const { getAutomationsService } = await import('../../automations/service');
    const { deleteUserPipeline, caller } = await workflowWriter();
    const pipelineId = sharedWorkflowPipelineId(botId, sharedRoutineId);
    return withPipelineScheduleGuard(pipelineId, async () => {
      const stored = inspectStoredPipelineDocument(pipelineId);
      if (stored.kind === 'absent') return true;
      if (stored.kind === 'unreadable') return false;
      const hash = textHash(stored.rawContent);
      if (stored.kind === 'unlisted')
        return removeUnlistedStoredPipelineDocument(pipelineId, hash).ok;
      const metadata = await workflowMetadata(pipelineId);
      const activities = await getAutomationsService().allActivities();
      const isLeftover =
        writtenHashes.includes(hash) &&
        (metadata.owner === undefined ||
          metadata.owner === SHARED_WORKFLOW_OWNER) &&
        metadata.ownerAutomationId === undefined &&
        metadata.workflowPage !== true &&
        metadata.agentHidden !== true &&
        !activities.some((activity) => runsWorkflow(activity, pipelineId));
      if (!isLeftover) return true;
      if (hash === wantedHash && metadata.owner === SHARED_WORKFLOW_OWNER)
        return true;
      await deleteUserPipeline(pipelineId, stored.revision, caller);
      return inspectStoredPipelineDocument(pipelineId).kind === 'absent';
    });
  },
  install: (botId, importKey, routine) =>
    installSharedBotWorkflowRoutine(botId, importKey, routine, {
      ...sharedWorkflowStores,
      readPipeline: async (pipelineId) => {
        const metadata = await workflowMetadata(pipelineId);
        const stored = inspectStoredPipelineDocument(pipelineId);
        if (stored.kind === 'unreadable')
          throw new Error('A shared workflow is unreadable.');
        return stored.kind === 'stored'
          ? {
              rawContent: stored.rawContent,
              owner: metadata.owner,
            }
          : null;
      },
      savePipeline: async (write) => {
        if (
          (await routineWriteGate(botId)) &&
          (await parkSchedules(botId, write.pipelineId))
        )
          await sharedWorkflowStores.savePipeline(write);
      },
      createRoutine: async (request, key) =>
        (await chatDependencies.createRoutine(botId, request, key))
          ? 'saved'
          : 'refused',
    }),
  rewrite: async (botId, id, { name, schedule }, { id: sharedId, action }) => {
    const { rawPipeline, pipelineContentHash } = action.pipeline;
    if (!(await passesSharedWorkflowGate(action))) return false;
    const pipelineId = sharedWorkflowPipelineId(botId, sharedId);
    if (
      !holdsText(pipelineId, pipelineContentHash) &&
      !(await parkSchedules(botId, pipelineId))
    )
      return false;
    const { getAutomationsService } = await import('../../automations/service');
    const updated = await getAutomationsService().update(
      { id, name, schedule, enabled: false },
      async (activity) =>
        copyWorkflowId(botId, activity) === pipelineId &&
        (await routineWriteGate(botId)),
      undefined,
      {
        sharedBotUpdate: true,
        writesHeldWorkflow: async (activities, isRunning) => {
          if (holdsText(pipelineId, pipelineContentHash)) return true;
          const schedules = activities.filter((activity) =>
            runsWorkflow(activity, pipelineId),
          );
          return (
            schedules.every(
              (activity) => isParked(activity) && !isRunning(activity.id),
            ) && (await writeSharedWorkflowText(pipelineId, name, rawPipeline))
          );
        },
      },
    );
    return updated.ok;
  },
  claim: async (botId, id, sharedRoutineId) => {
    const { getAutomationsService } = await import('../../automations/service');
    const activities = await getAutomationsService().allActivities();
    await claimSharedWorkflow(
      activities,
      activities.find((activity) => activity.id === id),
      sharedWorkflowPipelineId(botId, sharedRoutineId),
    );
  },
  deleteRoutine: async (botId, id, sharedRoutineId) => {
    const { getAutomationsService } = await import('../../automations/service');
    const service = getAutomationsService();
    const pipelineId = sharedWorkflowPipelineId(botId, sharedRoutineId);
    let shared = false;
    const authorize = async (activity: ScheduledActivity): Promise<boolean> =>
      activity.id === id &&
      copyWorkflowId(botId, activity) === pipelineId &&
      (await routineWriteGate(botId));
    const authorizeBoth = async (
      activity: ScheduledActivity,
    ): Promise<boolean> => {
      shared = (await service.allActivities()).some(
        (other) => other.id !== id && runsWorkflow(other, pipelineId),
      );
      return !shared && (await authorize(activity));
    };
    let deleted = await service.delete({ id, workflow: true }, authorizeBoth);
    if (!deleted.ok && shared)
      deleted = await service.delete({ id }, authorize);
    return (
      deleted.ok ||
      !(await service.allActivities()).some((activity) => activity.id === id)
    );
  },
};

const applyDependencies: SharedBotApplyDependencies = {
  ...chatDependencies,
  listRoutines: async (botId) => [
    ...(await listCopyRoutines(botId)),
    ...(await listCopyWorkflows(botId)),
  ],
  workflows: workflowDependencies,
  provenance,
};

async function readCopyRoutines(
  botId: BotId,
): Promise<Pick<LocalBotCopy, 'routines' | 'bothKinds'>> {
  const routines: Record<string, ProjectedRoutineFields> = {};
  const bothKinds = new Set<string>();
  for (const {
    sharedRoutineId: id,
    fields,
  } of await applyDependencies.listRoutines(botId)) {
    if (
      routines[id] !== undefined &&
      routines[id].action.type !== fields.action.type
    )
      bothKinds.add(id);
    routines[id] = fields;
  }
  return { routines, bothKinds };
}

async function readLocalCopy(botId: BotId): Promise<LocalBotCopy> {
  const [bots, instructions, copyRoutines] = await Promise.all([
    readVisibleBots(),
    readBotInstructions(botId),
    readCopyRoutines(botId),
  ]);
  const bot = bots.find((candidate) => candidate.botId === botId);
  if (bot === undefined) throw new BotRegistryError('unknown_bot');
  return {
    name: bot.name,
    otherBotNames: bots
      .filter((other) => other.botId !== botId)
      .flatMap((other) => botNamesFor(other)),
    description: bot.description,
    glyph: bot.glyph,
    instructions: instructions.content,
    ...copyRoutines,
  };
}

function failureContext(error: unknown): Record<string, unknown> {
  return error instanceof CanopyCloudClientError
    ? { code: error.code, status: error.status }
    : { kind: error instanceof Error ? error.name : typeof error };
}

function withChangeNotices(
  checker: SharedBotUpdateChecker,
  notify: () => void,
): SharedBotUpdateChecker {
  const record = createSharedBotUpdateReporter(notify);
  return {
    check: async (botId) => {
      const state = await checker.check(botId);
      record({ [botId]: state });
      return state;
    },
    checkAll: async () => {
      const states = await checker.checkAll();
      record(states);
      return states;
    },
    review: async (botId) => {
      const result = await checker.review(botId);
      if (result.status === 'ready')
        record({
          [botId]: {
            status: 'available',
            latestContentHash: result.latestContentHash,
          },
        });
      else if (result.status === 'none') record({ [botId]: null });
      return result;
    },
    reviewRead: (botId) => checker.reviewRead(botId),
    seen: (botId, contentHash) => checker.seen(botId, contentHash),
    dismiss: async (botId, contentHash) => {
      const dismissed = await checker.dismiss(botId, contentHash);
      if (dismissed) record({ [botId]: null });
      return dismissed;
    },
    apply: async (botId, expectedLatestContentHash) => {
      const result = await checker.apply(botId, expectedLatestContentHash);
      if (result.status === 'applied') record({ [botId]: null });
      else record({ [botId]: await checker.check(botId) });
      return result;
    },
    applyRead: (botId, expectedLatestContentHash, options) =>
      checker.applyRead(botId, expectedLatestContentHash, options),
  };
}

export function createMainSharedBotUpdateChecker(): SharedBotUpdateChecker {
  return withChangeNotices(createMainChecker(), notifyBotUpdatesChanged);
}

function readerKey(account: string): string {
  return createHash('sha256').update(account, 'utf8').digest('hex');
}

const SHARE_CONTENT_HASH = /^[0-9a-f]{64}$/;

export async function sharedBotShareAccountKey(): Promise<string | null> {
  const account = await currentPersonAccount();
  return account === null ? null : readerKey(account);
}

export type SharedBotShareReadAnswer =
  | {
      readonly outcome: 'read';
      readonly contentHash: string;
      readonly readerKey: string | null;
    }
  | {
      readonly outcome: 'failed';
      readonly status: number | null;
      readonly login: boolean;
    };

export async function readSharedBotShareForDaemon(
  botId: BotId,
  source: SharedBotSource,
): Promise<SharedBotShareReadAnswer | null> {
  const installed = (await readBotSettings(botId)).installedFrom;
  if (
    installed === null ||
    installed.source.kind !== source.kind ||
    (source.kind === 'public'
      ? installed.source.kind !== 'public' ||
        installed.source.externalId !== source.externalId
      : installed.source.kind !== 'shared' ||
        installed.source.sharedBotId !== source.sharedBotId)
  )
    return null;
  let fetched: Awaited<ReturnType<typeof fetchSharedBot>>;
  try {
    fetched = await fetchSharedBot(installed.source);
  } catch (error) {
    if (!(error instanceof CanopyCloudClientError))
      return { outcome: 'failed', status: null, login: false };
    const status =
      error.status !== undefined &&
      Number.isInteger(error.status) &&
      error.status >= 100 &&
      error.status <= 599
        ? error.status
        : null;
    return {
      outcome: 'failed',
      status,
      login: error.code === 'missing-api-key' || error.status === 401,
    };
  }
  if (!SHARE_CONTENT_HASH.test(fetched.contentHash))
    return { outcome: 'failed', status: null, login: false };
  return {
    outcome: 'read',
    contentHash: fetched.contentHash,
    readerKey: fetched.reader === null ? null : readerKey(fetched.reader),
  };
}

export interface SharedBotReviewAnswer {
  readonly review: BotSharedUpdateReviewResult;
  readonly read:
    | {
        readonly outcome: 'read';
        readonly contentHash: string;
        readonly installedContentHash: string;
        readonly readerKey: string | null;
      }
    | { readonly outcome: 'gone'; readonly readerKey: string | null }
    | null;
}

export async function reviewSharedBotUpdateForDaemon(
  botId: BotId,
): Promise<SharedBotReviewAnswer> {
  const { review, read } =
    await getMainSharedBotUpdateChecker().reviewRead(botId);
  if (read === null) return { review, read: null };
  const key = read.reader === 'public' ? null : readerKey(read.reader);
  return {
    review,
    read:
      read.outcome === 'gone'
        ? { outcome: 'gone', readerKey: key }
        : {
            outcome: 'read',
            contentHash: read.contentHash,
            installedContentHash: read.installedContentHash,
            readerKey: key,
          },
  };
}

export interface SharedBotApplyAnswer {
  readonly result: BotSharedUpdateApplyResult;
  readonly read: SharedBotReviewAnswer['read'];
}

export async function applySharedBotUpdateForDaemon(
  botId: BotId,
  expectedLatestContentHash: string,
  signal?: AbortSignal,
): Promise<SharedBotApplyAnswer> {
  const { result, read } = await getMainSharedBotUpdateChecker().applyRead(
    botId,
    expectedLatestContentHash,
    signal === undefined ? undefined : { signal },
  );
  if (read === null) return { result, read: null };
  const key = read.reader === 'public' ? null : readerKey(read.reader);
  return {
    result,
    read:
      read.outcome === 'gone'
        ? { outcome: 'gone', readerKey: key }
        : {
            outcome: 'read',
            contentHash: read.contentHash,
            installedContentHash: read.installedContentHash,
            readerKey: key,
          },
  };
}

let mainChecker: SharedBotUpdateChecker | null = null;

export function getMainSharedBotUpdateChecker(): SharedBotUpdateChecker {
  return (mainChecker ??= createMainSharedBotUpdateChecker());
}

function createMainChecker(): SharedBotUpdateChecker {
  return sharedBotUpdateLogic().createSharedBotUpdateChecker({
    isEnabled: isBotsExperimentEnabled,
    currentAccount: currentPersonAccount,
    fetch: fetchSharedBot,
    checkInstallable: checkSharedBotDocumentInstallable,
    listBotIds: async () =>
      (await readVisibleBots())
        .filter(
          (bot) =>
            bot.kind === 'custom' &&
            bot.botId !== APP_ADVISOR_BOT_ID &&
            bot.archive === undefined,
        )
        .map((bot) => bot.botId),
    readInstalledFrom: async (botId) =>
      (await readBotSettings(botId)).installedFrom,
    readLocalCopy,
    dismiss: (botId, expected, contentHash) =>
      getBotSettingsStore().dismissUpdate(botId, expected, contentHash),
    apply: (botId, installed, target, options) =>
      sharedBotUpdateLogic().applySharedBotUpdate(
        botId,
        installed,
        target,
        {
          ...applyDependencies,
          verifyReader: async (expectedReader) => {
            const current = await currentPersonAccount();
            if (current === null) return 'login_required';
            return current === expectedReader ? 'ok' : 'failed';
          },
        },
        options,
      ),
    logCheckFailure: (error) => {
      logMainProcessWarn(
        '[bots] Couldn’t check a shared Bot for updates',
        failureContext(error),
      );
    },
    now: () => Date.now(),
    errors: { CanopyCloudClientError },
  });
}
