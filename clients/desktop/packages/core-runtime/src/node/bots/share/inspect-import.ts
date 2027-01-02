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

export interface SharedBotPluginsOnComputer {
  readonly missingRefs: readonly string[];
  readonly uninstallableRefs: readonly string[];
  readonly present: ReadonlyArray<{
    readonly key: string;
    readonly selection: SharedBotPluginSelection;
  }>;
}

export interface FetchedSharedBot {
  readonly source: SharedBotSource;
  readonly document: unknown;
  readonly contentHash: string;
  readonly authorUsername: string | null;
  readonly reader: string | null;
}

export interface PendingImport {
  readonly importKey: string;
  readonly attempt: number;
  readonly contentHash: string;
  readonly accountDigest: string;
  readonly botId: BotId | null;
  readonly provenanceChecked: boolean;
  readonly instructionsBaseline: string | null;
  readonly instructionsSaved: boolean;
}

export interface ImportReceipt {
  readonly botId: BotId;
  readonly accountDigest: string;
  readonly shareKey: string;
}

export interface PendingImportStore {
  get: (shareKey: string) => Promise<PendingImport | null>;
  put: (shareKey: string, pending: PendingImport) => Promise<void>;
  remove: (shareKey: string) => Promise<void>;
  receipt: (requestKey: string) => Promise<ImportReceipt | null>;
  finish: (
    shareKey: string,
    requestKey: string,
    receipt: ImportReceipt,
  ) => Promise<void>;
}

export interface SharedBotInspectDependencies {
  isEnabled: () => boolean;
  refreshEnabled?: () => Promise<boolean>;
  currentAccount: () => Promise<string | null>;
  pendingImports: Pick<PendingImportStore, 'get'>;
  botResumable: (botId: BotId) => Promise<boolean>;
  fetch: (source: SharedBotSource) => Promise<FetchedSharedBot>;
  checkInstallable: (raw: unknown) => Promise<SharedBotValidationResult>;
  listInstalledFrom: () => Promise<
    ReadonlyArray<{
      readonly botId: BotId;
      readonly source: SharedBotSource;
      readonly archived: boolean;
    }>
  >;
  resolvePlugins: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<SharedBotPluginsOnComputer | null>;
}

export type SharedBotFetchFailureStatus = (
  error: unknown,
) => number | 'missing_credential' | null;

export type SharedBotRefusal = Extract<
  BotShareImportResponse,
  { status: 'refused' }
>;

export interface LoadedSharedBot {
  readonly source: SharedBotSource;
  readonly document: SharedBotDocument;
  readonly contentHash: string;
  readonly authorUsername: string | null;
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

export class SharedBotCopiesUnreadableError extends Error {}
export class SharedBotLabsOffError extends Error {}

export function sharedBotCloudId(source: SharedBotSource): string {
  return source.kind === 'public' ? source.externalId : source.sharedBotId;
}

export function pendingImportKey(source: SharedBotSource): string {
  return `bot:${sharedBotCloudId(source)}`;
}

export interface SharedBotInspector {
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

  const load = async (
    source: SharedBotSource,
  ): Promise<LoadedSharedBot | SharedBotRefusal> => {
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

  const labsOn = (): void => {
    if (!dependencies.isEnabled()) throw new SharedBotLabsOffError();
  };

  const refreshLabs = async (): Promise<void> => {
    if (dependencies.refreshEnabled) await dependencies.refreshEnabled();
    labsOn();
  };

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
    labsOn();
    return exists;
  };

  const readPlugins = (
    refs: readonly ShareablePluginRef[],
  ): Promise<SharedBotPluginsOnComputer | null> =>
    dependencies.resolvePlugins(refs).catch(() => null);

  const inspectionOf = async (
    loaded: LoadedSharedBot,
    signedInOnly: boolean,
  ): Promise<BotShareImportInspection | SharedBotRefusal> => {
    const botsEnabled = dependencies.isEnabled();
    const copies = botsEnabled
      ? await existingCopies(loaded.source)
      : { active: [], archived: [] };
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
      signedIn: current !== null,
    };
  };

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

export type SharedBotCopyCreateFailureReason =
  | 'name_conflict'
  | 'invalid_input'
  | 'unknown_project'
  | 'experiment_off'
  | 'storage_failed'
  | 'offline';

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

export interface SharedBotCopyStepsDependencies {
  withAccountFence: <T>(operation: () => Promise<T>) => Promise<T>;
  pendingImports: PendingImportStore;
  createBot: (
    request: SharedBotCopyCreateRequest,
  ) => Promise<SharedBotCopyCreateResponse>;
  recordSharedRefs: (refs: readonly ShareablePluginRef[]) => Promise<void>;
  installPlugins: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<readonly SharedBotPluginOutcome[]>;
  selectedPluginRefs: (
    selected: ReadonlyArray<{
      readonly ref: ShareablePluginRef;
      readonly selection: SharedBotPluginSelection;
    }>,
  ) => ShareablePluginRef[];
}

type Refusal = SharedBotRefusal;
type BotCreateFailure = Extract<SharedBotCopyCreateResponse, { ok: false }>;

interface Receipting {
  readonly requestKey: string;
  readonly accountDigest: string;
}

export interface SharedBotImportCopy {
  readonly pending: PendingImport;
  readonly botId: BotId;
  readonly name: string;
}
type Copy = SharedBotImportCopy;

interface FinishedCopy {
  readonly finishedBotId: BotId;
  readonly archived: boolean;
}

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

function newImportKey(requestKey: string): string {
  return `${requestKey}-${randomUUID().replace(/-/g, '')}`;
}

export function sharedBotCopyName(name: string, attempt: number): string {
  if (attempt === 1) return name;
  const suffix = ` (${attempt})`;
  return `${name.slice(0, BOT_NAME_MAX_LENGTH - suffix.length).trimEnd()}${suffix}`;
}
const copyName = sharedBotCopyName;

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
          idempotencyKey: `${start.importKey}-${attempt}`,
          name: copyName(document.name, attempt),
          description: document.description,
          glyph: document.glyph,
          pins: [],
        }),
      );
      if (create.refused !== null) {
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

  const replayed = async (
    requestKey: string,
    accountDigest: string,
    source: SharedBotSource,
  ): Promise<BotShareImportResponse | null> => {
    let receipt: ImportReceipt | null;
    try {
      receipt = await dependencies.pendingImports.receipt(requestKey);
    } catch {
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

const OPEN_GONE_MESSAGE = 'That copy of this Bot is gone. Review it again.';

class RoutineFencedError extends Error {
  constructor(readonly refusal: Refusal) {
    super('The account changed before a routine was added.');
  }
}

export interface SharedBotImportDependencies<
  ModelFields extends object = object,
>
  extends
    SharedBotInspectDependencies,
    Omit<SharedBotCopyStepsDependencies, 'pendingImports'>,
    SharedRoutineRequestPorts<ModelFields> {
  pendingImports: PendingImportStore;
  fetchFailureStatus: SharedBotFetchFailureStatus;
  readInstructions: (botId: BotId) => Promise<BotInstructionsRead>;
  saveInstructions: (
    botId: BotId,
    request: BotInstructionsSaveInput,
  ) => Promise<unknown>;
  flushInstructions: (botId: BotId) => Promise<unknown>;
  updateSettings: (botId: BotId, patch: BotSettingsPatch) => Promise<unknown>;
  createRoutine: (
    request: SharedRoutineAsWrittenRequest<ModelFields>,
    key: SharedBotRoutineKey,
  ) => Promise<SharedBotRoutineCreate>;
  workflowRoutines: Pick<
    SharedBotWorkflowRoutineDependencies,
    'hasRoutine' | 'readPipeline' | 'savePipeline' | 'claimPipeline'
  >;
  passesGate: SharedBotWorkflowRoutineDependencies['passesGate'];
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

export function createSharedBotImporter<ModelFields extends object>(
  dependencies: SharedBotImportDependencies<ModelFields>,
): SharedBotImporter {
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
  const {
    asReader,
    record,
    startImport,
    createCopy,
    checkCopy,
    installReviewed,
    replayed,
  } = createSharedBotCopySteps(dependencies, inspector);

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

  const addRoutines = async (
    copy: Copy,
    writer: LoadedSharedBot,
    request: BotShareImportRequest,
  ): Promise<Refusal | { readonly routinesCreated: number }> => {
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
      return UNFINISHED;
    }
    try {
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
    await refreshLabs();
    const account = await dependencies.currentAccount();
    if (account === null)
      return refusal('login_required', LOGIN_REQUIRED_MESSAGE);
    if (
      request.reviewerDigest !== undefined &&
      request.reviewerDigest !== sha256(account)
    )
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
    const loaded = await load(request.source);
    if ('status' in loaded) return loaded;
    await refreshLabs();
    if (loaded.account !== null && loaded.account !== account)
      return refusal('account_changed', ACCOUNT_CHANGED_MESSAGE);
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
    const { source, document } = loaded;
    const shareKey = pendingImportKey(source);
    const writer: LoadedSharedBot = { ...loaded, account };
    const copies = await existingCopies(source);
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
        return imported('existing', copies.active[0]);
      if (!request.addAnotherCopy && copies.archived[0] !== undefined)
        return refusal('archived_copy', ARCHIVED_COPY_MESSAGE);
    }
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
    const made =
      started.pending.botId === null
        ? await createCopy(shareKey, started.pending, started.resumed, writer)
        : {
            pending: started.pending,
            botId: started.pending.botId,
            name: copyName(document.name, started.pending.attempt),
          };
    if ('status' in made) return made;
    if ('ok' in made) {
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
    const copy = made.pending.provenanceChecked
      ? made
      : await checkCopy(shareKey, made, writer, {
          requestKey: request.idempotencyKey,
          accountDigest: sha256(account),
        });
    if ('status' in copy) return copy;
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
