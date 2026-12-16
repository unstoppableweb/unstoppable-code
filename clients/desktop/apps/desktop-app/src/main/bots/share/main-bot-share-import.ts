/**
 * Main's wiring for adding a shared Bot (CAN-9527): the cloud reads, the
 * install gate, this computer's cached plugin catalog, the shared-ref
 * installer (CAN-9774) and Bot settings behind `import-shared-bot.ts`.
 * Loaded on first use, off the startup path.
 */
import { readFile } from 'node:fs/promises';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { SharedBotSource } from '@canopy/protocol/bots/share-desktop';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import { readPersonCredential } from '../../canopy-cloud/person-credential';
import { getPublicBotShareSnapshot } from '../../canopy-cloud/public-share-client';
import { reportShareHandoffEvent } from '../../canopy-cloud/share-handoff-events';
import { withCanopyCloudAccountFence } from '../../lib/canopy-cloud-account-store';
import { writeStoreFileDurably } from '../../lib/durable-store-write';
import { getBotImportsPendingFilePath } from '../../lib/paths';
import { isErrnoException, isRecord } from '../../lib/type-guards';
import { readBotSettingsForArchive, updateBotSettings } from '../bot-settings';
import { isBotsExperimentEnabled } from '../gate';
import type {
  AutomationCreateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { PERSON_WORKFLOW_ACTOR } from '@canopy/protocol/pipelines';
import type {
  SharedBotRoutineCreate,
  SharedBotRoutineKey,
} from './bot-routines-install';
import { SHARED_WORKFLOW_OWNER } from './bot-workflow-routine-install';
import { readVisibleBots } from '../visibility';
import { botShareClient } from './bot-share-client';
import {
  createSharedBotImporter,
  type FetchedSharedBot,
  type ImportReceipt,
  type PendingImport,
  type PendingImportStore,
  type SharedBotImportDependencies,
  type SharedBotImporter,
  type SharedBotPluginsOnComputer,
  sharedBotCloudId,
} from './import-shared-bot';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { SharedBotPluginOutcome } from '@canopy/protocol/bots/share-desktop';

/**
 * CAN-9774 Rule M: the shared refs against the cached catalog only: the
 * marketplace cache as last refreshed and the installed skills (lock and
 * folders, with no hosted reads). Nothing is refreshed, added or written.
 * Unknown (null) when the skill lock is damaged or refused, or when a
 * plugin is shared and the marketplace catalog was never refreshed here.
 */
async function resolveSharedBotPluginsCacheOnly(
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

/**
 * CAN-9774 Rule N: installs through the window's own install paths, keeping
 * a skill already in its folder. Never rejects: what didn't install is a
 * `failed` outcome.
 */
async function installSharedBotPlugins(
  refs: readonly ShareablePluginRef[],
): Promise<readonly SharedBotPluginOutcome[]> {
  const [prepare, handlers, plugins, skills, inventory, skillEvents] =
    await Promise.all([
      import('../../plugins/workspace-template-import'),
      import('../../plugins/plugin-handlers'),
      import('../../plugins/plugin-service'),
      import('../../skills/skill-service'),
      import('../../plugins/invocable-inventory-service'),
      import('../../skills/skill-change-events'),
    ]);
  const outcomes: readonly SharedBotPluginOutcome[] = await prepare
    .prepareDesktopWorkspaceTemplateRefs(
      refs,
      {
        addMarketplace: (repo) => handlers.addMarketplaceForCaller(repo),
        installPlugin: (marketplaceId, pluginName, sourceUrl, revision) =>
          handlers.installPluginForImport({
            marketplaceId,
            pluginName,
            sourceUrl,
            revision,
            // The sharer chose the marketplace, and its manifest the
            // address: hold it to the strict source rule (CAN-9924).
            remote: true,
          }),
        installSkills: skills.installSkillsReporting,
        recordShared: plugins.recordSharedPluginRefs,
      },
      { keepExistingSkills: true },
    )
    .catch((error: unknown) =>
      error instanceof prepare.SharedRefInstallError
        ? error.outcomes
        : refs.map(
            (ref): SharedBotPluginOutcome => ({
              key: getShareablePluginRefKey(ref),
              outcome: 'failed',
              reason: 'install_failed',
            }),
          ),
    );
  // Installed outside any window, as agent skill actions are: refresh the
  // inventory and tell open windows, so Plugins and Skills list them.
  if (outcomes.some((row) => row.outcome === 'installed')) {
    inventory.refreshInvocableInventoryAfterMutation('bots:share:import');
    skillEvents.notifyRenderersSkillsChanged();
  }
  return outcomes;
}

export async function currentPersonAccount(): Promise<string | null> {
  return (await readPersonCredential())?.account ?? null;
}

/**
 * Rule O and Rule I: the install beacon goes out with the credential of the
 * account the Add started as, and only while that account is signed in.
 * After a switch nothing is counted: the Bot and its access are unaffected.
 */
const reportInstalled: SharedBotImportDependencies['reportInstalled'] = async ({
  source,
  audience,
  account,
}) => {
  const credential = await readPersonCredential();
  if (credential === null || credential.account !== account) return;
  await reportShareHandoffEvent(
    {
      entity: 'bot',
      // Rule K: the cloud Bot's one id, whichever link or audience.
      externalId: sharedBotCloudId(source),
      eventType: 'INSTALLED',
      audience,
    },
    credential.context,
  );
};

export async function fetchSharedBot(
  source: SharedBotSource,
): Promise<FetchedSharedBot> {
  if (source.kind === 'public') {
    // CAN-9780: a public Bot is read only through its link. A request names
    // it in `externalId`; a saved copy keeps it in `linkId` (a copy saved
    // before then has only its Bot's id, which no longer opens it).
    const linkId = source.linkId ?? source.externalId;
    const snapshot = await getPublicBotShareSnapshot(linkId);
    return {
      // Rule K: the snapshot names the Bot's id; the link it was read
      // through is kept for its updates.
      source: { kind: 'public', externalId: snapshot.externalId, linkId },
      document: snapshot.bot,
      contentHash: snapshot.contentHash,
      authorUsername: snapshot.authorUsername,
      reader: null,
    };
  }
  // Rule I: the credential captured here makes the read, and its account is
  // the reader the importer checks; a switch meanwhile can't swap it.
  const credential = await readPersonCredential();
  if (credential === null)
    throw new CanopyCloudClientError(
      'missing-api-key',
      'Log in to read this shared Bot.',
    );
  // A Team or Organization share names its creator, not a public profile.
  const detail = await botShareClient.get(
    source.sharedBotId,
    credential.context,
  );
  return {
    // Rule K: the cloud reads a Team or Organization share by its Bot id
    // only, so the link's id already is the canonical cloud Bot id.
    source,
    document: detail.bot,
    contentHash: detail.contentHash,
    authorUsername: null,
    reader: credential.account,
  };
}

/**
 * A record this version can't read is dropped: the next Add starts over.
 * Rule W′: a record from before the content baseline (it carries only the
 * per-process `instructionsRevision`) resumes with no baseline, so the next
 * Add reads one now and writes the shared instructions; it never skips them.
 */
function readPendingImport(value: unknown): PendingImport | null {
  if (!isRecord(value)) return null;
  const {
    importKey,
    attempt,
    contentHash,
    accountDigest,
    botId,
    provenanceChecked,
    instructionsBaseline = null,
    instructionsSaved,
  } = value;
  if (
    typeof importKey !== 'string' ||
    typeof attempt !== 'number' ||
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    typeof contentHash !== 'string' ||
    typeof accountDigest !== 'string' ||
    typeof provenanceChecked !== 'boolean' ||
    (instructionsBaseline !== null &&
      typeof instructionsBaseline !== 'string') ||
    typeof instructionsSaved !== 'boolean' ||
    (botId !== null && (typeof botId !== 'string' || !isBotId(botId)))
  )
    return null;
  return {
    importKey,
    attempt,
    contentHash,
    accountDigest,
    botId,
    provenanceChecked,
    instructionsBaseline,
    instructionsSaved,
  };
}

/**
 * CAN-9652 Rule R: receipts are kept seven days, at most the newest 256, the
 * same bounds as the Bot registry's own create receipts. A lost reply is
 * replayed by its caller within seconds or minutes; a week of Adds is far
 * fewer than 256.
 */
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 256;

interface StoredReceipt extends ImportReceipt {
  readonly finishedAt: string;
}

interface PendingFile {
  readonly imports: Record<string, PendingImport>;
  /** By request key; a Map, so no key reaches an object prototype. */
  readonly receipts: Map<string, StoredReceipt>;
}

function readReceipt(value: unknown): StoredReceipt | null {
  if (!isRecord(value)) return null;
  const { botId, accountDigest, shareKey, finishedAt } = value;
  if (
    typeof botId !== 'string' ||
    !isBotId(botId) ||
    typeof accountDigest !== 'string' ||
    typeof shareKey !== 'string' ||
    typeof finishedAt !== 'string' ||
    Number.isNaN(Date.parse(finishedAt))
  )
    return null;
  return { botId, accountDigest, shareKey, finishedAt };
}

/** Rule R: drops receipts past their age, then all but the newest 256. */
function liveReceipts(
  receipts: ReadonlyMap<string, StoredReceipt>,
  now: number,
): Map<string, StoredReceipt> {
  return new Map(
    [...receipts]
      .filter(
        ([, receipt]) =>
          now - Date.parse(receipt.finishedAt) < RECEIPT_MAX_AGE_MS,
      )
      .sort(
        ([, a], [, b]) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt),
      )
      .slice(0, MAX_RECEIPTS),
  );
}

async function readPendingFile(): Promise<PendingFile> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(getBotImportsPendingFilePath(), 'utf8'));
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT')
      return { imports: {}, receipts: new Map() };
    // An unreadable file must not block every later Add. The file is
    // written atomically, so only outside damage makes it unparsable.
    if (error instanceof SyntaxError)
      return { imports: {}, receipts: new Map() };
    throw error;
  }
  const imports: Record<string, PendingImport> = {};
  const receipts = new Map<string, StoredReceipt>();
  if (isRecord(raw) && isRecord(raw.imports))
    for (const [shareKey, value] of Object.entries(raw.imports)) {
      const pending = readPendingImport(value);
      if (pending !== null) imports[shareKey] = pending;
    }
  if (isRecord(raw) && isRecord(raw.receipts))
    for (const [requestKey, value] of Object.entries(raw.receipts)) {
      const receipt = readReceipt(value);
      if (receipt !== null) receipts.set(requestKey, receipt);
    }
  return { imports, receipts: liveReceipts(receipts, Date.now()) };
}

/** One writer: each change reads, edits and installs the file in turn. */
let pendingWrites: Promise<unknown> = Promise.resolve();
function changePendingImports(
  edit: (file: PendingFile) => void,
): Promise<void> {
  const run = async (): Promise<void> => {
    const file = await readPendingFile();
    edit(file);
    await writeStoreFileDurably(
      getBotImportsPendingFilePath(),
      `${JSON.stringify(
        {
          version: 1,
          imports: file.imports,
          receipts: Object.fromEntries(liveReceipts(file.receipts, Date.now())),
        },
        null,
        2,
      )}\n`,
      // Owner-only, as storage-ownership.yaml declares for this store.
      { mode: 0o600 },
    );
  };
  const next = pendingWrites.then(run, run);
  pendingWrites = next.catch(() => undefined);
  return next;
}

const pendingImports: PendingImportStore = {
  get: async (shareKey) => (await readPendingFile()).imports[shareKey] ?? null,
  put: (shareKey, pending) =>
    changePendingImports(({ imports }) => {
      imports[shareKey] = pending;
    }),
  remove: (shareKey) =>
    changePendingImports(({ imports }) => {
      delete imports[shareKey];
    }),
  receipt: async (requestKey) => {
    const receipt = (await readPendingFile()).receipts.get(requestKey);
    if (receipt === undefined) return null;
    const { botId, accountDigest, shareKey } = receipt;
    return { botId, accountDigest, shareKey };
  },
  finish: (shareKey, requestKey, receipt) =>
    changePendingImports(({ imports, receipts }) => {
      delete imports[shareKey];
      receipts.set(requestKey, {
        ...receipt,
        finishedAt: new Date().toISOString(),
      });
    }),
};

/**
 * Rule P: an archived Bot is not resumed. Its writes would throw, so the
 * import starts over under a new key instead of failing on every Add.
 */
async function botResumable(botId: BotId): Promise<boolean> {
  return (await readVisibleBots()).some(
    (bot) => bot.botId === botId && bot.archive === undefined,
  );
}

/**
 * Rule A: archived copies too, read with the archive-safe reader. A Bot
 * whose provenance can't be read rejects the whole check: it may be a copy.
 * The read is strict, so a malformed settings file or `installedFrom`
 * rejects too instead of reading as no provenance; a missing file is still
 * defaults.
 */
export async function listInstalledFrom(): Promise<
  Array<{ botId: BotId; source: SharedBotSource; archived: boolean }>
> {
  const copies: Array<{
    botId: BotId;
    source: SharedBotSource;
    archived: boolean;
  }> = [];
  for (const bot of await readVisibleBots()) {
    if (bot.kind !== 'custom' || bot.botId === APP_ADVISOR_BOT_ID) continue;
    const { installedFrom } = await readBotSettingsForArchive(bot.botId, {
      strictRead: true,
      strictProvenance: true,
    });
    if (installedFrom !== null)
      copies.push({
        botId: bot.botId,
        source: installedFrom.source,
        archived: bot.archive !== undefined,
      });
  }
  return copies;
}

/**
 * CAN-9818 rule D: the cloud Bots the Bots on this computer, live or
 * archived, already are: the one a copy was added from, and the one a Bot
 * was shared as from here, so its sharer is not suggested it back. Settings
 * that can't be read, or a malformed `installedFrom`, reject the read as in
 * `listInstalledFrom`; a malformed share record reads as not shared, as it
 * does everywhere else, so at worst the sharer sees their own suggestion.
 */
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

/** CAN-9550 slice 3: the routine an Add wrote under `key`, if any. */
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

/**
 * CAN-9550 slice 3: where a shared workflow routine's pipeline is written,
 * as the person, owned by Personal from its save (the routine's create
 * refuses a pipeline with another owner), with no approval stamp.
 */
export const sharedWorkflowStores: SharedBotImportDependencies['workflowRoutines'] =
  {
    hasRoutine: async (key) =>
      (await findSharedBotRoutine(key)).routine !== undefined,
    readPipeline: async (pipelineId) => {
      const [
        { getStoredPipelineBySource },
        { isPipelineLocalMetadataReadable, readPipelineLocalMetadata },
      ] = await Promise.all([
        import('../../pipelines/pipeline-service'),
        import('../../pipelines/pipeline-local-metadata-store'),
      ]);
      // Owners that can't be read are no answer: never read as another owner.
      if (!isPipelineLocalMetadataReadable())
        throw new Error('Workflow owners are unreadable.');
      const stored = getStoredPipelineBySource('user', pipelineId);
      if (!stored.success || !stored.data) return null;
      return {
        rawContent: stored.data.rawContent,
        owner: readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: pipelineId,
        }).owner,
      };
    },
    savePipeline: async ({ pipelineId, name, rawContent }) => {
      const [
        { parsePipelineText },
        { saveUserPipeline },
        { AUTOMATION_PIPELINE_CALLER },
      ] = await Promise.all([
        import('@canopy/execution-engine/pipelines/parse-pipeline'),
        import('../../canopy-runtime/pipeline-definition-dispatch'),
        import('../../automations/chat-automation-conversion'),
      ]);
      // Its outcome is read back by the installer, not taken from here.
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

/** I6: `routine` claims `pipelineId` by the one claim rule, or it throws. */
export async function claimSharedWorkflow(
  activities: readonly ScheduledActivity[],
  routine: ScheduledActivity | undefined,
  pipelineId: string,
): Promise<void> {
  // Asked only once the routine exists: not finding it is no outcome.
  if (routine === undefined) throw new Error('No shared routine to claim.');
  const { claimPipelineForSchedule, pipelineClaimSettled } =
    await import('../../automations/workflow-schedules');
  // A marker write that didn't read back is no outcome: the next attempt
  // claims again. The rule's own exclusions finish without one.
  if (
    !(await claimPipelineForSchedule(activities, routine, pipelineId)) &&
    !pipelineClaimSettled(activities, routine, pipelineId)
  )
    throw new Error("The routine's claim on its workflow wasn't recorded.");
}

export function createMainSharedBotImporter(
  person: Pick<
    SharedBotImportDependencies,
    'createBot' | 'readInstructions' | 'saveInstructions' | 'flushInstructions'
  >,
): SharedBotImporter {
  return createSharedBotImporter({
    isEnabled: isBotsExperimentEnabled,
    currentAccount: currentPersonAccount,
    withAccountFence: withCanopyCloudAccountFence,
    pendingImports,
    botResumable,
    fetch: fetchSharedBot,
    // The one install gate (CAN-9523): every inspect, Add and changed
    // re-read goes through `load`, which calls it.
    checkInstallable: checkSharedBotDocumentInstallable,
    listInstalledFrom,
    ...person,
    // Durable (file and folder synced): the pending import is removed only
    // after provenance is on disk, so a power failure can't lose both.
    updateSettings: (botId, patch) =>
      updateBotSettings(botId, patch, { durable: true }),
    createRoutine: createSharedBotRoutine,
    workflowRoutines: sharedWorkflowStores,
    reportInstalled,
    now: () => new Date(),
    resolvePlugins: resolveSharedBotPluginsCacheOnly,
    recordSharedRefs: async (refs) =>
      (await import('../../plugins/plugin-service')).recordSharedPluginRefs(
        refs,
      ),
    installPlugins: installSharedBotPlugins,
  });
}

/**
 * CAN-9833: one routine of an Add, saved as the person (no agent author),
 * off and held under its key; Bots in Labs is checked again inside the
 * queued write. CAN-9819: with `key.turnOn` (the person's consent) it is
 * saved on and not held, then converted as the form's create does.
 */
export async function createSharedBotRoutine(
  request: AutomationCreateRequest,
  key: SharedBotRoutineKey,
): Promise<SharedBotRoutineCreate> {
  // Loaded on use, as the other Bot hosts do: the service's module graph
  // imports this one's.
  const { getAutomationsService } = await import('../../automations/service');
  let labsOff = false;
  const created = await getAutomationsService().create(request, {
    agentAuthor: null,
    sharedBotImport: key,
    // Inside the service's queued write: Bots off at the write is Labs off.
    authorize: () => {
      labsOff = !isBotsExperimentEnabled();
      return Promise.resolve(!labsOff);
    },
  });
  if (!created.ok) return labsOff ? 'labs_off' : 'refused';
  if (key.turnOn === true) {
    const { convertCreatedSharedBotRoutine } =
      await import('../../automations/chat-automation-save');
    // A failed conversion keeps the saved routine, as the form's does.
    await convertCreatedSharedBotRoutine(created);
  }
  return 'saved';
}
