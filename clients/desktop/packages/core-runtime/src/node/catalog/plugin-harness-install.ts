import {
  ITEM_HARNESS_INSTALL_REASON_MAX_LENGTH,
  ITEM_HARNESS_INSTALLS_VERSION,
  ITEM_HARNESS_LABELS,
  ITEM_INSTALL_HARNESSES,
  harnessInstallItemKey,
  isItemInstallHarness,
  itemHarnessInstallPlan,
  parseItemHarnessInstalls,
  type HarnessCompatibility,
  type HarnessCompatibilityHarness,
  type HarnessInstallItemRef,
  type InstallItemForHarnessesRequest,
  type ItemHarnessCompanion,
  type ItemHarnessInstallState,
  type ItemHarnessInstalls,
  type MarketplaceInfo,
  type PluginStandInCandidate,
  type RetryItemHarnessInstallRequest,
} from '@canopy/protocol/plugins';
import {
  createHarnessInstallRecordReader,
  createHarnessInstallRecordStore,
  type HarnessInstallRecordReader,
  type HarnessInstallRecordStore,
  type HarnessInstallStoreDisk,
} from './harness-install-record-store';

// ---------------------------------------------------------------------------
// One Add for every harness, for plugins and skills (CAN-6816), portable since
// CAN-9911: the core daemon checks each harness and is the one writer of
// `plugin-harness-installs.json`. Electron main only reads the file (rows it
// serves, the Claude session resolver) and sends every change as a
// `core.catalog.plugin.*` instruction.
//
// Canopy keeps the install it always made: the plugin's Claude and Codex
// installs, or the skill's folder. Every harness session loads plugins and
// skills from that install when it starts, through its own adapter: Claude
// Code takes the plugin folder (and, for a Codex-only plugin one Add
// installed for it, the plugin's skills), Codex takes its native facet or
// the projection of the Claude one, and Cursor, Copilot and OpenCode project
// the facet a Cursor session reads. Canopy writes no harness config file.
//
// Installing for a harness checks the install that harness's session would
// read, exactly as the session reads it, and records whether it loads
// anything and what it leaves out. The record lives in its own file: the
// plugin cache, its ids and its provider installs are never rewritten, and
// older app versions keep using the install as before.
// ---------------------------------------------------------------------------

/** Every harness a record can hold, in record order. */
const PLUGIN_HARNESSES = ITEM_INSTALL_HARNESSES;

/** An installed plugin, as each harness's session finds it on disk. */
export interface StagedPlugin {
  readonly kind: 'plugin';
  /** The Claude facet's installed folder, or `null`. */
  readonly claudePath: string | null;
  /** The native Codex facet's installed folder, or `null`. */
  readonly codexPath: string | null;
  /** Confined, readable members for converted sessions, counted once per facet. */
  readonly memberCounts: Readonly<Record<'claude' | 'codex', number>>;
  /** The user turned the Claude plugin's Codex compatibility off. */
  readonly codexCompatDisabled: boolean;
  /** The facet a Cursor-family session reads, as the session picks it. */
  readonly cursorProvider: 'claude' | 'codex';
  /** OpenCode runs a Claude plugin's command hooks. */
  readonly opencodeCommandHooks: number;
  readonly compatibility: HarnessCompatibility | undefined;
  /**
   * The hosts of the http MCP servers each installed facet bundles, read
   * from the installed copy (CAN-6818), so a harness that already loads the
   * publisher's server is said to.
   */
  readonly mcpHosts?: Readonly<Record<'claude' | 'codex', readonly string[]>>;
}

/** An installed skill, as each harness's session finds it on disk. */
export interface StagedSkill {
  readonly kind: 'skill';
  /** The skill folder holding `SKILL.md`, or `null`. */
  readonly dir: string | null;
  /** The canonical folder a Cursor-family session copies, or `null`. */
  readonly cursorDir: string | null;
}

export type StagedItem = StagedPlugin | StagedSkill;

/**
 * Checks one harness against the install its session reads. Returns whether
 * the publisher's own version or a converted one loads; throws why nothing
 * loads.
 */
export type ItemHarnessStager = (
  item: StagedItem,
) => 'native' | 'converted' | Promise<'native' | 'converted'>;

/**
 * Why a harness's session loads nothing from an item, in the stagers' own
 * words. Only these reasons are saved; any other failure is saved as a
 * generic one, so a file system error never puts a local path in a record.
 */
export class ItemHarnessStageRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ItemHarnessStageRefusal';
  }
}

function refused(
  harness: HarnessCompatibilityHarness,
  reason: string,
): ItemHarnessStageRefusal {
  return new ItemHarnessStageRefusal(
    reason || `${ITEM_HARNESS_LABELS[harness]} can't load this.`,
  );
}

const MISSING_FILES = "This plugin's installed files are missing.";

/* Claude converts only Codex skills and MCP servers. The Cursor family
 * also loads commands when projecting a Claude facet. */
export function createItemHarnessStagers(): Record<
  HarnessCompatibilityHarness,
  ItemHarnessStager
> {
  const skill = (
    harness: HarnessCompatibilityHarness,
    item: StagedSkill,
  ): 'native' => {
    const dir =
      harness === 'cursor' || harness === 'copilot' || harness === 'opencode'
        ? item.cursorDir
        : item.dir;
    if (dir === null)
      throw refused(
        harness,
        item.dir === null
          ? "This skill's installed files are missing."
          : `${ITEM_HARNESS_LABELS[harness]} only loads skills inside the skills folder.`,
      );
    return 'native';
  };
  const cursorFamily =
    (harness: 'cursor' | 'copilot' | 'opencode'): ItemHarnessStager =>
    (item) => {
      if (item.kind === 'skill') return skill(harness, item);
      const folder =
        item.cursorProvider === 'claude' ? item.claudePath : item.codexPath;
      if (folder === null) throw refused(harness, MISSING_FILES);
      const loaded =
        item.memberCounts[item.cursorProvider] +
        (harness === 'opencode' ? item.opencodeCommandHooks : 0);
      if (loaded === 0)
        throw refused(
          harness,
          `Nothing in it runs in ${ITEM_HARNESS_LABELS[harness]}.`,
        );
      // The session projects the Claude or Codex facet; it never loads a
      // publisher's Cursor or Copilot manifest, so this is always converted.
      return 'converted';
    };
  return {
    claude: (item) => {
      if (item.kind === 'skill') return skill('claude', item);
      if (item.claudePath !== null) return 'native';
      if (item.codexPath === null) throw refused('claude', MISSING_FILES);
      if (item.memberCounts.codex === 0)
        throw refused('claude', 'Nothing in it runs in Claude Code.');
      return 'converted';
    },
    codex: (item) => {
      if (item.kind === 'skill') return skill('codex', item);
      if (item.codexPath !== null) return 'native';
      if (item.claudePath === null) throw refused('codex', MISSING_FILES);
      if (item.codexCompatDisabled)
        throw refused(
          'codex',
          "Codex compatibility is off for this plugin. Turn it on in the plugin's details.",
        );
      return 'converted';
    },
    cursor: cursorFamily('cursor'),
    copilot: cursorFamily('copilot'),
    opencode: cursorFamily('opencode'),
  };
}

const CURSOR_FAMILY: readonly HarnessCompatibilityHarness[] = [
  'cursor',
  'copilot',
  'opencode',
];

// ---------------------------------------------------------------------------
// Record store: `plugin-harness-installs.json`.
// ---------------------------------------------------------------------------

/** The record file's name under the data root. */
export const PLUGIN_HARNESS_INSTALLS_FILE = 'plugin-harness-installs.json';

/** A newer app wrote the record file; this one only reads around it. */
export class ItemHarnessInstallsNewerError extends Error {
  constructor() {
    super('A newer version of the app saved these install records.');
    this.name = 'ItemHarnessInstallsNewerError';
  }
}

export type ItemHarnessInstallStore =
  HarnessInstallRecordStore<ItemHarnessInstalls>;
export type ItemHarnessInstallReader =
  HarnessInstallRecordReader<ItemHarnessInstalls>;

/** The core daemon's writer over the record file (CAN-9911). */
export function createItemHarnessInstallStore(
  filePath: () => string,
  disk: HarnessInstallStoreDisk,
): ItemHarnessInstallStore {
  return createHarnessInstallRecordStore({
    path: filePath,
    collection: 'items',
    parse: parseItemHarnessInstalls,
    newerError: () => new ItemHarnessInstallsNewerError(),
    disk,
  });
}

/** A reader of the record file, for a process that never writes it. */
export function createItemHarnessInstallReader(
  filePath: () => string,
): ItemHarnessInstallReader {
  return createHarnessInstallRecordReader({
    path: filePath,
    collection: 'items',
    parse: parseItemHarnessInstalls,
  });
}

// ---------------------------------------------------------------------------
// Generations: work that started before an uninstall never writes after it.
// ---------------------------------------------------------------------------

/** Uninstalls this writer has seen, per record key, and when the last was. */
export interface ItemHarnessGenerations {
  uninstall(key: string): number;
  /** When this writer last saw the item uninstalled, as an ISO timestamp. */
  lastUninstalledAt(key: string): string | undefined;
  noteUninstalled(key: string): void;
}

export function createItemHarnessGenerations(
  now: () => string = () => new Date().toISOString(),
): ItemHarnessGenerations {
  const uninstalls = new Map<string, { count: number; at: string }>();
  return {
    uninstall: (key) => uninstalls.get(key)?.count ?? 0,
    lastUninstalledAt: (key) => uninstalls.get(key)?.at,
    noteUninstalled: (key) => {
      uninstalls.set(key, {
        count: (uninstalls.get(key)?.count ?? 0) + 1,
        at: now(),
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Install, retry, resync, serve.
// ---------------------------------------------------------------------------

export interface ItemHarnessInstallDeps {
  readonly store: ItemHarnessInstallStore;
  readonly generations: ItemHarnessGenerations;
  readonly loadItem: (
    item: HarnessInstallItemRef,
  ) => Promise<StagedItem | undefined>;
  readonly stagers: Record<HarnessCompatibilityHarness, ItemHarnessStager>;
  readonly now: () => string;
  /**
   * The version and digest of the copy a harness's session reads (CAN-6817),
   * kept with its installed state so a later change outside the app shows.
   * `undefined` when the copy cannot be read; nothing is flagged then.
   */
  readonly describeCopy?: (
    copy: HarnessCopy,
  ) => Promise<HarnessCopyFacts | undefined>;
  /** The publisher's MCP server for a ChatGPT app (CAN-6818). */
  readonly standIns?: ItemStandInHooks;
}

/**
 * The harnesses a verified native copy serves for an item instead of the
 * item itself (`companionServedHarnesses`, CAN-9832 fix 2). They are recorded
 * `skipped` and never staged, so the plugin is not converted for a harness
 * its Add hands to the copy. Electron main reads the rule; empty for a skill.
 */
export type CompanionServed = ReadonlySet<HarnessCompatibilityHarness>;

/**
 * Where one Add and Try again hand a plugin to its ChatGPT app's stand-in
 * (CAN-6818, `./plugin-stand-in-links.ts`). Neither throws: the plugin's own
 * record is already written, and a stand-in that fails shows on the row.
 */
export interface ItemStandInHooks {
  /**
   * Taken before an install or Try again's first step and handed back to
   * the calls below, so an uninstall at any point after it cancels the
   * stand-in work.
   */
  readonly begin: (key: string) => number;
  /**
   * After a plugin's record is written. `candidate` is the one the request
   * carried; without one, the plugin's earlier stand-in is used.
   */
  readonly afterInstall: (
    key: string,
    record: ItemHarnessInstalls,
    staged: StagedPlugin,
    candidate: PluginStandInCandidate | undefined,
    token: number,
  ) => Promise<void>;
  /** After an item is uninstalled: its link goes too. */
  readonly forget: (key: string) => Promise<boolean>;
}

/** The folder one harness's session reads an item from (CAN-6817). */
export interface HarnessCopy {
  readonly folder: string;
  /** The facet a plugin folder is read as; `skill` for a skill folder. */
  readonly provider: 'claude' | 'codex' | 'skill';
}

/** What {@link ItemHarnessInstallDeps.describeCopy} reads from a copy. */
export interface HarnessCopyFacts {
  readonly version?: string;
  readonly fingerprint: string;
}

/**
 * The copy one harness's session reads, as the stagers pick it: a skill's
 * folder (the canonical one for the Cursor family), a plugin's native facet
 * first, otherwise the facet it converts, and for the Cursor family the facet
 * its session projects. `null` when that copy is not on disk.
 */
export function harnessCopy(
  item: StagedItem,
  harness: HarnessCompatibilityHarness,
  /**
   * The copy a recorded state read: Claude Code and Codex read their own
   * facet when `native` and the other one when `converted`, with no
   * fallback, so a removed copy reads as removed.
   */
  via?: 'native' | 'converted',
): HarnessCopy | null {
  const cursorFamily = CURSOR_FAMILY.includes(harness);
  if (item.kind === 'skill') {
    const folder = cursorFamily ? item.cursorDir : item.dir;
    return folder === null ? null : { folder, provider: 'skill' };
  }
  const facet = (provider: 'claude' | 'codex'): HarnessCopy | null => {
    const folder = provider === 'claude' ? item.claudePath : item.codexPath;
    return folder === null ? null : { folder, provider };
  };
  if (cursorFamily) return facet(item.cursorProvider);
  const own = harness === 'claude' ? 'claude' : 'codex';
  const other = own === 'claude' ? 'codex' : 'claude';
  if (via === 'native') return facet(own);
  if (via === 'converted') return facet(other);
  return facet(own) ?? facet(other);
}

/** A refusal the writer states to the caller as it is (no internal detail). */
export class ItemHarnessInstallRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ItemHarnessInstallRefusal';
  }
}

function failureReason(cause: unknown): string {
  const message =
    cause instanceof ItemHarnessStageRefusal ? cause.message.trim() : '';
  return (message || 'This harness did not accept it.').slice(
    0,
    ITEM_HARNESS_INSTALL_REASON_MAX_LENGTH,
  );
}

function compatibilityOf(item: StagedItem): HarnessCompatibility | undefined {
  return item.kind === 'plugin' ? item.compatibility : undefined;
}

/** Why a harness a native copy serves is not staged (`companionServed`). */
function servedByCompanion(
  harness: HarnessCompatibilityHarness,
  now: string,
): ItemHarnessInstallState {
  return {
    status: 'skipped',
    reason: `${ITEM_HARNESS_LABELS[harness]} uses its own official version of this plugin.`,
    updatedAt: now,
  };
}

const NO_HARNESSES: CompanionServed = new Set();

/** A plugin's served harnesses; nothing for a skill. */
function servedFor(
  item: HarnessInstallItemRef,
  served: CompanionServed | undefined,
): CompanionServed {
  return item.kind === 'plugin' && served !== undefined ? served : NO_HARNESSES;
}

async function stage(
  deps: ItemHarnessInstallDeps,
  harness: HarnessCompatibilityHarness,
  item: StagedItem,
  /** Harnesses a native copy serves instead (`companionServed`). */
  served: CompanionServed,
): Promise<ItemHarnessInstallState> {
  // The one place the rule holds: a harness a copy serves is never converted.
  if (served.has(harness)) return servedByCompanion(harness, deps.now());
  const plan = itemHarnessInstallPlan(compatibilityOf(item), harness);
  if (plan?.action === 'skip')
    return { status: 'skipped', reason: plan.reason, updatedAt: deps.now() };
  try {
    const via = await deps.stagers[harness](item);
    const leftOut = plan?.leftOut ?? [];
    const copy = harnessCopy(item, harness, via);
    const facts = copy === null ? undefined : await deps.describeCopy?.(copy);
    return {
      status: 'installed',
      // The stager knows which install the session reads.
      via,
      ...(leftOut.length > 0 ? { leftOut } : {}),
      ...(facts?.version !== undefined ? { version: facts.version } : {}),
      ...(facts !== undefined ? { fingerprint: facts.fingerprint } : {}),
      updatedAt: deps.now(),
    };
  } catch (cause) {
    return {
      status: 'failed',
      reason: failureReason(cause),
      updatedAt: deps.now(),
    };
  }
}

async function requireItem(
  deps: ItemHarnessInstallDeps,
  item: HarnessInstallItemRef,
): Promise<StagedItem> {
  const staged = await deps.loadItem(item);
  if (staged === undefined)
    throw new ItemHarnessInstallRefusal(
      item.kind === 'plugin'
        ? 'This plugin is not installed.'
        : 'This skill is not installed.',
    );
  return staged;
}

/**
 * Checks an installed plugin or skill against each set-up harness, one at a
 * time, then commits the record: installed (native or converted, with what
 * is left out), skipped with why when nothing useful loads, or failed with
 * why. No harness to record writes nothing. `request.harnesses` and
 * `request.pendingHarnesses` already hold what Electron main confirmed itself
 * (CAN-6815): the set-up checks probe harnesses only main reaches.
 */
export async function installItemForHarnesses(
  deps: ItemHarnessInstallDeps,
  request: InstallItemForHarnessesRequest,
  companionServed?: CompanionServed,
  /**
   * When the caller's Add began, before work of its own (main's set-up
   * checks): an uninstall this writer saw at or after it wins too. Never
   * later than now.
   */
  callerStartedAt?: string,
): Promise<ItemHarnessInstalls | null> {
  const key = harnessInstallItemKey(request.item);
  // Checked again when the record is written: an uninstall while the
  // harnesses are checked discards this Add rather than recreating it.
  const generation = deps.generations.uninstall(key);
  const standInToken = deps.standIns?.begin(key) ?? 0;
  const now0 = deps.now();
  const startedAt =
    callerStartedAt !== undefined &&
    Date.parse(callerStartedAt) < Date.parse(now0)
      ? callerStartedAt
      : now0;
  const uninstalledSince = (): boolean => {
    const at = deps.generations.lastUninstalledAt(key);
    return (
      deps.generations.uninstall(key) !== generation ||
      (at !== undefined && Date.parse(at) >= Date.parse(startedAt))
    );
  };
  const staged = await requireItem(deps, request.item);
  const setUp = new Set(request.harnesses.filter(isItemInstallHarness));
  // Catching up checks only harnesses the record has no state for: a
  // recorded one (for example a copy flagged as changed outside the app)
  // is neither checked again nor rewritten (CAN-6817).
  const recorded =
    request.mode === 'catch-up' ? (await deps.store.read())[key] : undefined;
  const absent = (harness: HarnessCompatibilityHarness): boolean =>
    recorded?.harnesses[harness] === undefined;
  const targets = PLUGIN_HARNESSES.filter(
    (harness) => setUp.has(harness) && absent(harness),
  );
  // A harness whose setup check never answered is recorded as failed, not
  // dropped, so its row offers Try again once it is ready. One that cannot
  // load the item is skipped either way.
  const pending = PLUGIN_HARNESSES.filter(
    (harness) =>
      !setUp.has(harness) &&
      absent(harness) &&
      (request.pendingHarnesses ?? []).includes(harness),
  );
  if (targets.length === 0 && pending.length === 0) return recorded ?? null;
  const harnesses: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessInstallState>
  > = {};
  const served = servedFor(request.item, companionServed);
  for (const harness of targets)
    harnesses[harness] = await stage(deps, harness, staged, served);
  for (const harness of pending) {
    const plan = itemHarnessInstallPlan(compatibilityOf(staged), harness);
    harnesses[harness] = served.has(harness)
      ? servedByCompanion(harness, deps.now())
      : plan?.action === 'skip'
        ? { status: 'skipped', reason: plan.reason, updatedAt: deps.now() }
        : {
            status: 'failed',
            reason: "Its setup check didn't finish in time.",
            updatedAt: deps.now(),
          };
  }
  const now = deps.now();
  // Merged into the latest record in one store step, so a concurrent Add or
  // Try again for the same item keeps its own harnesses.
  let uninstalled = false;
  const record = await deps.store.update(key, (existing) => {
    if (uninstalledSince()) {
      uninstalled = true;
      return existing;
    }
    // A new Add keeps only what changed after it started (a concurrent Add
    // or Try again); anything older, such as a record a failed uninstall
    // left behind, is replaced. Catching up a newly set-up harness only adds
    // harnesses the latest record has no state for: a recorded state, such
    // as one whose copy was removed outside the app, is never rewritten.
    const catchUp = request.mode === 'catch-up';
    const kept = catchUp ? existing : keepChangedSince(existing, startedAt);
    const added = catchUp
      ? onlyAbsent(harnesses, existing?.harnesses)
      : harnesses;
    return {
      version: ITEM_HARNESS_INSTALLS_VERSION,
      harnesses: { ...kept?.harnesses, ...added },
      // Companion copies stay linked until an Add links new ones, so an
      // uninstall still takes them along.
      ...(existing?.companions !== undefined
        ? { companions: existing.companions }
        : {}),
      createdAt: kept?.createdAt ?? now,
      updatedAt: now,
    };
  });
  if (uninstalled || record === undefined) return null;
  if (staged.kind === 'plugin')
    await deps.standIns?.afterInstall(
      key,
      record,
      staged,
      request.standIn,
      standInToken,
    );
  return record;
}

/** The states in `fresh` for harnesses `recorded` has no state for. */
function onlyAbsent<S>(
  fresh: Readonly<Partial<Record<HarnessCompatibilityHarness, S>>>,
  recorded:
    | Readonly<Partial<Record<HarnessCompatibilityHarness, unknown>>>
    | undefined,
): Partial<Record<HarnessCompatibilityHarness, S>> {
  const absent: Partial<Record<HarnessCompatibilityHarness, S>> = {};
  for (const harness of PLUGIN_HARNESSES) {
    const state = fresh[harness];
    if (state !== undefined && recorded?.[harness] === undefined)
      absent[harness] = state;
  }
  return absent;
}

/** A record's harness states written at or after `since`, or `undefined`. */
function keepChangedSince(
  record: ItemHarnessInstalls | undefined,
  since: string,
): ItemHarnessInstalls | undefined {
  if (record === undefined) return undefined;
  const harnesses: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessInstallState>
  > = {};
  for (const harness of PLUGIN_HARNESSES) {
    const state = record.harnesses[harness];
    if (state !== undefined && state.updatedAt >= since)
      harnesses[harness] = state;
  }
  return Object.keys(harnesses).length === 0
    ? undefined
    : { ...record, harnesses };
}

/** What a sync after an update did for one item (CAN-6817). */
export type ItemHarnessResyncOutcome =
  | { readonly kind: 'synced'; readonly record: ItemHarnessInstalls }
  /** No record: the item was never installed for every harness. */
  | { readonly kind: 'no-record' }
  /** The item is not on disk; its record is left as it is. */
  | { readonly kind: 'not-installed' }
  /** It was uninstalled while the harnesses were checked. */
  | { readonly kind: 'uninstalled' };

/**
 * After an item updates (CAN-6817): checks every harness its record lists
 * against the new version, the way one Add did, and records each result,
 * with the version and digest of the copy each one reads, so every harness
 * ends on the version now installed. Harnesses the record does not list are
 * left out; a harness changed by an Add or Try again while this ran keeps
 * that newer state. One record write at the end: quitting midway leaves the
 * old record, and the row then shows the change with Try again.
 */
export async function resyncItemHarnessInstalls(
  deps: ItemHarnessInstallDeps,
  item: HarnessInstallItemRef,
  companionServed?: CompanionServed,
): Promise<ItemHarnessResyncOutcome> {
  const key = harnessInstallItemKey(item);
  const generation = deps.generations.uninstall(key);
  const standInToken = deps.standIns?.begin(key) ?? 0;
  const startedAt = deps.now();
  const existing = (await deps.store.read())[key];
  if (existing === undefined) return { kind: 'no-record' };
  // Not on disk right now (mid-update, or removed): unknown, not uninstalled,
  // so the record stays as it is.
  const staged = await deps.loadItem(item);
  if (staged === undefined) return { kind: 'not-installed' };
  const fresh: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessInstallState>
  > = {};
  const served = servedFor(item, companionServed);
  for (const harness of PLUGIN_HARNESSES) {
    const state = existing.harnesses[harness];
    if (state === undefined) continue;
    // A recorded copy removed outside the app keeps its state, so the row
    // keeps offering its repair instead of the other copy taking its place.
    if (
      state.status === 'installed' &&
      harnessCopy(staged, harness, state.via) === null
    )
      continue;
    fresh[harness] = await stage(deps, harness, staged, served);
  }
  const now = deps.now();
  let gone = false;
  const record = await deps.store.update(key, (latest) => {
    if (
      latest === undefined ||
      deps.generations.uninstall(key) !== generation
    ) {
      gone = true;
      return latest;
    }
    const harnesses = { ...latest.harnesses };
    for (const harness of PLUGIN_HARNESSES) {
      const state = fresh[harness];
      const current = latest.harnesses[harness];
      if (state === undefined) continue;
      // Changed while this ran: the newer state wins.
      if (current !== undefined && current.updatedAt > startedAt) continue;
      harnesses[harness] = state;
    }
    return { ...latest, harnesses, updatedAt: now };
  });
  if (gone || record === undefined) return { kind: 'uninstalled' };
  // The new version may no longer bundle the publisher's server (or may
  // start to): each harness's stand-in route is worked out again from the
  // synced record, with the plugin's stored candidate (CAN-6818).
  if (staged.kind === 'plugin')
    await deps.standIns?.afterInstall(
      key,
      record,
      staged,
      undefined,
      standInToken,
    );
  return { kind: 'synced', record };
}

/** Why a harness's copy shows as changed outside the app. */
const OUTSIDE_CHANGE_REASONS: Record<'changed' | 'removed', string> = {
  changed: 'Its files changed outside the app.',
  removed: 'Its files were removed outside the app.',
};

/**
 * The record a row is served (CAN-6817): each installed harness whose copy
 * was removed, or whose digest no longer matches the one recorded, is served
 * as failed with `outsideChange`, so the row warns and its Try again
 * repairs it. Never saved. A state without a digest (an older app's) and a
 * copy that cannot be read are served as recorded: unknown is not changed.
 * `staged` `undefined` means the item could not be read; nothing is flagged.
 */
export async function servedItemHarnessInstalls(
  record: ItemHarnessInstalls,
  staged: StagedItem | undefined,
  describeCopy: (copy: HarnessCopy) => Promise<HarnessCopyFacts | undefined>,
): Promise<ItemHarnessInstalls> {
  if (staged === undefined) return record;
  let changed = false;
  const harnesses = { ...record.harnesses };
  for (const harness of PLUGIN_HARNESSES) {
    const state = record.harnesses[harness];
    if (state?.status !== 'installed' || state.fingerprint === undefined)
      continue;
    const copy = harnessCopy(staged, harness, state.via);
    let outsideChange: 'changed' | 'removed' | undefined;
    if (copy === null) outsideChange = 'removed';
    else {
      const facts = await describeCopy(copy);
      if (facts !== undefined && facts.fingerprint !== state.fingerprint)
        outsideChange = 'changed';
    }
    if (outsideChange === undefined) continue;
    changed = true;
    harnesses[harness] = {
      status: 'failed',
      reason: OUTSIDE_CHANGE_REASONS[outsideChange],
      outsideChange,
      updatedAt: state.updatedAt,
    };
  }
  return changed ? { ...record, harnesses } : record;
}

/**
 * Whether Try again must put the recorded copy back before it checks again
 * (CAN-6817): the copy the recorded state read (native or converted, no
 * fallback) is not on disk, or the item is not.
 */
export function retryNeedsRestore(
  record: ItemHarnessInstalls | undefined,
  harness: HarnessCompatibilityHarness,
  staged: StagedItem | undefined,
): boolean {
  const recorded = record?.harnesses[harness];
  if (recorded === undefined) return false;
  const via = recorded.status === 'installed' ? recorded.via : undefined;
  return staged === undefined || harnessCopy(staged, harness, via) === null;
}

/**
 * Checks one harness of an earlier install again and records the result.
 * Putting back a copy removed outside the app (a fetch of the plugin's
 * source, which only the person at this desktop starts) is Electron main's,
 * before it sends Try again: this never fetches anything.
 */
export async function retryItemHarnessInstall(
  deps: ItemHarnessInstallDeps,
  request: RetryItemHarnessInstallRequest,
  companionServed?: CompanionServed,
  /** When the caller's Try again began, before its repair: a later uninstall wins. */
  callerStartedAt?: string,
): Promise<ItemHarnessInstalls> {
  if (!isItemInstallHarness(request.harness))
    throw new ItemHarnessInstallRefusal('Unknown harness.');
  const key = harnessInstallItemKey(request.item);
  const generation = deps.generations.uninstall(key);
  const uninstalledAt = deps.generations.lastUninstalledAt(key);
  if (
    callerStartedAt !== undefined &&
    uninstalledAt !== undefined &&
    Date.parse(uninstalledAt) >= Date.parse(callerStartedAt)
  )
    throw new ItemHarnessInstallRefusal(
      'This plugin or skill was uninstalled.',
    );
  const standInToken = deps.standIns?.begin(key) ?? 0;
  const existing = (await deps.store.read())[key];
  if (existing?.harnesses[request.harness] === undefined)
    throw new ItemHarnessInstallRefusal(
      `This was not installed for ${ITEM_HARNESS_LABELS[request.harness]}.`,
    );
  const recorded = existing.harnesses[request.harness];
  const recordedVia =
    recorded?.status === 'installed' ? recorded.via : undefined;
  const staged = await requireItem(deps, request.item);
  // Still missing: the recorded state stays as it is (the row keeps showing
  // the removed copy, and the next Try again restores the same copy) rather
  // than recording the other copy in its place, which would quietly trade
  // the publisher's own version for a converted one.
  if (
    recordedVia !== undefined &&
    harnessCopy(staged, request.harness, recordedVia) === null
  )
    throw new ItemHarnessInstallRefusal(
      'Its files are still missing. Remove it and add it again.',
    );
  const state = await stage(
    deps,
    request.harness,
    staged,
    servedFor(request.item, companionServed),
  );
  const now = deps.now();
  // Only the retried harness changes, merged into the latest record, so a
  // concurrent retry of another harness is never undone.
  let removed = false;
  const record = await deps.store.update(key, (latest) => {
    if (
      latest === undefined ||
      deps.generations.uninstall(key) !== generation
    ) {
      removed = true;
      return latest;
    }
    return {
      ...latest,
      harnesses: { ...latest.harnesses, [request.harness]: state },
      updatedAt: now,
    };
  });
  if (removed || record === undefined)
    throw new ItemHarnessInstallRefusal(
      'This plugin or skill was uninstalled.',
    );
  // The publisher's MCP server standing in for its ChatGPT app is checked
  // again with it (CAN-6818).
  if (staged.kind === 'plugin' && state.status !== 'failed')
    await deps.standIns?.afterInstall(
      key,
      record,
      staged,
      undefined,
      standInToken,
    );
  return record;
}

// ---------------------------------------------------------------------------
// Companion links and uninstalls (CAN-9832), the record writes Electron
// main's provider effects (installing and uninstalling copies) end with.
// ---------------------------------------------------------------------------

/**
 * Keeps the record's links `keep` accepts. A record that then has no harness
 * and no link says nothing, so it goes. Recomputed from the current record,
 * so a repeat is harmless. `itemUninstalled` empties its harnesses too.
 */
function settleLinks(
  store: ItemHarnessInstallStore,
  recordKey: string,
  keep: (companionKey: string) => boolean,
  itemUninstalled = false,
): Promise<ItemHarnessInstalls | undefined> {
  return store.update(recordKey, (existing) => {
    if (existing === undefined) return undefined;
    const companions = (existing.companions ?? []).filter((entry) =>
      keep(harnessInstallItemKey(entry.item)),
    );
    const harnesses = itemUninstalled ? {} : existing.harnesses;
    if (companions.length === 0 && Object.keys(harnesses).length === 0)
      return undefined;
    return {
      ...existing,
      harnesses,
      companions: companions.length > 0 ? companions : undefined,
    };
  });
}

/**
 * A plugin added on its own (or uninstalled) is no item's copy: every other
 * record that links it lets go of it. Resolves how many records changed.
 */
export async function releaseItemCompanionLinks(
  store: ItemHarnessInstallStore,
  item: HarnessInstallItemRef,
): Promise<number> {
  const key = harnessInstallItemKey(item);
  const records = await store.read();
  let released = 0;
  for (const [parentKey, record] of Object.entries(records))
    if (
      parentKey !== key &&
      (record.companions ?? []).some(
        (entry) => harnessInstallItemKey(entry.item) === key,
      )
    ) {
      await settleLinks(store, parentKey, (link) => link !== key);
      released += 1;
    }
  return released;
}

/**
 * Links the native copies one Add installed on the item's record, joined to
 * the ones an earlier Add linked, so adding one harness's copy later never
 * drops another's. Nothing is linked to an item with no record, or to one
 * whose record has no harness (an uninstalled item's leftover links).
 */
export async function linkItemCompanions(
  store: ItemHarnessInstallStore,
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
  companions: readonly ItemHarnessCompanion[],
  /**
   * The Add's start and this writer's marks: an item uninstalled at or after
   * it links nothing, so a stale Add's copies never land on a newer install.
   */
  guard?: {
    readonly generations: ItemHarnessGenerations;
    readonly startedAt: string;
  },
): Promise<ItemHarnessInstalls | undefined> {
  const itemKey = harnessInstallItemKey(item);
  let linked = false;
  const record = await store.update(itemKey, (existing) => {
    if (existing === undefined) return existing;
    const uninstalledAt = guard?.generations.lastUninstalledAt(itemKey);
    if (
      guard !== undefined &&
      uninstalledAt !== undefined &&
      Date.parse(uninstalledAt) >= Date.parse(guard.startedAt)
    )
      return existing;
    if (Object.keys(existing.harnesses).length === 0) return existing;
    linked = true;
    const merged = [...(existing.companions ?? [])];
    for (const companion of companions) {
      const key = harnessInstallItemKey(companion.item);
      if (key === itemKey) continue;
      const index = merged.findIndex(
        (entry) => harnessInstallItemKey(entry.item) === key,
      );
      const current = index === -1 ? undefined : merged[index];
      if (current === undefined) merged.push(companion);
      else
        merged[index] = {
          item: companion.item,
          harnesses: [
            ...new Set([...current.harnesses, ...companion.harnesses]),
          ],
        };
    }
    return { ...existing, companions: merged };
  });
  return linked ? record : undefined;
}

/**
 * Ends an item's uninstall (CAN-6817, CAN-9832): checks still running for it
 * discard their results, its stand-in link goes, a plugin stops being any
 * other item's copy, and its record goes, unless it must keep links (`keep`:
 * copies that could not be removed, or `'all'` when Electron main could not
 * read the links). Then the record keeps only those links and no harness, so
 * each copy's own uninstall or a new Add of the item can still settle it. A
 * partial failure must retain the recovery receipt. Retry every step even
 * after the primary record is gone. Never discard intentionally kept links.
 */
export async function forgetItemHarnessInstalls(
  deps: Required<
    Pick<ItemHarnessInstallDeps, 'store' | 'generations' | 'standIns'>
  >,
  item: HarnessInstallItemRef,
  keep: ReadonlySet<string> | 'all',
): Promise<boolean> {
  const key = harnessInstallItemKey(item);
  deps.generations.noteUninstalled(key);
  let linksRemoved = true;
  if (item.kind === 'plugin') {
    const standInRemoved = await deps.standIns.forget(key).catch(() => false);
    const released = await releaseItemCompanionLinks(deps.store, item).then(
      () => true,
      () => false,
    );
    linksRemoved = standInRemoved && released;
  }
  const settled =
    keep === 'all' || keep.size > 0
      ? await settleLinks(
          deps.store,
          key,
          (link) => keep === 'all' || keep.has(link),
          true,
        ).then(
          () => true,
          () => false,
        )
      : await deps.store.remove(key);
  return settled && linksRemoved;
}

// ---------------------------------------------------------------------------
// Serving: read-only helpers both the writer and Electron main use.
// ---------------------------------------------------------------------------

/** Whether a record lists this harness as installed. */
export function itemInstalledFor(
  record: ItemHarnessInstalls | undefined,
  harness: HarnessCompatibilityHarness,
): boolean {
  return record?.harnesses[harness]?.status === 'installed';
}

/**
 * Adds each plugin's record to the rows served to a window. Never written
 * into the plugin cache: the result is a fresh copy.
 */
export function withPluginHarnessInstalls<
  T extends { marketplaces: MarketplaceInfo[] },
>(cache: T, records: Readonly<Record<string, ItemHarnessInstalls>>): T {
  if (Object.keys(records).length === 0) return cache;
  return {
    ...cache,
    marketplaces: cache.marketplaces.map((marketplace) => ({
      ...marketplace,
      plugins: marketplace.plugins.map((plugin) => {
        const key = harnessInstallItemKey({
          kind: 'plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        });
        const record = Object.prototype.hasOwnProperty.call(records, key)
          ? records[key]
          : undefined;
        return record === undefined
          ? plugin
          : { ...plugin, harnessInstalls: record };
      }),
    })),
  };
}
