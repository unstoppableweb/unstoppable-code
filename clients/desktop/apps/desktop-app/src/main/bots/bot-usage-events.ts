/**
 * Anonymous Bot usage events (CAN-10679): how many Bots people make, what
 * they pin and which trigger kinds they use, so Bots can be counted and
 * joined to project scope on the server. Sent only through the desktop's
 * PostHog pipeline and only while Usage analytics is on.
 *
 * Privacy contract: every event carries exactly the keys in
 * `BOT_USAGE_EVENT_KEYS`, built by `botUsageProperties` from ids, enums,
 * counts and timestamps. Never a Bot's name, description, instructions,
 * glyph, chats, memory, trigger configuration or a path. Project ids can be
 * slugs of a project's name, so only their SHA-256 hashes leave.
 *
 * Electron-free: the host (`bot-usage-events-host.ts`) supplies every read.
 */
import { createHash } from 'node:crypto';
import type { DesktopInstrumentationContext } from '@canopy/desktop-instrumentation';
import type {
  BotTriggerChange,
  BotTriggerSettings,
} from '@canopy/protocol/bots';
import type {
  BotRecord,
  BotSettingsSaveResult,
} from '@canopy/protocol/canopy-core';
import { isBotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

export const BOT_USAGE_EVENT_KEYS = {
  'bots:bot_create': [
    'bot_id',
    'bot_kind',
    'scope_kind',
    'organization_id',
    'pinned_project_id_hashes',
    'pin_count',
    'created_timestamp',
    'app_version',
  ],
  'bots:bot_delete': ['bot_id', 'bot_kind', 'app_version'],
  'bots:pins_update': [
    'bot_id',
    'bot_kind',
    'pinned_project_id_hashes',
    'pin_count',
    'app_version',
  ],
  'bots:visibility_update': ['bot_id', 'bot_kind', 'is_shown', 'app_version'],
  'bots:trigger_add': ['bot_id', 'trigger_kind', 'app_version'],
  'bots:trigger_remove': ['bot_id', 'trigger_kind', 'app_version'],
  'bots:inventory_send': [
    'bot_id',
    'bot_kind',
    'scope_kind',
    'organization_id',
    'pinned_project_id_hashes',
    'pin_count',
    'created_timestamp',
    'template_id',
    'is_from_share',
    'share_id',
    'trigger_kinds',
    'app_version',
  ],
} as const;

export type BotUsageEvent = keyof typeof BOT_USAGE_EVENT_KEYS;
type BotUsagePropertyKey = (typeof BOT_USAGE_EVENT_KEYS)[BotUsageEvent][number];

/** Trigger kinds the events may name; slack and schedule are not stored as triggers yet. */
type BotUsageTriggerKind =
  | 'slack'
  | 'linear'
  | 'github'
  | 'gmail'
  | 'webhook'
  | 'schedule';

const STORED_TRIGGER_KINDS = ['linear', 'github', 'webhook', 'gmail'] as const;
const MAX_LISTED_IDS = 50;
const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ORGANIZATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What is known about a Bot's owner scope; see `botScopeFacts`. */
interface BotScopeFacts {
  readonly kind: 'personal' | 'organization' | 'unknown';
  readonly organizationId: string | null;
}

/** The per-Bot settings facts the inventory reads. */
export interface BotUsageSettingsFacts {
  readonly triggers: BotTriggerSettings;
  readonly createdFromTemplate: { readonly id: string } | null;
  readonly installedFrom: {
    readonly source:
      | { readonly kind: 'public' }
      | { readonly kind: 'shared'; readonly sharedBotId: string };
  } | null;
}

interface BotUsageFacts {
  /** `botId` is checked with `isBotId` before anything is sent. */
  readonly record: {
    readonly botId: string;
    readonly kind: BotRecord['kind'];
    readonly pins: readonly { readonly projectId: string }[];
    readonly createdAt: string;
  };
  readonly scope?: BotScopeFacts;
  readonly settings?: BotUsageSettingsFacts | null;
  readonly isShown?: boolean;
  readonly triggerKind?: BotUsageTriggerKind;
}

function hashProjectId(projectId: string): string {
  return createHash('sha256').update(projectId, 'utf8').digest('hex');
}

function joinSorted(values: readonly string[]): string {
  return [...new Set(values)].sort().slice(0, MAX_LISTED_IDS).join(',');
}

function storedTriggerKinds(
  triggers: BotTriggerSettings,
): Set<BotUsageTriggerKind> {
  return new Set(
    STORED_TRIGGER_KINDS.filter((kind) => triggers[kind] !== null),
  );
}

/**
 * The one property builder: each event gets exactly its listed keys, values
 * only from ids, enums, counts and timestamps. `null` for an invalid Bot id
 * (nothing is sent).
 */
export function botUsageProperties(
  event: BotUsageEvent,
  facts: BotUsageFacts,
  appVersion: string | null,
): DesktopInstrumentationContext | null {
  const { record, settings } = facts;
  if (!isBotId(record.botId)) return null;
  const scope = facts.scope ?? { kind: 'unknown', organizationId: null };
  const source = settings?.installedFrom?.source;
  const shareId =
    source?.kind === 'shared' && SHARE_ID_PATTERN.test(source.sharedBotId)
      ? source.sharedBotId
      : null;
  const all: Record<BotUsagePropertyKey, string | number | boolean | null> = {
    bot_id: record.botId,
    bot_kind: record.kind === 'default' ? 'default' : 'custom',
    scope_kind: scope.kind,
    organization_id:
      scope.kind === 'organization' ? scope.organizationId : null,
    pinned_project_id_hashes: joinSorted(
      record.pins.map((pin) => hashProjectId(pin.projectId)),
    ),
    pin_count: record.pins.length,
    created_timestamp: Number.isFinite(Date.parse(record.createdAt))
      ? new Date(record.createdAt).toISOString()
      : null,
    template_id: settings?.createdFromTemplate?.id ?? null,
    is_from_share: source !== undefined,
    share_id: shareId,
    trigger_kinds:
      settings === null || settings === undefined
        ? null
        : joinSorted([...storedTriggerKinds(settings.triggers)]),
    trigger_kind: facts.triggerKind ?? null,
    is_shown: facts.isShown ?? null,
    app_version: appVersion,
  };
  const properties: DesktopInstrumentationContext = {};
  for (const key of BOT_USAGE_EVENT_KEYS[event]) properties[key] = all[key];
  return properties;
}

export interface BotUsageDayRead {
  readonly kind: 'missing' | 'corrupt' | 'day';
  readonly day?: string;
}

export interface BotUsageEventsDependencies {
  readonly capture: (
    event: BotUsageEvent,
    properties: DesktopInstrumentationContext,
  ) => void;
  /** Usage analytics and the capture flag are both on. */
  readonly captureEnabled: () => boolean;
  readonly botsEnabled: () => boolean;
  /** Every registry row, tombstones included; `null` while unreadable. */
  readonly readRegistry: () => Promise<readonly BotRecord[] | null>;
  /** Throws when the Bot's settings can't be read. */
  readonly readSettings: (botId: string) => Promise<BotUsageSettingsFacts>;
  readonly workspaceContext: () => WorkspaceContext | undefined;
  /** `read` throws on an I/O failure; `write` throws when it didn't land. */
  readonly dayStore: {
    readonly read: () => Promise<BotUsageDayRead>;
    readonly write: (day: string) => Promise<void>;
  };
  readonly now: () => number;
  readonly appVersion: string | null;
}

interface BaselineEntry {
  readonly kind: BotRecord['kind'];
  readonly deleted: boolean;
  readonly pinsKey: string;
  readonly shown: boolean;
}

export interface BotUsageEvents {
  /** The next registry run records a baseline only (start, capture turned on). */
  rebaseline(): Promise<void>;
  /** Capture turned off: forget everything seen. */
  clear(): void;
  /** A registry change: report what changed since the baseline. */
  reconcile(): Promise<void>;
  /** Sends the inventory unless it already went today (UTC). */
  maybeSendInventory(): Promise<void>;
  /** Wraps one trigger save and reports a source added or removed. */
  observeTriggerSave(
    botId: string,
    change: BotTriggerChange,
    save: () => Promise<BotSettingsSaveResult>,
  ): Promise<BotSettingsSaveResult>;
}

function baselineEntry(record: BotRecord): BaselineEntry {
  return {
    kind: record.kind,
    deleted: record.deletedAt !== null,
    pinsKey: record.pins.map((pin) => pin.projectId).join('\n'),
    shown: record.showInSidebar,
  };
}

function utcDay(time: number): string | null {
  return Number.isFinite(time)
    ? new Date(time).toISOString().slice(0, 10)
    : null;
}

/** A change's own source, and whether it can add or remove it. */
function changeEffect(
  change: BotTriggerChange,
): { readonly source: BotUsageTriggerKind; readonly adds: boolean } | null {
  switch (change.op) {
    case 'setUp':
    case 'setUpWith':
      return { source: change.source, adds: true };
    case 'setWebhookId':
      return { source: 'webhook', adds: true };
    case 'remove':
      return { source: change.source, adds: false };
    default:
      return null;
  }
}

/** Runs `pass` once at a time; a call during a run schedules one more. */
function singleFlight(pass: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  let again = false;
  return (): Promise<void> => {
    if (running !== undefined) {
      again = true;
      return running;
    }
    running = (async (): Promise<void> => {
      try {
        do {
          again = false;
          await pass().catch(() => undefined);
        } while (again);
      } finally {
        // Cleared in the same turn as the last check, so no call is lost.
        running = undefined;
      }
    })();
    return running;
  };
}

export function createBotUsageEvents(
  deps: BotUsageEventsDependencies,
): BotUsageEvents {
  let baseline: Map<string, BaselineEntry> | null = null;
  const triggerSets = new Map<string, ReadonlySet<BotUsageTriggerKind>>();

  function send(event: BotUsageEvent, facts: BotUsageFacts): void {
    if (!deps.captureEnabled()) return;
    const properties = botUsageProperties(event, facts, deps.appVersion);
    if (properties === null) return;
    try {
      deps.capture(event, properties);
    } catch {
      // Telemetry never affects Bots.
    }
  }

  /**
   * The one scope seam. Today only a Bot seen created live takes the
   * selected workspace context; the Bot scope slice reads the stored owner
   * scope here instead.
   */
  function botScopeFacts(moment: 'create' | 'inventory'): BotScopeFacts {
    const context = moment === 'create' ? deps.workspaceContext() : undefined;
    if (context?.kind === 'personal')
      return { kind: 'personal', organizationId: null };
    if (
      context?.kind === 'organization' &&
      ORGANIZATION_ID_PATTERN.test(context.organizationId)
    )
      return { kind: 'organization', organizationId: context.organizationId };
    return { kind: 'unknown', organizationId: null };
  }

  const reconcile = singleFlight(async () => {
    if (!deps.captureEnabled() || !deps.botsEnabled()) {
      baseline = null;
      return;
    }
    const records = await deps.readRegistry();
    if (records === null) return;
    const previous = baseline;
    baseline = new Map(
      records.map((record) => [record.botId, baselineEntry(record)]),
    );
    if (previous === null) return;
    for (const record of records) {
      const before = previous.get(record.botId);
      const after = baselineEntry(record);
      if (before === undefined) {
        if (!after.deleted)
          send('bots:bot_create', { record, scope: botScopeFacts('create') });
        continue;
      }
      if (after.deleted) {
        if (!before.deleted) send('bots:bot_delete', { record });
        continue;
      }
      if (before.deleted) continue;
      if (before.pinsKey !== after.pinsKey)
        send('bots:pins_update', { record });
      if (before.shown !== after.shown)
        send('bots:visibility_update', { record, isShown: after.shown });
    }
    for (const [botId, before] of previous) {
      if (before.deleted || baseline.has(botId)) continue;
      send('bots:bot_delete', {
        record: { botId, kind: before.kind, pins: [], createdAt: '' },
      });
    }
  });

  const maybeSendInventory = singleFlight(async () => {
    if (!deps.captureEnabled() || !deps.botsEnabled()) return;
    const today = utcDay(deps.now());
    if (today === null) return;
    const stored = await deps.dayStore.read();
    if (
      stored.kind === 'day' &&
      stored.day !== undefined &&
      stored.day >= today
    )
      return;
    const records = await deps.readRegistry();
    if (records === null) return;
    // At most once a day: the day is stored before anything is sent.
    await deps.dayStore.write(today);
    for (const record of records) {
      if (record.deletedAt !== null || record.archive !== undefined) continue;
      const settings = await deps.readSettings(record.botId).catch(() => null);
      // A save that finished meanwhile knows better than this read.
      if (settings !== null && !triggerSets.has(record.botId))
        triggerSets.set(record.botId, storedTriggerKinds(settings.triggers));
      send('bots:inventory_send', {
        record,
        scope: botScopeFacts('inventory'),
        settings,
      });
    }
  });

  return {
    rebaseline: (): Promise<void> => {
      baseline = null;
      return reconcile();
    },
    clear: (): void => {
      baseline = null;
      triggerSets.clear();
    },
    reconcile,
    maybeSendInventory,
    async observeTriggerSave(
      botId: string,
      change: BotTriggerChange,
      save: () => Promise<BotSettingsSaveResult>,
    ): Promise<BotSettingsSaveResult> {
      const effect = changeEffect(change);
      if (!triggerSets.has(botId) && effect !== null && deps.captureEnabled()) {
        const seeded = await deps
          .readSettings(botId)
          .then((settings) => storedTriggerKinds(settings.triggers))
          .catch(() => undefined);
        if (seeded !== undefined && !triggerSets.has(botId))
          triggerSets.set(botId, seeded);
      }
      let result: BotSettingsSaveResult;
      try {
        result = await save();
      } catch (error) {
        triggerSets.delete(botId);
        throw error;
      }
      if (result.kind !== 'triggers') {
        triggerSets.delete(botId);
        return result;
      }
      // The set as of the latest finished save, so two overlapping saves of
      // one source report it once.
      const known = triggerSets.get(botId);
      const after = storedTriggerKinds(result.triggers);
      triggerSets.set(botId, after);
      if (effect === null || known === undefined) return result;
      const record: BotUsageFacts['record'] = {
        botId,
        kind: 'custom',
        pins: [],
        createdAt: '',
      };
      if (effect.adds && after.has(effect.source) && !known.has(effect.source))
        send('bots:trigger_add', { record, triggerKind: effect.source });
      if (!effect.adds && !after.has(effect.source) && known.has(effect.source))
        send('bots:trigger_remove', { record, triggerKind: effect.source });
      return result;
    },
  };
}

let active: BotUsageEvents | undefined;

/** The host's running instance; `undefined` to stop (only if still `owner`). */
export function setActiveBotUsageEvents(
  next: BotUsageEvents | undefined,
  owner?: BotUsageEvents,
): void {
  if (next !== undefined || owner === undefined || active === owner)
    active = next;
}

/** One trigger save, reported as a source added or removed when it is one. */
export function observeBotTriggerSave(
  botId: string,
  change: BotTriggerChange,
  save: () => Promise<BotSettingsSaveResult>,
): Promise<BotSettingsSaveResult> {
  return active === undefined
    ? save()
    : active.observeTriggerSave(botId, change, save);
}
