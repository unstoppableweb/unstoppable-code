/**
 * Adding a shared Bot (CAN-9527). The review half (fetch, install gate,
 * account check and this computer's copies) writes nothing. The Add's
 * copy-creation, replay and plugin steps (`createSharedBotCopySteps`) write
 * only through the dependencies they are given. Electron main's Add
 * (`import-shared-bot.ts`) runs on both; the rules named here are described
 * in its header, and Rules T and W at the steps that cite them.
 */
import { createHash, randomUUID } from 'node:crypto';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core';
import {
  serializeSharedBotForHash,
  type SharedBotDocument,
  type SharedBotValidationResult,
} from '@canopy/protocol/bots';
import type {
  BotShareImportInspection,
  BotShareImportRequest,
  BotShareImportResponse,
  BotShareInspectImportResponse,
  SharedBotPluginOutcome,
  SharedBotSource,
} from '@canopy/protocol/bots/share-desktop';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { BotSettingsPatch } from '../bot-home';

/** What a selection of one present shared ref is. */
export type SharedBotPluginSelection =
  | {
      readonly kind: 'skill';
      readonly sourceId: string;
      readonly skillName: string;
    }
  | {
      readonly kind: 'plugin';
      readonly marketplaceId: string;
      readonly pluginName: string;
    };

/** A shared Bot's refs against this computer's cached catalog (CAN-9774). */
export interface SharedBotPluginsOnComputer {
  /** `getShareablePluginRefKey` keys not on this computer. */
  readonly missingRefs: readonly string[];
  /** Those of `missingRefs` known not to install (CAN-9966). */
  readonly uninstallableRefs: readonly string[];
  /** The present refs, by key, with what selecting each means. */
  readonly present: ReadonlyArray<{
    readonly key: string;
    readonly selection: SharedBotPluginSelection;
  }>;
}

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

/** Rule R: what a finished Add made, for a replay of its request key. */
export interface ImportReceipt {
  readonly botId: BotId;
  /** sha256 of the account the Add ran as; another account reads none. */
  readonly accountDigest: string;
  /** Rule K: the cloud Bot it was a copy of; another share reads none. */
  readonly shareKey: string;
}

export interface PendingImportStore {
  get: (shareKey: string) => Promise<PendingImport | null>;
  put: (shareKey: string, pending: PendingImport) => Promise<void>;
  remove: (shareKey: string) => Promise<void>;
  /** Rule R: the receipt a finished Add left for this key; rejects unread. */
  receipt: (requestKey: string) => Promise<ImportReceipt | null>;
  /**
   * Rule R: removes the share's pending import and leaves the receipt, in
   * one durable write, so a crash leaves one or the other.
   */
  finish: (
    shareKey: string,
    requestKey: string,
    receipt: ImportReceipt,
  ) => Promise<void>;
}

/** What the review reads; the Add's dependencies extend these. */
export interface SharedBotInspectDependencies {
  isEnabled: () => boolean;
  /**
   * The signed-in person's account (cloud origin and account), or null for
   * a guest (including the automatic one) or when signed out.
   */
  currentAccount: () => Promise<string | null>;
  /** Imports that started a create and have not finished, by share. */
  pendingImports: Pick<PendingImportStore, 'get'>;
  /**
   * Whether this computer still has the Bot, not archived (Rule P): an
   * archived Bot's writes throw, so it is not resumed.
   */
  botResumable: (botId: BotId) => Promise<boolean>;
  /** Rejects when the cloud refuses; see `SharedBotFetchFailureStatus`. */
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
   * CAN-9774 Rule M: the refs against the cached catalog, never refreshing,
   * adding or installing anything. Null when that can't be told.
   */
  resolvePlugins: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<SharedBotPluginsOnComputer | null>;
}

/** A rejected `fetch`: its HTTP status, a missing credential, or null. */
export type SharedBotFetchFailureStatus = (
  error: unknown,
) => number | 'missing_credential' | null;

export type SharedBotRefusal = Extract<
  BotShareImportResponse,
  { status: 'refused' }
>;

/** A share through the install gate. */
export interface LoadedSharedBot {
  /** Rule K: the canonical share. */
  readonly source: SharedBotSource;
  readonly document: SharedBotDocument;
  readonly contentHash: string;
  readonly authorUsername: string | null;
  /** The account that read a Team or Organization share; null if public. */
  readonly account: string | null;
}

function refusal(
  reason: SharedBotRefusal['reason'],
  message: string,
): SharedBotRefusal {
  return { status: 'refused', reason, message };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const LOGIN_REQUIRED_MESSAGE = 'Log in to add shared Bots.';
const ACCOUNT_CHANGED_MESSAGE =
  'Your account changed. Review this Bot again before adding it.';
/** Rule A: an unreadable copy is not taken as no copy. Nothing is written. */
const COPIES_UNREADABLE: SharedBotRefusal = refusal(
  'failed',
  'Couldn’t check your Bots for a copy of this one. Try again.',
);
const EXPERIMENT_OFF: SharedBotRefusal = refusal(
  'experiment_off',
  'Bots is a Labs feature.',
);
export {
  ACCOUNT_CHANGED_MESSAGE as SHARED_BOT_ACCOUNT_CHANGED_MESSAGE,
  COPIES_UNREADABLE as SHARED_BOT_COPIES_UNREADABLE,
  EXPERIMENT_OFF as SHARED_BOT_EXPERIMENT_OFF,
  LOGIN_REQUIRED_MESSAGE as SHARED_BOT_LOGIN_REQUIRED_MESSAGE,
  refusal as sharedBotRefusal,
};

/** Thrown by the copy check so each entry point refuses before any write. */
export class SharedBotCopiesUnreadableError extends Error {}
/** Rule L: Bots is off; each entry point refuses before any write. */
export class SharedBotLabsOffError extends Error {}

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
export function pendingImportKey(source: SharedBotSource): string {
  return `bot:${sharedBotCloudId(source)}`;
}

/** The review steps; the Add runs on the same ones. */
export interface SharedBotInspector {
  /** Reviews a share for the install modal; writes nothing. */
  inspect: (source: SharedBotSource) => Promise<BotShareInspectImportResponse>;
  load: (
    source: SharedBotSource,
  ) => Promise<LoadedSharedBot | SharedBotRefusal>;
  inspectionOf: (
    loaded: LoadedSharedBot,
    signedInOnly: boolean,
  ) => Promise<BotShareImportInspection | SharedBotRefusal>;
  existingCopies: (
    source: SharedBotSource,
  ) => Promise<{ active: BotId[]; archived: BotId[] }>;
  resumable: (
    stored: PendingImport,
    contentHash: string,
    accountDigest: string,
  ) => Promise<boolean>;
  readPlugins: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<SharedBotPluginsOnComputer | null>;
  /** Rule I: the refusal for `current`, the account read just now. */
  refusalFor: (
    loaded: Pick<LoadedSharedBot, 'account'>,
    current: string | null,
  ) => SharedBotRefusal | null;
  accountRefusal: (
    loaded: Pick<LoadedSharedBot, 'account'>,
  ) => Promise<SharedBotRefusal | null>;
  labsOn: () => void;
}

export function createSharedBotInspector(
  dependencies: SharedBotInspectDependencies,
  fetchFailureStatus: SharedBotFetchFailureStatus,
): SharedBotInspector {
  /**
   * Rule I: null while the person who may write is still signed in and, for
   * a Team or Organization share, is the account that read it.
   */
  const refusalFor = (
    loaded: Pick<LoadedSharedBot, 'account'>,
    current: string | null,
  ): SharedBotRefusal | null => {
    if (current === null)
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    if (loaded.account !== null && current !== loaded.account)
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
    return null;
  };
  const accountRefusal = async (
    loaded: Pick<LoadedSharedBot, 'account'>,
  ): Promise<SharedBotRefusal | null> =>
    refusalFor(loaded, await dependencies.currentAccount());

  /** Fetches the share and runs the install gate; writes nothing. */
  const load = async (
    source: SharedBotSource,
  ): Promise<LoadedSharedBot | SharedBotRefusal> => {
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
      const status = fetchFailureStatus(error);
      // A rejected or missing credential: log in again (the modal's Log in).
      if (status === 401 || status === 'missing_credential')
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

  /** Rule L: the one Labs check inside the queue. */
  const labsOn = (): void => {
    if (!dependencies.isEnabled()) throw new SharedBotLabsOffError();
  };

  /** Rule A: active and archived copies; rejects when one can't be read. */
  const existingCopies = async (
    source: SharedBotSource,
  ): Promise<{ active: BotId[]; archived: BotId[] }> => {
    let installed: Awaited<
      ReturnType<SharedBotInspectDependencies['listInstalledFrom']>
    >;
    try {
      installed = await dependencies.listInstalledFrom();
    } catch {
      throw new SharedBotCopiesUnreadableError();
    }
    // Rule L: Bots off hides every Bot; that is not "no copy".
    labsOn();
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
  ): Promise<boolean> => {
    if (
      stored.contentHash !== contentHash ||
      stored.accountDigest !== accountDigest
    )
      return false;
    if (stored.botId === null) return true;
    const exists = await dependencies.botResumable(stored.botId);
    // Rule L: a Bot hidden because Bots is off is not a Bot gone.
    labsOn();
    return exists;
  };

  /** Rule M: the cached catalog read; any failure reads as unknown. */
  const readPlugins = (
    refs: readonly ShareablePluginRef[],
  ): Promise<SharedBotPluginsOnComputer | null> =>
    dependencies.resolvePlugins(refs).catch(() => null);

  /**
   * Rule I: the account is read again after the copy scan, the last thing
   * the review awaits. A Team or Organization share read by another account
   * since, or an Add whose person signed out (`signedInOnly`), gets a
   * refusal and no document. Rule M′: the plugin catalog is read from the
   * cache only, never refreshed.
   */
  const inspectionOf = async (
    loaded: LoadedSharedBot,
    signedInOnly: boolean,
  ): Promise<BotShareImportInspection | SharedBotRefusal> => {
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
    // CAN-9774: what Add could install, from the cached catalog only.
    const plugins = botsEnabled
      ? await readPlugins(loaded.document.plugins)
      : null;
    const current = await dependencies.currentAccount();
    if (signedInOnly || loaded.account !== null) {
      const refused = refusalFor(loaded, current);
      if (refused !== null) return refused;
    }
    return {
      document: loaded.document,
      authorUsername: loaded.authorUsername,
      contentHash: loaded.contentHash,
      missingRefs: plugins === null ? null : plugins.missingRefs,
      uninstallableRefs: plugins === null ? [] : plugins.uninstallableRefs,
      existingBotIds: copies.active,
      archivedBotIds: copies.archived,
      pendingImport: pending && current === reader,
      botsEnabled,
      reviewerDigest: current === null ? null : sha256(current),
      // A public share shows its preview to a guest, with the log-in gate.
      signedIn: current !== null,
    };
  };

  /** Reviews a share for the install modal; writes nothing. */
  const inspect = async (
    source: SharedBotSource,
  ): Promise<BotShareInspectImportResponse> => {
    const loaded = await load(source);
    if ('status' in loaded) return loaded;
    const review = async (): Promise<BotShareInspectImportResponse> => {
      const inspection = await inspectionOf(loaded, false);
      return 'status' in inspection
        ? inspection
        : { status: 'ready', ...inspection };
    };
    // Rule L: Bots turned off during the review reviews again as Bots off,
    // which reads none of this computer's Bots.
    for (const last of [false, true])
      try {
        return await review();
      } catch (error) {
        if (error instanceof SharedBotCopiesUnreadableError)
          return COPIES_UNREADABLE;
        if (!(error instanceof SharedBotLabsOffError)) throw error;
        if (last) return EXPERIMENT_OFF;
      }
    return EXPERIMENT_OFF;
  };

  return {
    inspect,
    load,
    inspectionOf,
    existingCopies,
    resumable,
    readPlugins,
    refusalFor,
    accountRefusal,
    labsOn,
  };
}

/** Why the create of a copy was refused or could not finish. */
export type SharedBotCopyCreateFailureReason =
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'experiment_off'
  | 'storage_failed'
  /** The outcome is unknown: replay the same request (same key). */
  | 'offline';

/** The create of a copy: no instructions, those are saved after it. */
export interface SharedBotCopyCreateRequest {
  readonly idempotencyKey: string;
  readonly name: string;
  readonly description: SharedBotDocument['description'];
  readonly glyph: SharedBotDocument['glyph'];
  readonly pins: string[];
}

export type SharedBotCopyCreateResponse =
  | {
      readonly ok: true;
      readonly bot: { readonly botId: BotId; readonly name: string };
    }
  | { readonly ok: false; readonly reason: SharedBotCopyCreateFailureReason };

/** What the Add's copy and plugin steps write through (CAN-9910 BS-6a). */
export interface SharedBotCopyStepsDependencies {
  /**
   * Runs `operation` while sign-in, sign-out and account switches wait for
   * it (Rule I). The operation never waits for an account change itself.
   */
  withAccountFence: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Imports that started a create and have not finished, by share. */
  pendingImports: PendingImportStore;
  /** Creates the copy under the import's own key; sends no instructions. */
  createBot: (
    request: SharedBotCopyCreateRequest,
  ) => Promise<SharedBotCopyCreateResponse>;
  /**
   * CAN-9968: saves which plugins a share named, before any is installed or
   * selected. Rejects when that isn't saved.
   */
  recordSharedRefs: (refs: readonly ShareablePluginRef[]) => Promise<void>;
  /**
   * CAN-9774 Rule N: installs the refs, keeping a skill already in its
   * folder; one outcome per ref. Never rejects.
   */
  installPlugins: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<readonly SharedBotPluginOutcome[]>;
  /**
   * CAN-9966: the shared refs a present plugin is selected by under its own
   * name, which the share must record too. Required: the caller supplies
   * its plugin-name match.
   */
  selectedPluginRefs: (
    selected: ReadonlyArray<{
      readonly ref: ShareablePluginRef;
      readonly selection: SharedBotPluginSelection;
    }>,
  ) => ShareablePluginRef[];
}

type Refusal = SharedBotRefusal;
type BotCreateFailure = Extract<SharedBotCopyCreateResponse, { ok: false }>;

/** Rule R: the request key and account a finishing Add leaves a receipt for. */
interface Receipting {
  readonly requestKey: string;
  readonly accountDigest: string;
}

/** A copy the create made, and the pending import that names it. */
export interface SharedBotImportCopy {
  readonly pending: PendingImport;
  readonly botId: BotId;
  readonly name: string;
}
type Copy = SharedBotImportCopy;

/**
 * Rule T: a create that replayed an earlier Add's receipt onto a copy that
 * is already finished. Nothing is written to it.
 */
interface FinishedCopy {
  readonly finishedBotId: BotId;
  readonly archived: boolean;
}

/** Name suffixes tried when this computer already has a Bot by that name. */
const MAX_NAME_ATTEMPTS = 10;

const ADD_FAILED_MESSAGE = 'Couldn’t add the Bot. Try again.';
const ARCHIVED_COPY_MESSAGE =
  'You already have this Bot, but it’s archived. Review it again.';
const UNFINISHED: SharedBotRefusal = refusal(
  'failed',
  'The Bot was added but not finished. Try again to finish it.',
);
export {
  ADD_FAILED_MESSAGE as SHARED_BOT_ADD_FAILED_MESSAGE,
  ARCHIVED_COPY_MESSAGE as SHARED_BOT_ARCHIVED_COPY_MESSAGE,
  UNFINISHED as SHARED_BOT_UNFINISHED,
};

/** Rule T: a create key no earlier create intent has used. */
function newImportKey(requestKey: string): string {
  return `${requestKey}-${randomUUID().replace(/-/g, '')}`;
}

/** `Name`, then `Name (2)`, `Name (3)`… within the name limit. */
export function sharedBotCopyName(name: string, attempt: number): string {
  if (attempt === 1) return name;
  const suffix = ` (${attempt})`;
  return `${name.slice(0, BOT_NAME_MAX_LENGTH - suffix.length).trimEnd()}${suffix}`;
}
const copyName = sharedBotCopyName;

/** The Add's copy-creation, replay and plugin steps; see each step. */
export interface SharedBotCopySteps {
  asReader: <T>(
    loaded: Pick<LoadedSharedBot, 'account'>,
    write: () => Promise<T>,
  ) => Promise<
    | { readonly refused: Refusal }
    | { readonly refused: null; readonly value: T }
  >;
  record: (
    shareKey: string,
    loaded: LoadedSharedBot,
    pending: PendingImport,
    failure: Refusal,
  ) => Promise<Refusal | null>;
  startImport: (
    shareKey: string,
    loaded: LoadedSharedBot,
    accountDigest: string,
    requestKey: string,
  ) => Promise<{ readonly pending: PendingImport; readonly resumed: boolean }>;
  createCopy: (
    shareKey: string,
    start: PendingImport,
    resumed: boolean,
    loaded: LoadedSharedBot,
  ) => Promise<Copy | Refusal | BotCreateFailure>;
  checkCopy: (
    shareKey: string,
    copy: Copy,
    loaded: LoadedSharedBot,
    receipt: Receipting,
  ) => Promise<Copy | FinishedCopy | Refusal>;
  installReviewed: (
    writer: LoadedSharedBot,
    consent: NonNullable<BotShareImportRequest['installMissing']>,
  ) => Promise<
    | Refusal
    | {
        readonly outcomes: readonly SharedBotPluginOutcome[];
        readonly selections: BotSettingsPatch['addedPluginSelections'];
      }
  >;
  replayed: (
    requestKey: string,
    accountDigest: string,
    source: SharedBotSource,
  ) => Promise<BotShareImportResponse | null>;
}

/**
 * The Add's copy-creation, replay and plugin steps (Rules I, N, C, O, P, R,
 * T, W), on the review's steps. Electron main's Add runs on these.
 */
export function createSharedBotCopySteps(
  dependencies: SharedBotCopyStepsDependencies,
  inspector: Pick<
    SharedBotInspector,
    'existingCopies' | 'resumable' | 'readPlugins' | 'accountRefusal'
  >,
): SharedBotCopySteps {
  const { existingCopies, resumable, readPlugins, accountRefusal } = inspector;
  const { selectedPluginRefs } = dependencies;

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
    receipt: Receipting,
  ): Promise<Copy | FinishedCopy | Refusal> => {
    const copies = await existingCopies(loaded.source);
    const archived = copies.archived.includes(copy.botId);
    if (archived || copies.active.includes(copy.botId)) {
      try {
        // Rule R: this Add's answer is that Bot; a replay gets it too.
        await dependencies.pendingImports.finish(shareKey, receipt.requestKey, {
          botId: copy.botId,
          accountDigest: receipt.accountDigest,
          shareKey,
        });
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
   * Rule N: installs the reviewed refs still missing, when ticked, after
   * checking the account again; then (Rule C) the selections of the shared
   * refs present now, leaving out any whose install failed here. Installs
   * are this computer's, not the Bot's: a failure only leaves a ref out.
   */
  const installReviewed = async (
    writer: LoadedSharedBot,
    consent: NonNullable<BotShareImportRequest['installMissing']>,
  ): Promise<
    | Refusal
    | {
        readonly outcomes: readonly SharedBotPluginOutcome[];
        readonly selections: BotSettingsPatch['addedPluginSelections'];
      }
  > => {
    const refs = writer.document.plugins;
    const failedOutcome = (key: string): SharedBotPluginOutcome => ({
      key,
      outcome: 'failed',
      reason: 'install_failed',
    });
    // CAN-9968: without the record nothing later could tell where a plugin
    // came from, so nothing is installed or selected.
    const record = (named: readonly ShareablePluginRef[]): Promise<boolean> =>
      dependencies.recordSharedRefs(named).then(
        () => true,
        () => false,
      );
    if (!(await record(refs)))
      return {
        outcomes: consent.install
          ? consent.reviewedMissingRefs.map(failedOutcome)
          : [],
        selections: { skillRefs: [], pluginRefs: [] },
      };
    let outcomes: readonly SharedBotPluginOutcome[] = [];
    if (consent.install) {
      const reviewed = new Set(consent.reviewedMissingRefs);
      const before = await readPlugins(refs);
      // Unknown now: nothing installs, and every reviewed ref is reported.
      const missing = new Set(before?.missingRefs ?? reviewed);
      const toInstall = refs.filter((ref) => {
        const key = getShareablePluginRefKey(ref);
        return reviewed.has(key) && missing.has(key);
      });
      if (before === null)
        outcomes = toInstall.map((ref) =>
          failedOutcome(getShareablePluginRefKey(ref)),
        );
      else if (toInstall.length > 0) {
        const refused = await accountRefusal(writer);
        if (refused !== null) return refused;
        outcomes = await dependencies
          .installPlugins(toInstall)
          .catch(() =>
            toInstall.map((ref) =>
              failedOutcome(getShareablePluginRefKey(ref)),
            ),
          );
      }
    }
    const failedKeys = new Set(
      outcomes.flatMap((entry) =>
        entry.outcome === 'failed' ? [entry.key] : [],
      ),
    );
    const after = await readPlugins(refs);
    let present = (after?.present ?? []).filter(
      (entry) => !failedKeys.has(entry.key),
    );
    // CAN-9966: a plugin is selected by its own name, so that is recorded too.
    const renamed = selectedPluginRefs(
      present.flatMap(({ key, selection }) =>
        refs
          .filter((ref) => getShareablePluginRefKey(ref) === key)
          .map((ref) => ({ ref, selection })),
      ),
    );
    if (renamed.length > 0 && !(await record(renamed))) present = [];
    // An install that reported success but isn't matched now is reported
    // as not installed, as it is not selected. An unreadable catalog keeps
    // the installer's outcomes and selects nothing.
    if (after !== null) {
      const presentKeys = new Set(present.map((entry) => entry.key));
      outcomes = outcomes.map((entry) =>
        entry.outcome !== 'failed' && !presentKeys.has(entry.key)
          ? failedOutcome(entry.key)
          : entry,
      );
    }
    return {
      outcomes,
      selections: {
        skillRefs: present.flatMap(({ selection }) =>
          selection.kind === 'skill'
            ? [{ sourceId: selection.sourceId, skillName: selection.skillName }]
            : [],
        ),
        pluginRefs: present.flatMap(({ selection }) =>
          selection.kind === 'plugin'
            ? [
                {
                  marketplaceId: selection.marketplaceId,
                  pluginName: selection.pluginName,
                },
              ]
            : [],
        ),
      },
    };
  };

  /**
   * Rule R: a finished Add's answer for a replay of its key by the same
   * account for the same share, or null when there is no such receipt. Not
   * an access grant: only a copy the scan lists is returned.
   */
  const replayed = async (
    requestKey: string,
    accountDigest: string,
    source: SharedBotSource,
  ): Promise<BotShareImportResponse | null> => {
    let receipt: ImportReceipt | null;
    try {
      receipt = await dependencies.pendingImports.receipt(requestKey);
    } catch {
      // Unread, it could be a finished Add's: a new create could duplicate it.
      return refusal('failed', ADD_FAILED_MESSAGE);
    }
    if (
      receipt === null ||
      receipt.accountDigest !== accountDigest ||
      receipt.shareKey !== pendingImportKey(source)
    )
      return null;
    const copies = await existingCopies(source);
    if (copies.active.includes(receipt.botId))
      return {
        status: 'imported',
        outcome: 'existing',
        botId: receipt.botId,
        source,
        finishedEarlierAdd: false,
        routinesCreated: 0,
        pluginOutcomes: [],
      };
    if (copies.archived.includes(receipt.botId))
      return refusal('archived_copy', ARCHIVED_COPY_MESSAGE);
    // The Bot it made is gone: nothing is made again for this key.
    return refusal('failed', ADD_FAILED_MESSAGE);
  };

  return {
    asReader,
    record,
    startImport,
    createCopy,
    checkCopy,
    installReviewed,
    replayed,
  };
}
