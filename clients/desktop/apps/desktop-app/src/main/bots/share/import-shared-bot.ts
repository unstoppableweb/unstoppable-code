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
 * - Rule N (no install): Add never installs, downloads or registers
 *   anything: no skill, no plugin, no marketplace.
 * - Rule M (no plugin catalog): neither the review nor Add reads this
 *   computer's plugin catalog, so no marketplace is refreshed, added or
 *   updated. The review lists the shared plugins from the document alone,
 *   and Add saves no plugin selections: the copy works without them, and
 *   the person picks them in Bot settings. Matching and install: CAN-9774.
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
 *   `finishedEarlierAdd`. No new create runs and no new key is made, so a
 *   retry of an unfinished "Add another copy" makes no second Bot. A Bot
 *   is returned only once its pending import is gone; until then the Add
 *   is "not finished" and the record stays. The review reports it
 *   (`pendingImport`), and the modal offers only Finish adding.
 * - Memory, chats and logins are never written: a share carries none.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  serializeSharedBotForHash,
  serializeSharedBotParts,
  type SharedBotDocument,
  type SharedBotValidationResult,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core';
import type {
  BotCreateRequest,
  BotCreateResponse,
} from '@canopy/desktop-shared/lib/bot-proposals';
import type {
  BotShareImportInspection,
  BotShareImportRequest,
  BotShareImportResponse,
  BotShareInspectImportResponse,
  SharedBotSource,
} from '@canopy/desktop-shared/lib/bot-share';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
} from '@canopy/desktop-shared/types';
import { CanopyCloudClientError } from '../../canopy-cloud/client';
import type { BotInstalledFrom, BotSettingsPatch } from '../bot-settings';

/** A share as the cloud returned it, before the install gate. */
export interface FetchedSharedBot {
  /**
   * Rule K: the share as the cloud resolved it. A public share's Bot id,
   * whichever accepted id the link used.
   */
  readonly source: SharedBotSource;
  readonly document: unknown;
  /** The server's hash of the document. */
  readonly contentHash: string;
  readonly authorUsername: string | null;
  /**
   * Rule I: the account whose credential read a Team or Organization share,
   * as `currentAccount` names it; null for a public share.
   */
  readonly reader: string | null;
}

export interface SharedBotImportDependencies {
  isEnabled: () => boolean;
  /**
   * The signed-in person's account (cloud origin and account), or null for
   * a guest (including the automatic one) or when signed out.
   */
  currentAccount: () => Promise<string | null>;
  /**
   * Runs `operation` while sign-in, sign-out and account switches wait for
   * it (Rule I). The operation never waits for an account change itself.
   */
  withAccountFence: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Imports that started a create and have not finished, by share. */
  pendingImports: PendingImportStore;
  /**
   * Whether this computer still has the Bot, not archived (Rule P): an
   * archived Bot's writes throw, so it is not resumed.
   */
  botResumable: (botId: BotId) => Promise<boolean>;
  /**
   * Throws `CanopyCloudClientError` when the cloud refuses, or
   * `missing-api-key` when no person is signed in for a scoped read.
   */
  fetch: (source: SharedBotSource) => Promise<FetchedSharedBot>;
  /** The one install gate (CAN-9523). */
  checkInstallable: (raw: unknown) => Promise<SharedBotValidationResult>;
  /**
   * The share each of this computer's Bots was added from, archived ones
   * included (Rule A). Rejects when a Bot's provenance can't be read.
   */
  listInstalledFrom: () => Promise<
    ReadonlyArray<{
      readonly botId: BotId;
      readonly source: SharedBotSource;
      readonly archived: boolean;
    }>
  >;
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

/**
 * An import in progress (Rule P). It holds no shared content: the create's
 * name, description and glyph come from the document of the same version.
 */
export interface PendingImport {
  /** With `attempt`, the create's key a replay sends again. */
  readonly importKey: string;
  readonly attempt: number;
  /** The version it adds; another version starts over. */
  readonly contentHash: string;
  /** sha256 of the account that started it; another starts over. */
  readonly accountDigest: string;
  /**
   * Rule W: the Bot the create made, recorded as soon as the create
   * returned, before any other step that can fail.
   */
  readonly botId: BotId | null;
  /**
   * Rule T: the copy scan found that Bot unfinished, so it is this import's
   * copy, not a finished one a replayed receipt returned. Until then, every
   * Add scans it before any write.
   */
  readonly provenanceChecked: boolean;
  /**
   * Rule W′: sha256 of that Bot's instructions before this import wrote
   * them, recorded before the first save. A save writes only while their
   * content still hashes to it, so a retry never overwrites the person's
   * edits. Content, not the reader's opaque revision: that revision is
   * per process, so it would read as an edit after every restart.
   */
  readonly instructionsBaseline: string | null;
  /** The shared instructions were saved to that Bot. */
  readonly instructionsSaved: boolean;
}

export interface PendingImportStore {
  get: (shareKey: string) => Promise<PendingImport | null>;
  put: (shareKey: string, pending: PendingImport) => Promise<void>;
  remove: (shareKey: string) => Promise<void>;
}

type Refusal = Extract<BotShareImportResponse, { status: 'refused' }>;
type BotCreateFailure = Extract<BotCreateResponse, { ok: false }>;

/** A copy the create made, and the pending import that names it. */
interface Copy {
  readonly pending: PendingImport;
  readonly botId: BotId;
  readonly name: string;
}

/**
 * Rule T: a create that replayed an earlier Add's receipt onto a copy that
 * is already finished. Nothing is written to it.
 */
interface FinishedCopy {
  readonly finishedBotId: BotId;
  readonly archived: boolean;
}

interface LoadedSharedBot {
  /** Rule K: the canonical share. */
  readonly source: SharedBotSource;
  readonly document: SharedBotDocument;
  readonly contentHash: string;
  readonly authorUsername: string | null;
  /** The account that read a Team or Organization share; null if public. */
  readonly account: string | null;
}

/** Name suffixes tried when this computer already has a Bot by that name. */
const MAX_NAME_ATTEMPTS = 10;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function refusal(reason: Refusal['reason'], message: string): Refusal {
  return { status: 'refused', reason, message };
}

const LOGIN_REQUIRED_MESSAGE = 'Log in to add shared Bots.';
const ADD_FAILED_MESSAGE = 'Couldn’t add the Bot. Try again.';
/** Rule A: an unreadable copy is not taken as no copy. Nothing is written. */
const COPIES_UNREADABLE = refusal(
  'failed',
  'Couldn’t check your Bots for a copy of this one. Try again.',
);
const ARCHIVED_COPY_MESSAGE =
  'You already have this Bot, but it’s archived. Review it again.';

/** Thrown by the copy check so each entry point refuses before any write. */
class CopiesUnreadableError extends Error {}
const UNFINISHED = refusal(
  'failed',
  'The Bot was added but not finished. Try again to finish it.',
);
const ACCOUNT_CHANGED_MESSAGE =
  'Your account changed. Review this Bot again before adding it.';

/**
 * Rule K: the one key of a cloud Bot, its canonical cloud Bot id, for
 * every comparison and count, whatever the share's audience. A saved
 * `installedFrom` keeps its kind and is read through this too, so it
 * needs no migration; it always holds the resolved Bot id.
 */
export function sharedBotCloudId(source: SharedBotSource): string {
  return source.kind === 'public' ? source.externalId : source.sharedBotId;
}

/** Rule K: the pending import of a cloud Bot, under any audience. */
function pendingImportKey(source: SharedBotSource): string {
  return `bot:${sharedBotCloudId(source)}`;
}

/** `Name`, then `Name (2)`, `Name (3)`… within the name limit. */
/** Rule T: a create key no earlier create intent has used. */
function newImportKey(requestKey: string): string {
  return `${requestKey}-${randomUUID().replace(/-/g, '')}`;
}

function copyName(name: string, attempt: number): string {
  if (attempt === 1) return name;
  const suffix = ` (${attempt})`;
  return `${name.slice(0, BOT_NAME_MAX_LENGTH - suffix.length).trimEnd()}${suffix}`;
}

function provenance(
  loaded: LoadedSharedBot,
  installedName: string,
  installedAt: Date,
): BotInstalledFrom {
  const parts = serializeSharedBotParts(loaded.document);
  const routines: Record<string, string> = {};
  for (const [routineId, part] of Object.entries(parts.routines))
    routines[routineId] = sha256(part);
  return {
    source: loaded.source,
    installedContentHash: loaded.contentHash,
    installedName,
    partHashes: {
      identity: sha256(parts.identity),
      instructions: sha256(parts.instructions),
      plugins: sha256(parts.plugins),
      routines,
    },
    installedAt: installedAt.toISOString(),
    dismissedContentHash: null,
  };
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

  /**
   * Rule I: null while the person who may write is still signed in and, for
   * a Team or Organization share, is the account that read it.
   */
  const refusalFor = (
    loaded: Pick<LoadedSharedBot, 'account'>,
    current: string | null,
  ): Refusal | null => {
    if (current === null)
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    if (loaded.account !== null && current !== loaded.account)
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
    return null;
  };
  const accountRefusal = async (
    loaded: Pick<LoadedSharedBot, 'account'>,
  ): Promise<Refusal | null> =>
    refusalFor(loaded, await dependencies.currentAccount());

  /**
   * Rule I at the write: checks the account inside the account fence and
   * writes there, so no write lands after the account the Add is bound to
   * (its start account, which read a Team share) changed. When refused,
   * nothing ran.
   */
  const asReader = <T>(
    loaded: Pick<LoadedSharedBot, 'account'>,
    write: () => Promise<T>,
  ): Promise<
    | { readonly refused: Refusal }
    | { readonly refused: null; readonly value: T }
  > =>
    dependencies.withAccountFence(async () => {
      const refused = await accountRefusal(loaded);
      return refused !== null
        ? { refused }
        : { refused: null, value: await write() };
    });

  /** Saves the pending import as the reader; `failure` if it can't. */
  const record = async (
    shareKey: string,
    loaded: LoadedSharedBot,
    pending: PendingImport,
    failure: Refusal,
  ): Promise<Refusal | null> => {
    try {
      const saved = await asReader(loaded, () =>
        dependencies.pendingImports.put(shareKey, pending),
      );
      return saved.refused;
    } catch {
      return failure;
    }
  };

  /** Fetches the share and runs the install gate; writes nothing. */
  const load = async (
    source: SharedBotSource,
  ): Promise<LoadedSharedBot | Refusal> => {
    // A Team or Organization share is read as its person, and stays theirs.
    if (
      source.kind === 'shared' &&
      (await dependencies.currentAccount()) === null
    )
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    let fetched: FetchedSharedBot;
    try {
      fetched = await dependencies.fetch(source);
    } catch (error) {
      const status =
        error instanceof CanopyCloudClientError ? error.status : undefined;
      // A rejected or missing credential: log in again (the modal's Log in).
      if (
        status === 401 ||
        (error instanceof CanopyCloudClientError &&
          error.code === 'missing-api-key')
      )
        return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
      if (status === 404 || status === 403)
        return refusal(
          'not_found',
          'This Bot isn’t shared anymore, or you can’t see it.',
        );
      return refusal('failed', 'Couldn’t load this Bot. Try again.');
    }
    const checked = await dependencies.checkInstallable(fetched.document);
    if (!checked.ok) return refusal('not_installable', checked.error);
    const contentHash = sha256(serializeSharedBotForHash(checked.document));
    if (contentHash !== fetched.contentHash)
      return refusal(
        'not_installable',
        'This Bot doesn’t match its shared version. Ask its creator to share it again.',
      );
    // Rule I: the reader is the account whose credential made the read, so
    // a switch and back meanwhile (A, B, A) can't pass B's read as A's.
    const account = source.kind === 'shared' ? fetched.reader : null;
    if (source.kind === 'shared' && account === null)
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    const changed = account === null ? null : await accountRefusal({ account });
    if (changed !== null) return changed;
    return {
      source: fetched.source,
      document: checked.document,
      contentHash,
      authorUsername: fetched.authorUsername,
      account,
    };
  };

  /** Rule A: active and archived copies; rejects when one can't be read. */
  const existingCopies = async (
    source: SharedBotSource,
  ): Promise<{ active: BotId[]; archived: BotId[] }> => {
    let installed: Awaited<
      ReturnType<SharedBotImportDependencies['listInstalledFrom']>
    >;
    try {
      installed = await dependencies.listInstalledFrom();
    } catch {
      throw new CopiesUnreadableError();
    }
    const cloudId = sharedBotCloudId(source);
    const copies = installed.filter(
      (entry) => sharedBotCloudId(entry.source) === cloudId,
    );
    return {
      active: copies.filter((copy) => !copy.archived).map((copy) => copy.botId),
      archived: copies
        .filter((copy) => copy.archived)
        .map((copy) => copy.botId),
    };
  };

  /**
   * Rule P: an Add of this version by this account continues the stored
   * pending import while its Bot, if made, exists and isn't archived.
   * Otherwise the record is replaced, never resumed.
   */
  const resumable = async (
    stored: PendingImport,
    contentHash: string,
    accountDigest: string,
  ): Promise<boolean> =>
    stored.contentHash === contentHash &&
    stored.accountDigest === accountDigest &&
    (stored.botId === null || (await dependencies.botResumable(stored.botId)));

  /**
   * Rule I: the account is read again after the copy scan, the last thing
   * the review awaits. A Team or Organization share read by another account
   * since, or an Add whose person signed out (`signedInOnly`), gets a
   * refusal and no document. Rule M: no plugin catalog is read.
   */
  const inspectionOf = async (
    loaded: LoadedSharedBot,
    signedInOnly: boolean,
  ): Promise<BotShareImportInspection | Refusal> => {
    const botsEnabled = dependencies.isEnabled();
    // Bots off: this computer's Bots are not read.
    const copies = botsEnabled
      ? await existingCopies(loaded.source)
      : { active: [], archived: [] };
    // Rule S: an earlier Add's unfinished Bot, for the account signed in.
    const reader = botsEnabled ? await dependencies.currentAccount() : null;
    const stored =
      reader === null
        ? null
        : await dependencies.pendingImports.get(
            pendingImportKey(loaded.source),
          );
    const pending =
      stored !== null &&
      reader !== null &&
      (await resumable(stored, loaded.contentHash, sha256(reader)));
    const current = await dependencies.currentAccount();
    if (signedInOnly || loaded.account !== null) {
      const refused = refusalFor(loaded, current);
      if (refused !== null) return refused;
    }
    return {
      document: loaded.document,
      authorUsername: loaded.authorUsername,
      contentHash: loaded.contentHash,
      existingBotIds: copies.active,
      archivedBotIds: copies.archived,
      pendingImport: pending && current === reader,
      botsEnabled,
      // A public share shows its preview to a guest, with the log-in gate.
      signedIn: current !== null,
    };
  };

  const inspect: SharedBotImporter['inspect'] = async (source) => {
    const loaded = await load(source);
    if ('status' in loaded) return loaded;
    try {
      const inspection = await inspectionOf(loaded, false);
      return 'status' in inspection
        ? inspection
        : { status: 'ready', ...inspection };
    } catch (error) {
      if (error instanceof CopiesUnreadableError) return COPIES_UNREADABLE;
      throw error;
    }
  };

  /**
   * Rule P: the pending import to continue, or a new one. A record for
   * another version or account, or whose Bot is gone or archived, is
   * replaced under a new key, so no receipt of the old import replays.
   */
  const startImport = async (
    shareKey: string,
    loaded: LoadedSharedBot,
    accountDigest: string,
    requestKey: string,
  ): Promise<{
    readonly pending: PendingImport;
    readonly resumed: boolean;
  }> => {
    const fresh = (importKey: string): PendingImport => ({
      importKey,
      attempt: 1,
      contentHash: loaded.contentHash,
      accountDigest,
      botId: null,
      provenanceChecked: false,
      instructionsBaseline: null,
      instructionsSaved: false,
    });
    const stored = await dependencies.pendingImports.get(shareKey);
    if (stored === null) return { pending: fresh(requestKey), resumed: false };
    if (await resumable(stored, loaded.contentHash, accountDigest))
      return { pending: stored, resumed: true };
    return { pending: fresh(newImportKey(requestKey)), resumed: false };
  };

  /**
   * Rule O: saves the pending import before each create attempt, so a later
   * Add replays that attempt's key and lands on the Bot it made. Rule P and
   * Rule W: records that Bot as soon as the create returns, before the copy
   * scan, so no failure after the create leaves it unrecorded. The Bot is
   * recorded unchecked: `checkCopy` decides whether it is this import's.
   */
  const createCopy = async (
    shareKey: string,
    start: PendingImport,
    resumed: boolean,
    loaded: LoadedSharedBot,
  ): Promise<Copy | Refusal | BotCreateFailure> => {
    const { document } = loaded;
    let failure: BotCreateFailure = { ok: false, reason: 'name_conflict' };
    for (
      let attempt = start.attempt;
      attempt <= MAX_NAME_ATTEMPTS;
      attempt += 1
    ) {
      const pending = { ...start, attempt };
      const notRecorded = await record(
        shareKey,
        loaded,
        pending,
        refusal('failed', ADD_FAILED_MESSAGE),
      );
      if (notRecorded !== null) return notRecorded;
      const create = await asReader(loaded, () =>
        dependencies.createBot({
          // Each name is its own create, so a replay retraces the same steps.
          idempotencyKey: `${start.importKey}-${attempt}`,
          name: copyName(document.name, attempt),
          description: document.description,
          glyph: document.glyph,
          pins: [],
        }),
      );
      if (create.refused !== null) {
        // Nothing was created under this attempt, unless it is the resumed
        // one, whose earlier outcome is unknown and stays to be replayed.
        if (!resumed || attempt !== start.attempt)
          await dependencies.pendingImports
            .remove(shareKey)
            .catch(() => undefined);
        return create.refused;
      }
      const created = create.value;
      if (created.ok) {
        const named = {
          ...pending,
          botId: created.bot.botId,
          provenanceChecked: false,
        };
        return (
          (await record(shareKey, loaded, named, UNFINISHED)) ?? {
            pending: named,
            botId: created.bot.botId,
            name: created.bot.name,
          }
        );
      }
      if (created.reason !== 'name_conflict') return created;
      failure = created;
    }
    return failure;
  };

  /**
   * Rule T: a recorded Bot the copy scan hasn't checked yet, fresh from the
   * create or left by an Add whose scan failed. A Bot that already has
   * provenance for this cloud Bot was finished by an earlier Add whose
   * create receipt this import's key replayed. It is not this import's
   * copy: no instructions, settings or install count, and the pending
   * import goes so its key is not replayed again. An unreadable scan
   * rejects and keeps the pending import, Bot recorded, for the next Add.
   * Rule S: a finished Bot is returned only once the pending import is
   * gone. Otherwise the Bot is recorded as checked, this import's copy.
   */
  const checkCopy = async (
    shareKey: string,
    copy: Copy,
    loaded: LoadedSharedBot,
  ): Promise<Copy | FinishedCopy | Refusal> => {
    const copies = await existingCopies(loaded.source);
    const archived = copies.archived.includes(copy.botId);
    if (archived || copies.active.includes(copy.botId)) {
      try {
        await dependencies.pendingImports.remove(shareKey);
      } catch {
        return UNFINISHED;
      }
      return { finishedBotId: copy.botId, archived };
    }
    const checked = { ...copy.pending, provenanceChecked: true };
    return (
      (await record(shareKey, loaded, checked, UNFINISHED)) ?? {
        ...copy,
        pending: checked,
      }
    );
  };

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
   * Rule P: finishes a copy. Saves the shared instructions once (a retry
   * keeps edits made to them since), then writes the provenance durably,
   * last, so a copy without it is resumed from the pending import, not
   * taken as finished. Only then does the pending import go, and the
   * install is counted only once it is gone: a pending import that remains
   * always means its install was not counted, and the next Add finishes and
   * counts it. Rule S: until it is gone the Add is "not finished" and no
   * Bot is returned. Null once finished. Rule M: no plugin selections are
   * written.
   */
  const finishCopy = async (
    shareKey: string,
    copy: Copy,
    writer: LoadedSharedBot,
    request: BotShareImportRequest,
    account: string,
  ): Promise<Refusal | null> => {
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
    try {
      const saved = await asReader(writer, () =>
        dependencies.updateSettings(copy.botId, {
          installedFrom: provenance(writer, copy.name, dependencies.now()),
        }),
      );
      if (saved.refused !== null) return saved.refused;
    } catch {
      // Not confirmed durable: the pending import stays for the next Add.
      return UNFINISHED;
    }
    try {
      await dependencies.pendingImports.remove(shareKey);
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
    return null;
  };

  const importNow = async (
    request: BotShareImportRequest,
  ): Promise<BotShareImportResponse> => {
    const account = await dependencies.currentAccount();
    if (account === null)
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    const loaded = await load(request.source);
    if ('status' in loaded) return loaded;
    // Rule I: a Team or Organization share is read and written as its
    // reader. An Add whose account changed before that read adds nothing, so
    // the pending import below is always the reader's.
    if (loaded.account !== null && loaded.account !== account)
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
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
    ): BotShareImportResponse => ({
      status: 'imported',
      outcome,
      botId,
      source,
      finishedEarlierAdd: started.resumed,
      routinesCreated: 0,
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
      if (made.reason !== 'offline' && made.reason !== 'storage_failed')
        await dependencies.pendingImports
          .remove(shareKey)
          .catch(() => undefined);
      if (made.reason === 'experiment_off')
        return refusal('experiment_off', 'Bots is a Labs feature.');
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
      : await checkCopy(shareKey, made, writer);
    if ('status' in copy) return copy;
    // Rule T: a replay onto a finished copy writes and counts nothing.
    if ('finishedBotId' in copy)
      return copy.archived
        ? refusal('archived_copy', ARCHIVED_COPY_MESSAGE)
        : imported('existing', copy.finishedBotId);
    const done = await finishCopy(shareKey, copy, writer, request, account);
    return done ?? imported('created', copy.botId);
  };

  return {
    inspect,
    importBot: async (request) => {
      if (!dependencies.isEnabled())
        return refusal('experiment_off', 'Bots is a Labs feature.');
      const run = (): Promise<BotShareImportResponse> =>
        importNow(request).catch((error: unknown) => {
          if (error instanceof CopiesUnreadableError) return COPIES_UNREADABLE;
          throw error;
        });
      const next = imports.then(run, run);
      imports = next.catch(() => undefined);
      return next;
    },
  };
}
