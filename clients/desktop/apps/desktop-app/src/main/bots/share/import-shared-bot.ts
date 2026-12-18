/**
 * Add a shared Bot (CAN-9527): read a share for the install modal, then add
 * the person's own copy of exactly the version the modal showed.
 *
 * - R1: the fetched document goes through the one install gate before
 *   anything is written. A refusal adds nothing: no Bot and no file.
 * - R2: Add carries the content hash of the version the modal showed. The
 *   importer fetches the share again and recomputes the hash; a newer
 *   version, or a document that doesn't match the server's own hash, adds
 *   nothing and comes back for review.
 * - Rule K (one key): one cloud Bot has exactly one key, its canonical
 *   cloud Bot id, wherever this slice compares or counts: existing copies,
 *   the pending import and the install count (`sharedBotCloudId`). A
 *   public share opens by its publication id or its Bot id, and the
 *   snapshot names the Bot id; a Team or Organization share's id is that
 *   same Bot id. So a copy added before the publisher changed the audience
 *   is still the copy the person has. The share kind is kept only to fetch
 *   and authorize. One import runs at a time, whichever link each Add came
 *   from.
 * - Rule I (account): an Add is bound to the account it started as, for a
 *   public, Team or Organization share alike; a Team or Organization share
 *   must also have been read by that account. `asReader` checks that
 *   account inside the account fence (`withAccountFence`), right before
 *   each write of the pending import, the create, the instructions and the
 *   settings, so a sign-out or account switch either waits for the write or
 *   comes first and stops it. Another account, or none, adds nothing and
 *   the share is reviewed again. The pending import is that account's.
 *   A review is checked again once everything it awaited is in, so a
 *   switch meanwhile returns no document.
 * - Rule N (install only what was reviewed and ticked, CAN-9774): Add
 *   installs nothing unless the request carries `installMissing.install`,
 *   and then only the reviewed refs still missing right before the install,
 *   after the copy is checked and the account is checked again. A failed
 *   install never fails the Add or removes the Bot; it is reported.
 *   "Open it" (`openBotId`, CAN-10048) installs the same way for a copy
 *   you have, and writes nothing to it.
 * - Rule M (cached catalog only, CAN-9774): the review and Add read this
 *   computer's plugins and skills only through `resolvePlugins`, which reads
 *   the cached catalog and refreshes, adds or updates nothing. Without
 *   `installMissing` (an older modal) nothing is read and no plugin
 *   selections are saved, as before.
 * - Rule C (consent is the reviewed set, CAN-9774): with `install`, the set
 *   missing at Add must equal the reviewed set, or Add is refused with
 *   `plugins_changed` before any write. Selections are added (never
 *   replacing the person's own) for the shared refs present after the
 *   installs, except any whose install this Add saw fail, in the same
 *   fenced write as the provenance.
 * - Rule A (archived copies): a copy added from the share counts whether
 *   it is active or archived. The check reads every copy's provenance, and
 *   a read failure refuses rather than reading as no copy.
 * - Rule O (one Bot per Add): before each create attempt a pending import
 *   is saved for the share, and a later Add resumes it, so a partial
 *   failure or a lost reply finishes the same Bot. Only an Add that
 *   finished a copy returns `created` and counts its install, after the
 *   pending import is gone; a copy already finished is `existing`, so an
 *   install is counted once.
 * - Rule P (the pending import proves what it authorized): it records the
 *   version (content hash) and account it was started for, the Bot the
 *   create made as soon as the create returns, and whether the
 *   instructions were saved and flushed to disk. An Add resumes it only for the same version
 *   and account while that Bot still exists and isn't archived, skipping
 *   finished steps; otherwise it starts over under a new key, so no old
 *   receipt replays. While it exists it is the source of truth for its
 *   cloud Bot: a copy it names is finished (provenance rewritten durably,
 *   then the pending import removed and the install counted) before any
 *   `existing` return, since that copy's provenance may be readable but
 *   not yet durable.
 * - Rule S (a pending import blocks every new create): while a pending
 *   import can be resumed for a cloud Bot, every Add for it, plain or
 *   "Add another copy", finishes exactly that Bot and returns it, marked
 *   `finishedEarlierAdd`. ("Open it", `openBotId`, is not an Add and
 *   leaves it as it is.) No new create runs and no new key is made, so a
 *   retry of an unfinished "Add another copy" makes no second Bot. A Bot
 *   is returned only once its pending import is gone; until then the Add
 *   is "not finished" and the record stays. The review reports it
 *   (`pendingImport`), and the modal offers only Finish adding.
 * - Routines (CAN-9833): each shared chat routine is added off and held for
 *   review, after the instructions and before the provenance, each create
 *   fenced as the reader. Every attempt of an Add repeats the step: a
 *   routine is found by this Add's key, so none is added twice, and nothing
 *   is deleted. A replay onto a finished copy and an existing copy add none.
 * - Workflow routines (CAN-9550 slice 3): each is added in the same step,
 *   held, as a user pipeline its routine owns
 *   (`bot-workflow-routine-install.ts`), every write fenced as the reader.
 * - Rule R (receipt, CAN-9652): a finished Add leaves a receipt (its request
 *   key, the Bot, the account digest and the share) in the same durable
 *   write that removes its pending import (`PendingImportStore.finish`). A
 *   replay of that key by that account for that share is answered from the
 *   receipt, before Rule S and before the version check, and only through
 *   the copy scan: a listed copy is `existing`, an archived one
 *   `archived_copy`, a missing one (deleted) a refusal. Nothing is created
 *   or written for that key again. A receipt that can't be read refuses.
 *   Receipts are kept seven days, at most 256 (the store prunes them).
 * - Rule I (review, CAN-9652): an Add carries the digest of the account its
 *   review was read as; any other account now is refused before any write.
 * - Rule L (Labs inside the queue, CAN-9652): Bots off at the queued Add's
 *   start, or by the time a read of this computer's Bots returns
 *   (`labsOn` after `existingCopies` and `botResumable`), refuses
 *   `experiment_off`, so a Bot hidden by Labs never reads as gone and its
 *   pending import is never replaced. A resumed create answered
 *   `experiment_off` keeps the pending import: that answer says nothing
 *   about the earlier attempt. Labs going off and on within one read is not
 *   detected.
 * - Memory, chats and logins are never written: a share carries none.
 */
import { createHash } from 'node:crypto';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  createSharedBotCopySteps,
  createSharedBotInspector,
  pendingImportKey,
  SHARED_BOT_ACCOUNT_CHANGED_MESSAGE as ACCOUNT_CHANGED_MESSAGE,
  SHARED_BOT_ADD_FAILED_MESSAGE as ADD_FAILED_MESSAGE,
  SHARED_BOT_ARCHIVED_COPY_MESSAGE as ARCHIVED_COPY_MESSAGE,
  SHARED_BOT_COPIES_UNREADABLE as COPIES_UNREADABLE,
  SHARED_BOT_EXPERIMENT_OFF as EXPERIMENT_OFF,
  SHARED_BOT_LOGIN_REQUIRED_MESSAGE as LOGIN_REQUIRED_MESSAGE,
  SHARED_BOT_UNFINISHED as UNFINISHED,
  sharedBotCopyName as copyName,
  SharedBotCopiesUnreadableError as CopiesUnreadableError,
  SharedBotLabsOffError as LabsOffError,
  provenance as sharedBotProvenance,
  sharedBotRefusal as refusal,
  type LoadedSharedBot,
  type SharedBotFetchFailureStatus,
  type PendingImportStore,
  type SharedBotCopyStepsDependencies,
  type SharedBotImportCopy as Copy,
  type SharedBotInspectDependencies,
  type SharedBotRefusal,
} from '@canopy/core-runtime/node/bots';
import type {
  BotCreateRequest,
  BotCreateResponse,
} from '@canopy/desktop-shared/lib/bot-proposals';
import type {
  BotShareImportRequest,
  BotShareImportResponse,
  BotShareInspectImportResponse,
  SharedBotSource,
} from '@canopy/protocol/bots/share-desktop';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
} from '@canopy/desktop-shared/types';
import { localPromptModelFields } from '@canopy/desktop-shared/lib/automation-install';
import { validateAutomationCreateRequest } from '@canopy/desktop-shared/lib/automations';
import {
  installSharedBotRoutines,
  SharedBotRoutinesUnfinishedError,
} from './bot-routines-install';
import {
  installSharedBotWorkflowRoutine,
  type SharedBotWorkflowRoutineDependencies,
} from './bot-workflow-routine-install';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import type { BotInstalledFrom, BotSettingsPatch } from '../bot-settings';
import { selectedPluginRefs } from '../../plugins/shared-plugin-identity';
import type { SharedBotPluginOutcome } from '@canopy/protocol/bots/share-desktop';

// The review half lives in `@canopy/core-runtime` (CAN-9910); these names
// stay importable from here.
export {
  sharedBotCloudId,
  type FetchedSharedBot,
  type ImportReceipt,
  type PendingImport,
  type PendingImportStore,
  type SharedBotPluginSelection,
  type SharedBotPluginsOnComputer,
} from '@canopy/core-runtime/node/bots';

/**
 * Rejects from `fetch` are `CanopyCloudClientError`s: a refusal's status, or
 * `missing-api-key` when no person is signed in for a scoped read.
 */
const cloudFetchFailureStatus: SharedBotFetchFailureStatus = (error) => {
  if (!(error instanceof CanopyCloudClientError)) return null;
  if (error.code === 'missing-api-key') return 'missing_credential';
  return error.status ?? null;
};

export interface SharedBotImportDependencies
  extends
    SharedBotInspectDependencies,
    Omit<
      SharedBotCopyStepsDependencies,
      'pendingImports' | 'createBot' | 'selectedPluginRefs'
    > {
  /** Imports that started a create and have not finished, by share. */
  pendingImports: PendingImportStore;
  /**
   * `createBotAsPerson` under the import's own key scope. The importer
   * sends no instructions: it saves them itself, after its account check.
   */
  createBot: (request: BotCreateRequest) => Promise<BotCreateResponse>;
  readInstructions: (botId: BotId) => Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions: (
    botId: BotId,
    request: AppAdvisorClaudeMdSaveRequest,
  ) => Promise<unknown>;
  /**
   * Rule P: resolves only once the Bot's instruction files and the folders
   * holding them are flushed; a rejection keeps the pending import, with
   * the instructions not yet recorded as saved, for the next Add.
   */
  flushInstructions: (botId: BotId) => Promise<unknown>;
  /**
   * Rule P: resolves only once the write is on disk (file and folder
   * synced); a rejection, including an unconfirmed flush, keeps the pending
   * import for the next Add to finish.
   */
  updateSettings: (botId: BotId, patch: BotSettingsPatch) => Promise<unknown>;
  /**
   * CAN-9833: saves one routine off and held under its key, or finds the
   * one already there (`AutomationsService.create` with `sharedBotImport`).
   */
  createRoutine: SharedBotWorkflowRoutineDependencies['createRoutine'];
  /**
   * CAN-9550 slice 3: the stores a workflow routine is written to; routine
   * creates go through `createRoutine`.
   */
  workflowRoutines: Omit<SharedBotWorkflowRoutineDependencies, 'createRoutine'>;
  /**
   * Rule O: counts the install of a copy this Add created from a share
   * link, as `account` (the account the Add started as), or not at all.
   * Best effort: never throws, and the Add never waits for it.
   */
  reportInstalled: (install: {
    readonly source: SharedBotSource;
    readonly audience: NonNullable<BotShareImportRequest['linkAudience']>;
    readonly account: string;
  }) => Promise<void>;
  now: () => Date;
}

type Refusal = SharedBotRefusal;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** CAN-10048: the copy "Open it" named is no longer one you have. */
const OPEN_GONE_MESSAGE = 'That copy of this Bot is gone. Review it again.';

/** CAN-9833: a routine create the account fence refused; nothing was written. */
class RoutineFencedError extends Error {
  constructor(readonly refusal: Refusal) {
    super('The account changed before a routine was added.');
  }
}

/**
 * The provenance of `loaded` on `botId`; S7b's Update writes it too (U10).
 * CAN-9910 BS-5: built in `@canopy/core-runtime/node/bots`, with main's
 * create check and model-field split for the copy baseline (rule R5).
 */
export function provenance(
  botId: BotId,
  loaded: Pick<LoadedSharedBot, 'source' | 'document' | 'contentHash'>,
  installedName: string,
  installedAt: Date,
): BotInstalledFrom {
  return sharedBotProvenance(botId, loaded, installedName, installedAt, {
    validateCreateRequest: validateAutomationCreateRequest,
    localPromptModelFields,
  });
}

export interface SharedBotImporter {
  inspect: (source: SharedBotSource) => Promise<BotShareInspectImportResponse>;
  importBot: (
    request: BotShareImportRequest,
  ) => Promise<BotShareImportResponse>;
}

export function createSharedBotImporter(
  dependencies: SharedBotImportDependencies,
): SharedBotImporter {
  // Rule K: one import at a time, whichever id each Add came from, so two
  // ids of one share never race to two Bots.
  let imports: Promise<unknown> = Promise.resolve();

  const inspector = createSharedBotInspector(
    dependencies,
    cloudFetchFailureStatus,
  );
  const { load, inspect, inspectionOf, existingCopies, readPlugins, labsOn } =
    inspector;
  // CAN-9910 BS-6a: the copy, replay and plugin steps live in
  // `@canopy/core-runtime`. Main's plugin-name match is set after the
  // caller's dependencies, so no caller replaces it.
  const {
    asReader,
    record,
    startImport,
    createCopy,
    checkCopy,
    installReviewed,
    replayed,
  } = createSharedBotCopySteps(
    { ...dependencies, selectedPluginRefs },
    inspector,
  );

  /**
   * Rule W′: hashes an unfinished copy's instructions before this import
   * writes them, inside the account fence (Rule I).
   */
  const instructionsBaseline = async (
    botId: BotId,
    loaded: LoadedSharedBot,
  ): Promise<{ readonly baseline: string } | Refusal> => {
    try {
      const read = await asReader(loaded, () =>
        dependencies.readInstructions(botId),
      );
      return read.refused ?? { baseline: sha256(read.value.content) };
    } catch {
      return UNFINISHED;
    }
  };

  /**
   * Rule I at the write: saves the shared instructions to an unfinished
   * copy, inside the account fence. The read is inside it too: reading a
   * Bot's instructions can recover an interrupted write. Rule W′: they are
   * written only while their content still hashes to `baseline`, recorded
   * before this import first wrote them; other content is the person's
   * edit, kept. The save's own revision check uses the revision just read.
   * Rule P: they are flushed to disk even when already there, as an
   * earlier Add may have written them without the flush. Null when saved
   * (or kept) and flushed.
   */
  const saveInstructions = async (
    botId: BotId,
    loaded: LoadedSharedBot,
    baseline: string,
  ): Promise<Refusal | null> => {
    const content = loaded.document.instructions;
    try {
      const saved = await asReader(loaded, async () => {
        const current = await dependencies.readInstructions(botId);
        if (current.content !== content && sha256(current.content) === baseline)
          await dependencies.saveInstructions(botId, {
            content,
            revision: current.revision,
          });
        await dependencies.flushInstructions(botId);
      });
      return saved.refused;
    } catch {
      return UNFINISHED;
    }
  };

  /**
   * CAN-9833: the routine step, repeated by every attempt of the Add. A
   * sign-out or account switch before a create stops it; anything else that
   * leaves a routine without its record is "not finished", or Bots off.
   */
  const addRoutines = async (
    copy: Copy,
    writer: LoadedSharedBot,
    request: BotShareImportRequest,
  ): Promise<Refusal | { readonly routinesCreated: number }> => {
    // Rule I at each write; a refused fence wrote nothing.
    const fenced =
      <A extends unknown[], T>(write: (...args: A) => Promise<T>) =>
      async (...args: A): Promise<T> => {
        const done = await asReader(writer, () => write(...args));
        if (done.refused !== null) throw new RoutineFencedError(done.refused);
        return done.value;
      };
    const createRoutine = fenced(dependencies.createRoutine);
    const workflow = dependencies.workflowRoutines;
    try {
      const routinesCreated = await installSharedBotRoutines(
        copy.botId,
        copy.pending.importKey,
        writer.document.routines,
        {
          createRoutine,
          installWorkflowRoutine: (routine): Promise<boolean> =>
            installSharedBotWorkflowRoutine(
              copy.botId,
              copy.pending.importKey,
              routine,
              {
                hasRoutine: workflow.hasRoutine,
                readPipeline: workflow.readPipeline,
                savePipeline: fenced(workflow.savePipeline),
                createRoutine,
                claimPipeline: fenced(workflow.claimPipeline),
              },
            ),
          validateCreateRequest: validateAutomationCreateRequest,
          localPromptModelFields,
        },
        // CAN-9819: the consent is checked against the hash main computed
        // over the document written here, not the renderer's alone.
        { contentHash: writer.contentHash, routines: request.routinesConsent },
      );
      return { routinesCreated };
    } catch (error) {
      if (error instanceof RoutineFencedError) return error.refusal;
      return error instanceof SharedBotRoutinesUnfinishedError && error.labsOff
        ? refusal('experiment_off', 'Bots is a Labs feature.')
        : UNFINISHED;
    }
  };

  /**
   * Rule P: finishes a copy. Saves the shared instructions once (a retry
   * keeps edits made to them since), then writes the provenance durably,
   * last, so a copy without it is resumed from the pending import, not
   * taken as finished. Only then does the pending import go, and the
   * install is counted only once it is gone: a pending import that remains
   * always means its install was not counted, and the next Add finishes and
   * counts it. Rule S: until it is gone the Add is "not finished" and no
   * Bot is returned. Returns how many routines this Add gave the copy once
   * finished. Rule C: `addedPluginSelections` go in the provenance write.
   */
  const finishCopy = async (
    shareKey: string,
    copy: Copy,
    writer: LoadedSharedBot,
    request: BotShareImportRequest,
    account: string,
    addedPluginSelections: BotSettingsPatch['addedPluginSelections'],
  ): Promise<Refusal | { readonly routinesCreated: number }> => {
    if (!copy.pending.instructionsSaved) {
      let pending = copy.pending;
      let baseline = pending.instructionsBaseline;
      // Rule W′: the baseline is recorded before the first save, so a retry
      // after a failed save, in this process or after a restart, compares
      // against it, not the latest read.
      if (baseline === null) {
        const read = await instructionsBaseline(copy.botId, writer);
        if ('status' in read) return read;
        baseline = read.baseline;
        pending = { ...pending, instructionsBaseline: baseline };
        const notRecorded = await record(shareKey, writer, pending, UNFINISHED);
        if (notRecorded !== null) return notRecorded;
      }
      const instructionsRefused = await saveInstructions(
        copy.botId,
        writer,
        baseline,
      );
      if (instructionsRefused !== null) return instructionsRefused;
      const notRecorded = await record(
        shareKey,
        writer,
        { ...pending, instructionsSaved: true },
        UNFINISHED,
      );
      if (notRecorded !== null) return notRecorded;
    }
    const routines = await addRoutines(copy, writer, request);
    if ('status' in routines) return routines;
    try {
      const saved = await asReader(writer, () =>
        dependencies.updateSettings(copy.botId, {
          installedFrom: provenance(
            copy.botId,
            writer,
            copy.name,
            dependencies.now(),
          ),
          ...(addedPluginSelections === undefined
            ? {}
            : { addedPluginSelections }),
        }),
      );
      if (saved.refused !== null) return saved.refused;
    } catch {
      // Not confirmed durable: the pending import stays for the next Add.
      return UNFINISHED;
    }
    try {
      // Rule R: the receipt replaces the pending import in one write.
      await dependencies.pendingImports.finish(
        shareKey,
        request.idempotencyKey,
        { botId: copy.botId, accountDigest: sha256(account), shareKey },
      );
    } catch {
      return UNFINISHED;
    }
    // Rule O: only the Add that finished the copy counts it, as its account.
    if (request.linkAudience !== undefined)
      void dependencies
        .reportInstalled({
          source: writer.source,
          audience: request.linkAudience,
          account,
        })
        .catch(() => undefined);
    return routines;
  };

  const importNow = async (
    request: BotShareImportRequest,
  ): Promise<BotShareImportResponse> => {
    // Rule L: Bots may have been turned off while this Add was queued.
    labsOn();
    const account = await dependencies.currentAccount();
    if (account === null)
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    // Rule I: the Add runs as the account that read the review, or not at all.
    if (
      request.reviewerDigest !== undefined &&
      request.reviewerDigest !== sha256(account)
    )
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
    const loaded = await load(request.source);
    if ('status' in loaded) return loaded;
    // Rule I: a Team or Organization share is read and written as its
    // reader. An Add whose account changed before that read adds nothing, so
    // the pending import below is always the reader's.
    if (loaded.account !== null && loaded.account !== account)
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
    // Rule R: a replay of a finished Add answers from its receipt, before
    // Rule S could finish another import and before a newer version.
    const replay = await replayed(
      request.idempotencyKey,
      sha256(account),
      loaded.source,
    );
    if (replay !== null) return replay;
    if (loaded.contentHash !== request.expectedContentHash) {
      const inspection = await inspectionOf(loaded, true);
      return 'status' in inspection
        ? inspection
        : { status: 'changed', ...inspection };
    }
    // Rule K: the canonical cloud Bot id, not the link's id or audience,
    // from here on.
    const { source, document } = loaded;
    const shareKey = pendingImportKey(source);
    // Rule I: every write below is fenced against the account this Add
    // started as, not whichever is current, so a switch during a public
    // load adds nothing either.
    const writer: LoadedSharedBot = { ...loaded, account };
    const copies = await existingCopies(source);
    // CAN-10048: "Open it" creates, finishes and changes no Bot. With the
    // box ticked it installs the reviewed refs still missing (Rule N, the
    // same path as Add); the selections are Add's alone, so Rule C's
    // equal-set check doesn't apply and fewer missing now installs fewer.
    if (request.openBotId !== undefined) {
      const botId = request.openBotId;
      if (!copies.active.includes(botId))
        return copies.archived.includes(botId)
          ? refusal('archived_copy', ARCHIVED_COPY_MESSAGE)
          : refusal('failed', OPEN_GONE_MESSAGE);
      const consent = request.installMissing;
      const plugins =
        consent?.install === true
          ? await installReviewed(writer, consent)
          : { outcomes: [] };
      if ('status' in plugins) return plugins;
      return {
        status: 'imported',
        outcome: 'existing',
        botId,
        source,
        finishedEarlierAdd: false,
        routinesCreated: 0,
        pluginOutcomes: plugins.outcomes,
      };
    }
    const started = await startImport(
      shareKey,
      writer,
      sha256(account),
      request.idempotencyKey,
    );
    // Rule S: a pending import is the source of truth for its cloud Bot,
    // even when its copy is already listed (its provenance may be readable
    // but not durable). Every Add, plain or "Add another copy", finishes
    // that Bot and returns it; none starts a new create beside it.
    const imported = (
      outcome: 'created' | 'existing',
      botId: BotId,
      routinesCreated = 0,
      pluginOutcomes: readonly SharedBotPluginOutcome[] = [],
    ): BotShareImportResponse => ({
      status: 'imported',
      outcome,
      botId,
      source,
      finishedEarlierAdd: started.resumed,
      routinesCreated,
      pluginOutcomes,
    });
    if (!started.resumed) {
      if (!request.addAnotherCopy && copies.active[0] !== undefined)
        // A second click or window: land on the copy already added.
        return imported('existing', copies.active[0]);
      // Rule A: an archived copy is one the person has; only "Add another
      // copy" adds beside it. The share is reviewed again to say so.
      if (!request.addAnotherCopy && copies.archived[0] !== undefined)
        return refusal('archived_copy', ARCHIVED_COPY_MESSAGE);
    }
    // Rule C: an install covers exactly the missing set the person
    // reviewed. Any other set now, or one that can't be read, sends them
    // back to the review before any write.
    const consent = request.installMissing;
    if (consent?.install === true) {
      const now = await readPlugins(document.plugins);
      const reviewed = new Set(consent.reviewedMissingRefs);
      if (
        now === null ||
        now.missingRefs.length !== reviewed.size ||
        now.missingRefs.some((key) => !reviewed.has(key))
      ) {
        const inspection = await inspectionOf(loaded, true);
        return 'status' in inspection
          ? inspection
          : { status: 'plugins_changed', ...inspection };
      }
    }
    // Rule P: a create that already returned is not sent again.
    const made =
      started.pending.botId === null
        ? await createCopy(shareKey, started.pending, started.resumed, writer)
        : {
            pending: started.pending,
            botId: started.pending.botId,
            name: copyName(document.name, started.pending.attempt),
          };
    // Rule I: a sign-out or account switch before a write adds nothing more.
    if ('status' in made) return made;
    if ('ok' in made) {
      // A definite refusal created nothing under the last key; an unknown
      // outcome keeps the pending import for the next Add to replay.
      // Rule L: Bots off says nothing about a resumed attempt's earlier
      // outcome, so its pending import stays to be replayed.
      const unknown =
        made.reason === 'offline' ||
        made.reason === 'storage_failed' ||
        (made.reason === 'experiment_off' && started.resumed);
      if (!unknown)
        await dependencies.pendingImports
          .remove(shareKey)
          .catch(() => undefined);
      if (made.reason === 'experiment_off') return EXPERIMENT_OFF;
      if (made.reason === 'name_conflict')
        return refusal(
          'name_conflict',
          'You already have Bots with this name. Rename one and try again.',
        );
      return refusal('failed', ADD_FAILED_MESSAGE);
    }
    // Rule T and Rule W: a recorded Bot is checked before any write, on the
    // create's path and on resume alike.
    const copy = made.pending.provenanceChecked
      ? made
      : await checkCopy(shareKey, made, writer, {
          requestKey: request.idempotencyKey,
          accountDigest: sha256(account),
        });
    if ('status' in copy) return copy;
    // Rule T: a replay onto a finished copy writes and counts nothing.
    if ('finishedBotId' in copy)
      return copy.archived
        ? refusal('archived_copy', ARCHIVED_COPY_MESSAGE)
        : imported('existing', copy.finishedBotId);
    const plugins =
      consent === undefined ? null : await installReviewed(writer, consent);
    if (plugins !== null && 'status' in plugins) return plugins;
    const done = await finishCopy(
      shareKey,
      copy,
      writer,
      request,
      account,
      plugins?.selections,
    );
    return 'status' in done
      ? done
      : imported(
          'created',
          copy.botId,
          done.routinesCreated,
          plugins?.outcomes ?? [],
        );
  };

  return {
    inspect,
    importBot: async (request) => {
      if (!dependencies.isEnabled()) return EXPERIMENT_OFF;
      const run = (): Promise<BotShareImportResponse> =>
        importNow(request).catch((error: unknown) => {
          if (error instanceof CopiesUnreadableError) return COPIES_UNREADABLE;
          if (error instanceof LabsOffError) return EXPERIMENT_OFF;
          throw error;
        });
      const next = imports.then(run, run);
      imports = next.catch(() => undefined);
      return next;
    },
  };
}
