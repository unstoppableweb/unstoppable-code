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

const PLUGIN_HARNESSES = ITEM_INSTALL_HARNESSES;

export interface StagedPlugin {
  readonly kind: 'plugin';
  readonly claudePath: string | null;
  readonly codexPath: string | null;
  readonly memberCounts: Readonly<Record<'claude' | 'codex', number>>;
  readonly codexCompatDisabled: boolean;
  readonly cursorProvider: 'claude' | 'codex';
  readonly opencodeCommandHooks: number;
  readonly compatibility: HarnessCompatibility | undefined;
  readonly mcpHosts?: Readonly<Record<'claude' | 'codex', readonly string[]>>;
}

export interface StagedSkill {
  readonly kind: 'skill';
  readonly dir: string | null;
  readonly cursorDir: string | null;
}

export type StagedItem = StagedPlugin | StagedSkill;

export type ItemHarnessStager = (
  item: StagedItem,
) => 'native' | 'converted' | Promise<'native' | 'converted'>;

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

export const PLUGIN_HARNESS_INSTALLS_FILE = 'plugin-harness-installs.json';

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

export function createItemHarnessInstallReader(
  filePath: () => string,
): ItemHarnessInstallReader {
  return createHarnessInstallRecordReader({
    path: filePath,
    collection: 'items',
    parse: parseItemHarnessInstalls,
  });
}

export interface ItemHarnessGenerations {
  uninstall(key: string): number;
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

export interface ItemHarnessInstallDeps {
  readonly store: ItemHarnessInstallStore;
  readonly generations: ItemHarnessGenerations;
  readonly loadItem: (
    item: HarnessInstallItemRef,
  ) => Promise<StagedItem | undefined>;
  readonly stagers: Record<HarnessCompatibilityHarness, ItemHarnessStager>;
  readonly now: () => string;
  readonly describeCopy?: (
    copy: HarnessCopy,
  ) => Promise<HarnessCopyFacts | undefined>;
  readonly standIns?: ItemStandInHooks;
}

export type CompanionServed = ReadonlySet<HarnessCompatibilityHarness>;

export interface ItemStandInHooks {
  readonly begin: (key: string) => number;
  readonly afterInstall: (
    key: string,
    record: ItemHarnessInstalls,
    staged: StagedPlugin,
    candidate: PluginStandInCandidate | undefined,
    token: number,
  ) => Promise<void>;
  readonly forget: (key: string) => Promise<boolean>;
}

export interface HarnessCopy {
  readonly folder: string;
  readonly provider: 'claude' | 'codex' | 'skill';
}

export interface HarnessCopyFacts {
  readonly version?: string;
  readonly fingerprint: string;
}

export function harnessCopy(
  item: StagedItem,
  harness: HarnessCompatibilityHarness,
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
  served: CompanionServed,
): Promise<ItemHarnessInstallState> {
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

export async function installItemForHarnesses(
  deps: ItemHarnessInstallDeps,
  request: InstallItemForHarnessesRequest,
  companionServed?: CompanionServed,
  callerStartedAt?: string,
): Promise<ItemHarnessInstalls | null> {
  const key = harnessInstallItemKey(request.item);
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
  const recorded =
    request.mode === 'catch-up' ? (await deps.store.read())[key] : undefined;
  const absent = (harness: HarnessCompatibilityHarness): boolean =>
    recorded?.harnesses[harness] === undefined;
  const targets = PLUGIN_HARNESSES.filter(
    (harness) => setUp.has(harness) && absent(harness),
  );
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
  let uninstalled = false;
  const record = await deps.store.update(key, (existing) => {
    if (uninstalledSince()) {
      uninstalled = true;
      return existing;
    }
    const catchUp = request.mode === 'catch-up';
    const kept = catchUp ? existing : keepChangedSince(existing, startedAt);
    const added = catchUp
      ? onlyAbsent(harnesses, existing?.harnesses)
      : harnesses;
    return {
      version: ITEM_HARNESS_INSTALLS_VERSION,
      harnesses: { ...kept?.harnesses, ...added },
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

export type ItemHarnessResyncOutcome =
  | { readonly kind: 'synced'; readonly record: ItemHarnessInstalls }
  | { readonly kind: 'no-record' }
  | { readonly kind: 'not-installed' }
  | { readonly kind: 'uninstalled' };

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
  const staged = await deps.loadItem(item);
  if (staged === undefined) return { kind: 'not-installed' };
  const fresh: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessInstallState>
  > = {};
  const served = servedFor(item, companionServed);
  for (const harness of PLUGIN_HARNESSES) {
    const state = existing.harnesses[harness];
    if (state === undefined) continue;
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
      if (current !== undefined && current.updatedAt > startedAt) continue;
      harnesses[harness] = state;
    }
    return { ...latest, harnesses, updatedAt: now };
  });
  if (gone || record === undefined) return { kind: 'uninstalled' };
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

const OUTSIDE_CHANGE_REASONS: Record<'changed' | 'removed', string> = {
  changed: 'Its files changed outside the app.',
  removed: 'Its files were removed outside the app.',
};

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

export async function retryItemHarnessInstall(
  deps: ItemHarnessInstallDeps,
  request: RetryItemHarnessInstallRequest,
  companionServed?: CompanionServed,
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

export async function linkItemCompanions(
  store: ItemHarnessInstallStore,
  item: Extract<HarnessInstallItemRef, { kind: 'plugin' }>,
  companions: readonly ItemHarnessCompanion[],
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

export function itemInstalledFor(
  record: ItemHarnessInstalls | undefined,
  harness: HarnessCompatibilityHarness,
): boolean {
  return record?.harnesses[harness]?.status === 'installed';
}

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
