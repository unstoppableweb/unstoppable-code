import type {
  HarnessCompatibility,
  HarnessCompatibilityHarness,
  HarnessCompatibilityPart,
  HarnessCompatibilityUnsupportedReason,
} from './harness-compatibility';
import {
  CHATGPT_APP_ONLY,
  parseItemHarnessStandIn,
  type ItemHarnessStandIn,
  type PluginStandInCandidate,
} from './stand-ins';

export const ITEM_INSTALL_HARNESSES: readonly HarnessCompatibilityHarness[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
];

export const ITEM_HARNESS_INSTALLS_VERSION = 1;

export const ITEM_HARNESS_INSTALL_REASON_MAX_LENGTH = 300;

const PARTS: readonly HarnessCompatibilityPart[] = [
  'skills',
  'commands',
  'agents',
  'apps',
  'hooks',
  'mods',
  'mcpServers',
  'lspServers',
];

export type ItemHarnessInstallState =
  | {
      readonly status: 'installed';
      readonly via: 'native' | 'converted';
      readonly leftOut?: readonly HarnessCompatibilityPart[];
      readonly version?: string;
      readonly fingerprint?: string;
      readonly updatedAt: string;
    }
  | {
      readonly status: 'skipped';
      readonly reason: string;
      readonly updatedAt: string;
    }
  | {
      readonly status: 'failed';
      readonly reason: string;
      readonly outsideChange?: ItemHarnessOutsideChange;
      readonly updatedAt: string;
    };

export type ItemHarnessOutsideChange = 'changed' | 'removed';

export interface ItemHarnessInstalls {
  readonly version: number;
  readonly harnesses: Readonly<
    Partial<Record<HarnessCompatibilityHarness, ItemHarnessInstallState>>
  >;
  readonly standIns?: Readonly<
    Partial<Record<HarnessCompatibilityHarness, ItemHarnessStandIn>>
  >;
  readonly companions?: readonly ItemHarnessCompanion[];
  readonly companionOutcomes?: readonly ItemHarnessCompanionOutcome[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ItemHarnessCompanionOutcome {
  readonly companion: ItemHarnessCompanion;
  readonly outcome: 'added' | 'kept' | 'failed';
}

export interface ItemHarnessCompanion {
  readonly item: {
    readonly kind: 'plugin';
    readonly marketplaceId: string;
    readonly pluginName: string;
  };
  readonly harnesses: readonly HarnessCompatibilityHarness[];
}

export const ITEM_HARNESS_COMPANIONS_MAX = 4;

export function parseItemHarnessCompanions(
  value: unknown,
): ItemHarnessCompanion[] {
  if (!Array.isArray(value)) return [];
  const companions: ItemHarnessCompanion[] = [];
  for (const candidate of value.slice(0, ITEM_HARNESS_COMPANIONS_MAX)) {
    if (!isRecord(candidate) || !isRecord(candidate.item)) continue;
    const item = parseHarnessInstallItemRef(candidate.item);
    if (item === undefined || item.kind !== 'plugin') continue;
    const listed: unknown = candidate.harnesses;
    const harnesses = Array.isArray(listed)
      ? ITEM_INSTALL_HARNESSES.filter((harness) => listed.includes(harness))
      : [];
    if (harnesses.length === 0) continue;
    companions.push({ item, harnesses });
  }
  return companions;
}

export type HarnessInstallItemRef =
  | {
      readonly kind: 'plugin';
      readonly marketplaceId: string;
      readonly pluginName: string;
    }
  | {
      readonly kind: 'skill';
      readonly sourceId: string;
      readonly skillName: string;
    };

export interface InstallItemForHarnessesRequest {
  readonly item: HarnessInstallItemRef;
  readonly harnesses: readonly HarnessCompatibilityHarness[];
  readonly pendingHarnesses?: readonly HarnessCompatibilityHarness[];
  readonly mode?: HarnessInstallMode;
  readonly standIn?: PluginStandInCandidate;
}

export type HarnessInstallMode = 'add' | 'catch-up';

export interface RetryItemHarnessInstallRequest {
  readonly item: HarnessInstallItemRef;
  readonly harness: HarnessCompatibilityHarness;
}

export function isItemInstallHarness(
  value: unknown,
): value is HarnessCompatibilityHarness {
  return ITEM_INSTALL_HARNESSES.some((harness) => harness === value);
}

export function harnessInstallItemKey(item: HarnessInstallItemRef): string {
  return item.kind === 'plugin'
    ? `plugin:${item.marketplaceId}/${item.pluginName.toLowerCase()}`
    : `skill:${item.sourceId}/${item.skillName}`;
}

export type ItemCompanionLinks = readonly [
  ownerKey: string,
  companionKeys: readonly string[],
];

const COMPANION_LINK_KEY_MAX_LENGTH = 1100;

export function readCompanionLinkKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const key of value)
    if (
      typeof key === 'string' &&
      key.startsWith('plugin:') &&
      key.length <= COMPANION_LINK_KEY_MAX_LENGTH
    )
      keys.add(key);
  return [...keys].sort().slice(0, ITEM_HARNESS_COMPANIONS_MAX);
}

export function companionLinkKeys(
  companions: readonly ItemHarnessCompanion[] | undefined,
): string[] {
  return readCompanionLinkKeys(
    (companions ?? []).map(({ item }) => harnessInstallItemKey(item)),
  );
}

export const UNINSTALL_REMOVES_COMPANIONS: boolean = true;

export const WORKS_WITH_SHOWS_LINKED_COMPANIONS: boolean = true;

export function companionKeysLinkedElsewhere(
  ownerKey: string | undefined,
  links: Iterable<ItemCompanionLinks>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [owner, companionKeys] of links) {
    if (owner === ownerKey) continue;
    for (const key of companionKeys) keys.add(key);
  }
  return keys;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function parseHarnessInstallItemRef(
  value: unknown,
): HarnessInstallItemRef | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.kind === 'plugin' &&
    nonEmpty(value.marketplaceId) &&
    nonEmpty(value.pluginName)
  )
    return {
      kind: 'plugin',
      marketplaceId: value.marketplaceId,
      pluginName: value.pluginName,
    };
  if (
    value.kind === 'skill' &&
    nonEmpty(value.sourceId) &&
    nonEmpty(value.skillName)
  )
    return {
      kind: 'skill',
      sourceId: value.sourceId,
      skillName: value.skillName,
    };
  return undefined;
}

export const ITEM_HARNESS_LABELS: Readonly<
  Record<HarnessCompatibilityHarness, string>
> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
};

function harnessLabel(harness: HarnessCompatibilityHarness): string {
  return ITEM_HARNESS_LABELS[harness];
}

export function harnessSkipSentence(
  harness: HarnessCompatibilityHarness,
  reason: HarnessCompatibilityUnsupportedReason,
): string {
  const name = harnessLabel(harness);
  switch (reason) {
    case 'no_content':
      return 'This item has nothing to load.';
    case 'app_only':
      return CHATGPT_APP_ONLY;
    case 'provider_account_only':
      return `It only works through a provider account, which ${name} can't use.`;
    case 'no_conversion':
      return `${name} can't load this item's format.`;
    case 'nothing_loadable':
      return `Nothing in it runs in ${name}.`;
  }
}

export type ItemHarnessInstallPlan =
  | {
      readonly action: 'install';
      readonly via: 'native' | 'converted';
      readonly leftOut: readonly HarnessCompatibilityPart[];
    }
  | { readonly action: 'skip'; readonly reason: string };

export function itemHarnessInstallPlan(
  compatibility: HarnessCompatibility | undefined,
  harness: HarnessCompatibilityHarness,
): ItemHarnessInstallPlan | undefined {
  const result = compatibility?.harnesses[harness];
  if (result === undefined) return undefined;
  switch (result.level) {
    case 'native':
      return { action: 'install', via: 'native', leftOut: [] };
    case 'full':
      return { action: 'install', via: 'converted', leftOut: [] };
    case 'partial':
      return {
        action: 'install',
        via: 'converted',
        leftOut: PARTS.filter((part) => result.missing.includes(part)),
      };
    case 'unsupported':
      return {
        action: 'skip',
        reason: harnessSkipSentence(harness, result.reason),
      };
  }
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function reasonOf(value: unknown): string | undefined {
  return nonEmpty(value)
    ? value.slice(0, ITEM_HARNESS_INSTALL_REASON_MAX_LENGTH)
    : undefined;
}

function parseState(value: unknown): ItemHarnessInstallState | undefined {
  if (!isRecord(value) || !isTimestamp(value.updatedAt)) return undefined;
  const updatedAt = value.updatedAt;
  if (value.status === 'installed') {
    if (value.via !== 'native' && value.via !== 'converted') return undefined;
    const leftOutValue = value.leftOut;
    const leftOut = Array.isArray(leftOutValue)
      ? PARTS.filter((part) => leftOutValue.includes(part))
      : [];
    const version = shortText(value.version);
    const fingerprint = shortText(value.fingerprint);
    return {
      status: 'installed',
      via: value.via,
      ...(leftOut.length > 0 ? { leftOut } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      updatedAt,
    };
  }
  const reason = reasonOf(value.reason);
  if (reason === undefined) return undefined;
  if (value.status === 'skipped')
    return { status: 'skipped', reason, updatedAt };
  if (value.status === 'failed') {
    const outsideChange =
      value.outsideChange === 'changed' || value.outsideChange === 'removed'
        ? value.outsideChange
        : undefined;
    return {
      status: 'failed',
      reason,
      ...(outsideChange !== undefined ? { outsideChange } : {}),
      updatedAt,
    };
  }
  return undefined;
}

const SHORT_TEXT_MAX_LENGTH = 64;

function shortText(value: unknown): string | undefined {
  return nonEmpty(value) && value.length <= SHORT_TEXT_MAX_LENGTH
    ? value
    : undefined;
}

export function parseItemHarnessInstalls(
  value: unknown,
): ItemHarnessInstalls | undefined {
  if (
    !isRecord(value) ||
    value.version !== ITEM_HARNESS_INSTALLS_VERSION ||
    !isTimestamp(value.createdAt) ||
    !isTimestamp(value.updatedAt) ||
    !isRecord(value.harnesses)
  )
    return undefined;
  const harnesses: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessInstallState>
  > = {};
  for (const harness of ITEM_INSTALL_HARNESSES) {
    const state = parseState(value.harnesses[harness]);
    if (state !== undefined) harnesses[harness] = state;
  }
  const standIns: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessStandIn>
  > = {};
  const servedStandIns = isRecord(value.standIns) ? value.standIns : {};
  for (const harness of ITEM_INSTALL_HARNESSES) {
    const standIn = parseItemHarnessStandIn(servedStandIns[harness]);
    if (standIn !== undefined) standIns[harness] = standIn;
  }
  const companions = parseItemHarnessCompanions(value.companions);
  return {
    version: ITEM_HARNESS_INSTALLS_VERSION,
    harnesses,
    ...(Object.keys(standIns).length > 0 ? { standIns } : {}),
    ...(companions.length > 0 ? { companions } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function itemInstalledHarnesses(
  record: ItemHarnessInstalls | undefined,
): HarnessCompatibilityHarness[] {
  return ITEM_INSTALL_HARNESSES.filter(
    (harness) => record?.harnesses[harness]?.status === 'installed',
  );
}

export interface ItemHarnessInstallNote {
  readonly harness: HarnessCompatibilityHarness;
  readonly reason: string;
  readonly outsideChange?: ItemHarnessOutsideChange;
}

export function itemFailedHarnessInstalls(
  record: ItemHarnessInstalls | undefined,
): ItemHarnessInstallNote[] {
  return ITEM_INSTALL_HARNESSES.flatMap((harness) => {
    const state = record?.harnesses[harness];
    return state?.status === 'failed'
      ? [
          {
            harness,
            reason: state.reason,
            ...(state.outsideChange !== undefined
              ? { outsideChange: state.outsideChange }
              : {}),
          },
        ]
      : [];
  });
}
