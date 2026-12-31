/**
 * Main's "Update available" checker for shared Bot copies (CAN-9529): the
 * share reads, settings and the copy's own files behind `bot-update.ts`,
 * and Update's writes behind `bot-update-apply.ts` (S7b). Workflow routines
 * (CAN-9550 slice 3b) are written here too, while their option is on.
 */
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

/** U5, the one filter: the copy's chat routines an Add or Update wrote. */
async function listCopyRoutines(botId: BotId): Promise<CopyRoutine[]> {
  // Loaded on use: the service's module graph imports the Bot hosts.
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

/** U6′: Bots on in Labs and the Bot active, checked at the routine's write. */
async function routineWriteGate(botId: BotId): Promise<boolean> {
  try {
    await assertCustomBotHomeAvailable(botId);
    return true;
  } catch {
    return false;
  }
}

/** U6: still this copy's chat routine, at the write. */
function isCopyRoutine(
  botId: BotId,
  activity: { readonly action: { readonly type: string; botId?: string } },
): boolean {
  return (
    activity.action.type === 'app_advisor_prompt' &&
    activity.action.botId === botId
  );
}

/** The writes of a copy's own parts and of its chat routines. */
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
    // A routine already gone is done; a refused gate or a run is not.
    return deleted.ok || (!refused && deleted.error === 'Activity not found.');
  },
  now: () => new Date(),
};

function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** What this computer records for a user workflow; throws when unreadable. */
async function workflowMetadata(
  pipelineId: string,
): Promise<PipelineLocalMetadata> {
  const metadata = await readUserPipelineMetadata(pipelineId, 'ownership');
  if (!metadata) throw new Error('Workflow owners are unreadable.');
  return metadata;
}

/** W5: whether `pipelineId` is stored with the text hashing to `hash`. */
function holdsText(pipelineId: string, hash: string): boolean {
  const stored = inspectStoredPipelineDocument(pipelineId);
  return stored.kind === 'stored' && textHash(stored.rawContent) === hash;
}

/** Loaded on use, as the automations service is. */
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

/**
 * W2: the workflow of `activity` while it is `botId`'s shared workflow
 * routine: its key's routine, still running that routine's own pipeline. A
 * chat routine the person converted, or one they pointed elsewhere, isn't.
 */
function copyWorkflowId(
  botId: BotId,
  { action, sharedBotImport: key }: ScheduledActivity,
): string | undefined {
  if (key === undefined || !('pipelineId' in action)) return undefined;
  const pipelineId = sharedWorkflowPipelineId(botId, key.sharedRoutineId);
  return runsWorkflow({ action }, pipelineId) ? pipelineId : undefined;
}

/** Whether a record may run the user pipeline, as the claim rule reads it. */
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

/** W3: off and held here; a cloud schedule's record can't hold it. */
function isParked(activity: ScheduledActivity): boolean {
  return (
    !activity.enabled &&
    activity.reviewHold !== undefined &&
    firesLocally(activity)
  );
}

/** W2: the copy's workflow routines, each with its stored text and owner. */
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

/** W3: turns off and holds every record that may run `pipelineId`. */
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

/**
 * W5: stores `rawContent` as `pipelineId` by compare-and-set on the revision
 * read here, or anew when there is none. The stored text decides, whatever
 * the save answered. The person's description, icon and owner stay.
 */
async function writeSharedWorkflowText(
  pipelineId: string,
  name: string,
  rawContent: string,
): Promise<boolean> {
  const before = inspectStoredPipelineDocument(pipelineId);
  if (before.kind === 'unreadable') return false;
  if (before.kind === 'stored' && before.rawContent === rawContent) return true;
  // W9: what a delete that died part way left; nothing lists it.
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
  } catch {
    // Read back below.
  }
  return holdsText(pipelineId, textHash(rawContent));
}

/** CAN-9550 slice 3b: a workflow routine's writes, as the person. */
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
        // None yet when the save stopped before recording its owner.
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
      // W5: as stored, so a document that doesn't parse is the person's too.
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
      // W13: a schedule may still name a workflow deleted under it.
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
        // W3: inside the queue, so no schedule turns on before the text is
        // written. A run that is still starting refuses it.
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
    // Read in the queue, as the claim rule reads it: the service leaves out
    // a schedule whose project it can't tell.
    const authorizeBoth = async (
      activity: ScheduledActivity,
    ): Promise<boolean> => {
      shared = (await service.allActivities()).some(
        (other) => other.id !== id && runsWorkflow(other, pipelineId),
      );
      return !shared && (await authorize(activity));
    };
    // W10: the workflow goes first, so a stop leaves the routine to find.
    let deleted = await service.delete({ id, workflow: true }, authorizeBoth);
    // Another schedule runs it: the routine goes, the workflow stays.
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

/** The copy's routines an Add wrote, by shared routine id. */
async function readCopyRoutines(
  botId: BotId,
): Promise<Pick<LocalBotCopy, 'routines' | 'bothKinds'>> {
  const routines: Record<string, ProjectedRoutineFields> = {};
  const bothKinds = new Set<string>();
  // Chat routines come first, so a workflow routine is kept over its old one.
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

/**
 * Tells the windows when a copy's state differs from the last one main
 * reported (`createSharedBotUpdateReporter`), so a check or a Not now in one
 * window reaches the others.
 */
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
    // In-process Review (no core-daemon) reads the share into main's own
    // reads: a newer version than the windows show reaches them, so Not now
    // dismisses the version Review listed. With core-daemon, Review is
    // `reviewRead`, and the daemon records it and tells the windows.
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
      // An unfinished Update stays offered (rule A), even after a Not now.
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

/** An opaque reader key: core-daemon only compares readers (rule R2). */
function readerKey(account: string): string {
  return createHash('sha256').update(account, 'utf8').digest('hex');
}

const SHARE_CONTENT_HASH = /^[0-9a-f]{64}$/;

/**
 * The owner cloud transport's account (`owner.bots.share.account`, CAN-9910
 * B4b): the signed-in account as an opaque key, or null. The credential
 * stays here.
 */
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

/**
 * The owner cloud transport's one read (`owner.bots.share.read`, CAN-9910
 * B4b): main reads, with the person's credential, the share `botId` was
 * added from, and answers its content hash and reader key. It reads only
 * the source the copy's own settings record, so the daemon can't have main
 * read another share. The cloud's text never crosses; only its status.
 * Null when `source` isn't that copy's share.
 */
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
  // The daemon's check refuses any other hash too (rule R1).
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

/**
 * Review update for core-daemon (`owner.bots.sharedUpdates.review`, CAN-9910
 * B4b): main reads the share, with the person's credential, and answers the
 * review and what its read found, with the reader as an opaque key. Main
 * records none of it: the daemon's update check does.
 */
export async function reviewSharedBotUpdateForDaemon(
  botId: BotId,
): Promise<SharedBotReviewAnswer> {
  const { review, read } =
    await getMainSharedBotUpdateChecker().reviewRead(botId);
  if (read === null) return { review, read: null };
  // `public` names a public share's reader (rule R2), never an account.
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

/**
 * Apply update for core-daemon (`owner.bots.sharedUpdates.apply`, CAN-9910):
 * runs the update (including main-owned routines) and returns the result plus
 * what its read found so core-daemon updates its cache and announces
 * `updates_changed`.
 */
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

/**
 * Main's one checker: its cache is what this computer read from the shares,
 * so the adapter's checks and core-daemon's `owner.bots.sharedUpdates.seen`
 * answer from the same instance (rule R3, CAN-9910 B4a).
 */
export function getMainSharedBotUpdateChecker(): SharedBotUpdateChecker {
  return (mainChecker ??= createMainSharedBotUpdateChecker());
}

function createMainChecker(): SharedBotUpdateChecker {
  return sharedBotUpdateLogic().createSharedBotUpdateChecker({
    isEnabled: isBotsExperimentEnabled,
    currentAccount: currentPersonAccount,
    fetch: fetchSharedBot,
    checkInstallable: checkSharedBotDocumentInstallable,
    // Active custom Bots only: an archived copy is not checked.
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
