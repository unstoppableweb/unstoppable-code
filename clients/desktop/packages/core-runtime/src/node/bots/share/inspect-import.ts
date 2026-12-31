/**
 * Adding a shared Bot (CAN-9527). The review half (fetch, install gate,
 * account check and this computer's copies) writes nothing. The Add's
 * copy-creation, replay and plugin steps (`createSharedBotCopySteps`) write
 * only through the dependencies they are given. The Add itself
 * (`createSharedBotImporter`, CAN-9910 BS-6b) runs on both; the rules named
 * here are described there, and Rules T and W at the steps that cite them.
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
import type {
  BotInstructionsRead,
  BotInstructionsSaveInput,
  BotSettingsPatch,
} from '../bot-home';
import {
  installSharedBotRoutines,
  installSharedBotWorkflowRoutine,
  provenance,
  SharedBotRoutinesUnfinishedError,
  type SharedBotRoutineCreate,
  type SharedBotRoutineKey,
  type SharedBotWorkflowRoutineDependencies,
  type SharedRoutineAsWrittenRequest,
  type SharedRoutineRequestPorts,
} from './routine-install';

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
   * Optional async Labs mirror refresh (used in `core-daemon`, CAN-9910) so
   * queue waits, cloud fetches, and fenced mutations re-check the live mirror
   * instead of relying on a value cached at handler entry.
   */
  refreshEnabled?: () => Promise<boolean>;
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
  "Bots aren't available.",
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
  refreshLabs: () => Promise<void>;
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

  /** Refreshes the daemon's Labs mirror (when supplied) before checking `labsOn`. */
  const refreshLabs = async (): Promise<void> => {
    if (dependencies.refreshEnabled) await dependencies.refreshEnabled();
    labsOn();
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
    refreshLabs,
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
    | 'existingCopies'
    | 'resumable'
    | 'readPlugins'
    | 'accountRefusal'
    | 'refreshLabs'
  >,
): SharedBotCopySteps {
  const {
    existingCopies,
    resumable,
    readPlugins,
    accountRefusal,
    refreshLabs,
  } = inspector;
  const { selectedPluginRefs } = dependencies;

  /**
   * Rule I + Rule L at the write: refreshes the Labs gate and checks the
   * account inside the account fence before writing, so no write lands after
   * Bots is turned off or the account the Add is bound to changed. When
   * refused, nothing ran.
   */
  const asReader = <T>(
    loaded: Pick<LoadedSharedBot, 'account'>,
    write: () => Promise<T>,
  ): Promise<
    | { readonly refused: Refusal }
    | { readonly refused: null; readonly value: T }
  > =>
    dependencies.withAccountFence(async () => {
      try {
        await refreshLabs();
      } catch (error) {
        if (error instanceof SharedBotLabsOffError) {
          return { refused: EXPERIMENT_OFF };
        }
        throw error;
      }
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
    // CAN-9968 + Rule I/L: record shared refs only while Bots is still on and
    // under the reviewed account's fence; without the record nothing later
    // could tell where a plugin came from, so nothing is installed or selected.
    const record = async (
      named: readonly ShareablePluginRef[],
    ): Promise<Refusal | boolean> => {
      try {
        const done = await asReader(writer, async () => {
          try {
            await dependencies.recordSharedRefs(named);
            return true;
          } catch {
            return false;
          }
        });
        return done.refused ?? done.value;
      } catch {
        return false;
      }
    };
    const initialRecorded = await record(refs);
    if (typeof initialRecorded !== 'boolean') return initialRecorded;
    if (!initialRecorded)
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
        await refreshLabs();
        const refused = await accountRefusal(writer);
        if (refused !== null) return refused;
        outcomes = await dependencies
          .installPlugins(toInstall)
          .catch(() =>
            toInstall.map((ref) =>
              failedOutcome(getShareablePluginRefKey(ref)),
            ),
          );
        await refreshLabs();
        const postInstallRefused = await accountRefusal(writer);
        if (postInstallRefused !== null) return postInstallRefused;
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
    if (renamed.length > 0) {
      const renamedRecorded = await record(renamed);
      if (typeof renamedRecorded !== 'boolean') return renamedRecorded;
      if (!renamedRecorded) present = [];
    }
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

/** CAN-10048: the copy "Open it" named is no longer one you have. */
const OPEN_GONE_MESSAGE = 'That copy of this Bot is gone. Review it again.';

/** CAN-9833: a routine create the account fence refused; nothing was written. */
class RoutineFencedError extends Error {
  constructor(readonly refusal: Refusal) {
    super('The account changed before a routine was added.');
  }
}

/**
 * What the Add writes through (CAN-9910 BS-6b). Main's fetch-error
 * classifier, plugin-name match, create check, model-field split and
 * workflow gate are ports with no default: the caller passes each.
 */
export interface SharedBotImportDependencies<
  ModelFields extends object = object,
>
  extends
    SharedBotInspectDependencies,
    Omit<SharedBotCopyStepsDependencies, 'pendingImports'>,
    SharedRoutineRequestPorts<ModelFields> {
  /** Imports that started a create and have not finished, by share. */
  pendingImports: PendingImportStore;
  /** What a rejected `fetch` was; see `SharedBotFetchFailureStatus`. */
  fetchFailureStatus: SharedBotFetchFailureStatus;
  readInstructions: (botId: BotId) => Promise<BotInstructionsRead>;
  saveInstructions: (
    botId: BotId,
    request: BotInstructionsSaveInput,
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
  createRoutine: (
    request: SharedRoutineAsWrittenRequest<ModelFields>,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  /**
   * CAN-9550 slice 3: the stores a workflow routine is written to; routine
   * creates go through `createRoutine`.
   */
  workflowRoutines: Pick<
    SharedBotWorkflowRoutineDependencies,
    'hasRoutine' | 'readPipeline' | 'savePipeline' | 'claimPipeline'
  >;
  /** I2: the one gate a workflow routine passes before any write. */
  passesGate: SharedBotWorkflowRoutineDependencies['passesGate'];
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

export interface SharedBotImporter {
  inspect: (source: SharedBotSource) => Promise<BotShareInspectImportResponse>;
  importBot: (
    request: BotShareImportRequest,
  ) => Promise<BotShareImportResponse>;
}

/**
 * Add a shared Bot (CAN-9527): read a share for the install modal, then add
 * the person's own copy of exactly the version the modal showed. CAN-9910
 * BS-6b moved this from Electron main's `import-shared-bot.ts`, which binds
 * its ports.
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
 *   (`installSharedBotWorkflowRoutine`), every write fenced as the reader.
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
export function createSharedBotImporter<ModelFields extends object>(
  dependencies: SharedBotImportDependencies<ModelFields>,
): SharedBotImporter {
  // Rule K: one import at a time, whichever id each Add came from, so two
  // ids of one share never race to two Bots.
  let imports: Promise<unknown> = Promise.resolve();

  const inspector = createSharedBotInspector(
    dependencies,
    dependencies.fetchFailureStatus,
  );
  const {
    load,
    inspect,
    inspectionOf,
    existingCopies,
    readPlugins,
    refreshLabs,
  } = inspector;
  // CAN-9910 BS-6a: the copy, replay and plugin steps above. Main's
  // plugin-name match (`selectedPluginRefs`) comes with the dependencies.
  const {
    asReader,
    record,
    startImport,
    createCopy,
    checkCopy,
    installReviewed,
    replayed,
  } = createSharedBotCopySteps(dependencies, inspector);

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
                validateCreateRequest: dependencies.validateCreateRequest,
                passesGate: dependencies.passesGate,
              },
            ),
          validateCreateRequest: dependencies.validateCreateRequest,
          localPromptModelFields: dependencies.localPromptModelFields,
        },
        // CAN-9819: the consent is checked against the hash the Add computed
        // over the document written here, not the renderer's alone.
        { contentHash: writer.contentHash, routines: request.routinesConsent },
      );
      return { routinesCreated };
    } catch (error) {
      if (error instanceof RoutineFencedError) return error.refusal;
      return error instanceof SharedBotRoutinesUnfinishedError && error.labsOff
        ? refusal('experiment_off', "Bots aren't available.")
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
            dependencies,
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
      // Rule R: the receipt replaces the pending import in one write. The
      // provenance write above is the Add's last account-fenced write (Rule I);
      // an account switch after that finishes the receipt cleanly while
      // `reportInstalled` suppresses any beacon under the new account.
      await dependencies.pendingImports.finish(
        shareKey,
        request.idempotencyKey,
        {
          botId: copy.botId,
          accountDigest: sha256(account),
          shareKey,
        },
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
    await refreshLabs();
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
    await refreshLabs();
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
          if (error instanceof SharedBotCopiesUnreadableError)
            return COPIES_UNREADABLE;
          if (error instanceof SharedBotLabsOffError) return EXPERIMENT_OFF;
          throw error;
        });
      const next = imports.then(run, run);
      imports = next.catch(() => undefined);
      return next;
    },
  };
}
