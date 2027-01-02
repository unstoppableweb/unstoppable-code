import { readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  pickStoredKeys,
  type PreferencesAuthorityRead,
  type PreferencesCodec,
  type PreferencesUpdater,
} from '@canopy/core-runtime/node/preferences';
import {
  createDirectoryDurably,
  writeFileAtomically,
} from '@canopy/execution-engine/node/lib/atomic-file';
import { damagedCopyPath } from '@canopy/execution-engine/node/lib/damaged-copies';
import {
  applyPreferenceSaveRules,
  CONFIG_DOCUMENT_DAEMON_OWNED_KEYS,
  CONFIG_DOCUMENT_PROTECTED_KEYS,
  ConfigDocumentPatchSchema,
  isLegacyTerminalSettingsSave,
} from '@canopy/protocol/canopy-core/core';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  hasAcceptedLegalConsent,
  readPreferencesEnvelopeRecord,
} from '@canopy/protocol/preferences';
import { TELEMETRY_SHARE_SCOPES } from '@canopy/protocol/telemetry';
import { isReachedDaemonPreferencesRefusal } from '../canopy-runtime/daemon-preferences-route';
import type { ElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  DaemonPreferencesSendInDoubtError,
  type DaemonForeignCommit,
  type DaemonPreferencesClient,
  type DaemonPreferencesHooks,
} from '../canopy-runtime/preferences-daemon-client';
import type {
  HostAuthority,
  HostPendingRestrictions,
} from './preference-host-authority';
import type {
  DomainPreferencesUpdateOptions,
  DomainPreferencesWriteRoute,
  PortPreferencesChange,
} from './preferences-domain-port';
import { isRecord } from './type-guards';

type Patch = Record<string, unknown>;

export interface PreferenceOutboxEntry {
  readonly route: DomainPreferencesWriteRoute;
  readonly patch: Patch;
  readonly base?: Patch;
}

export interface PreferenceOutboxFile {
  readonly version: 1;
  readonly producer: 'electron_main';
  readonly revocations: readonly string[];
  readonly entries: readonly PreferenceOutboxEntry[];
  readonly daemonOwnedRestrictions?: Readonly<Record<string, false>>;
}

export const PREFERENCE_OUTBOX_FILE_NAME = 'preference-outbox.json';
const PREFERENCE_OUTBOX_MAX_ENTRIES = 32;

const ADMITTED = {
  namespace: 'preference_outbox',
  writer: 'electron_main',
  module: 'main/lib/preference-outbox',
} as const;
const USAGE_DATA = 'usageData';
const LEGAL_CONSENT = 'legalConsentAcceptedAt';
const DECLINED_AT_ONBOARDING = 'usageAnalyticsDeclinedAtOnboarding';
const SKILL_SUGGESTIONS = 'skillSuggestionsEnabled';
const SUGGESTIONS = 'suggestions';
const SUGGESTIONS_MASTER = `${SUGGESTIONS}.enabled`;
const LEGACY_SUGGESTIONS_MASTER = 'repeatTaskAutomationSuggestionsEnabled';
const TELEMETRY_SHARING = 'telemetrySharing';
const CATALOG_SYNC = 'personalWorkspaceCatalogSync';
const CLIENT_LOCAL_KEYS: ReadonlySet<string> = new Set(
  CLIENT_LOCAL_PREFERENCE_KEYS,
);
const PROTECTED_KEYS: ReadonlySet<string> = new Set(
  CONFIG_DOCUMENT_PROTECTED_KEYS,
);
const DAEMON_OWNED_KEY_SET: ReadonlySet<string> = new Set(
  CONFIG_DOCUMENT_DAEMON_OWNED_KEYS,
);

const EMPTY: PreferenceOutboxFile = {
  version: 1,
  producer: 'electron_main',
  revocations: [],
  entries: [],
};

const sameValue = (a: unknown, b: unknown): boolean =>
  stableStringify(a) === stableStringify(b);

const isEmpty = (file: PreferenceOutboxFile): boolean =>
  file.revocations.length === 0 &&
  file.entries.length === 0 &&
  Object.keys(file.daemonOwnedRestrictions ?? {}).length === 0;

const hasKey = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const recordOf = (value: object): Patch =>
  Object.fromEntries(Object.entries(value));

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code: unknown = error.code;
  return typeof code === 'string' ? code : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseOutbox(parsed: unknown): PreferenceOutboxFile | null {
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !isStringArray(parsed.revocations) ||
    !Array.isArray(parsed.entries)
  )
    return null;
  const entries: PreferenceOutboxEntry[] = [];
  for (const entry of parsed.entries) {
    const read = parseEntry(entry);
    if (read === null) return null;
    entries.push(read);
  }
  const restrictions = parseDaemonOwnedRestrictions(
    parsed.daemonOwnedRestrictions,
  );
  if (restrictions === null) return null;
  return {
    ...EMPTY,
    revocations: parsed.revocations,
    entries,
    ...(restrictions && { daemonOwnedRestrictions: restrictions }),
  };
}

function parseDaemonOwnedRestrictions(
  value: unknown,
): Record<string, false> | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const restrictions: Record<string, false> = {};
  for (const [key, flag] of Object.entries(value))
    if (flag === false && DAEMON_OWNED_KEY_SET.has(key))
      restrictions[key] = false;
  return Object.keys(restrictions).length > 0 ? restrictions : undefined;
}

function parseEntry(entry: unknown): PreferenceOutboxEntry | null {
  if (!isRecord(entry) || !isRecord(entry.patch)) return null;
  if (!hasUsageDataSwitches(entry.patch)) return null;
  if (entry.route !== 'caller' && entry.route !== 'internal') return null;
  if (entry.base !== undefined && !isRecord(entry.base)) return null;
  return {
    route: entry.route,
    patch: entry.patch,
    ...(isRecord(entry.base) && { base: entry.base }),
  };
}

export type PreferenceOutboxRead =
  | { readonly kind: 'read'; readonly file: PreferenceOutboxFile }
  | { readonly kind: 'damaged' };

const daemonOwnedSupersessions = new Set<(key: string) => Promise<void>>();

export async function supersedeQueuedDaemonOwnedTurnOff(
  key: string,
): Promise<void> {
  await Promise.all(Array.from(daemonOwnedSupersessions, (drop) => drop(key)));
}

const claimedOutboxPaths = new Set<string>();

export class PreferenceOutboxInUseError extends Error {
  readonly code = 'PREFERENCE_OUTBOX_IN_USE';
  constructor() {
    super('Another preference outbox already holds this file.');
  }
}

export class PreferenceOutboxStore {
  public constructor(private readonly root: () => string) {}

  private path(): string {
    return join(this.root(), PREFERENCE_OUTBOX_FILE_NAME);
  }

  public currentPath(): string {
    return resolve(this.path());
  }

  public async readReadOnly(
    signal?: AbortSignal,
  ): Promise<PreferenceOutboxFile> {
    signal?.throwIfAborted();
    const path = this.path();
    let text: string;
    try {
      text = await readFile(path, {
        encoding: 'utf8',
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw error;
      }
      return EMPTY;
    }
    signal?.throwIfAborted();
    let file: PreferenceOutboxFile | null;
    try {
      file = parseOutbox(parseJson(text));
    } catch {
      return EMPTY;
    }
    if (!file) return EMPTY;
    return sanitizeLoadedOutboxFile(file).file;
  }

  public claim(): () => void {
    const path = resolve(this.path());
    if (claimedOutboxPaths.has(path)) throw new PreferenceOutboxInUseError();
    claimedOutboxPaths.add(path);
    let held = true;
    return () => {
      if (held) claimedOutboxPaths.delete(path);
      held = false;
    };
  }

  public async read(): Promise<PreferenceOutboxRead> {
    const path = this.path();
    let file: PreferenceOutboxFile | null;
    try {
      file = parseOutbox(parseJson(await readFile(path, 'utf8')));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { kind: 'read', file: EMPTY };
      file = null;
    }
    if (file) return { kind: 'read', file };
    await rename(path, damagedCopyPath(path)).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    return { kind: 'damaged' };
  }

  public async write(file: PreferenceOutboxFile): Promise<void> {
    if (isEmpty(file)) return rm(this.path(), { force: true });
    const root = this.root();
    await createDirectoryDurably(root, { dataRoot: root });
    await writeFileAtomically(
      join(root, PREFERENCE_OUTBOX_FILE_NAME),
      JSON.stringify(file),
      {
        encoding: 'utf8',
        mode: 0o600,
        durable: true,
        admittedWriter: ADMITTED,
      },
    );
  }
}

function diffPatch(latest: Patch, patch: Patch, unproven: boolean): Patch {
  const entries = Object.entries(patch).flatMap(
    ([key, value]): Array<[string, unknown]> => {
      if (CLIENT_LOCAL_KEYS.has(key) || isObsoleteAdvisorKey(key, value))
        return [];
      if (value !== undefined) return [[key, value]];
      return latest[key] === undefined && !unproven ? [] : [[key, null]];
    },
  );
  if (isLegacyTerminalSettingsSave(patch)) return Object.fromEntries(entries);
  const sent: Patch = {};
  for (const [key, value] of entries) {
    const stored = latest[key];
    if (key === USAGE_DATA && isRecord(value) && isRecord(stored)) {
      const flows = Object.entries(value).filter(
        ([flow, choice]) =>
          (unproven && choice === false) || !sameValue(choice, stored[flow]),
      );
      if (flows.length > 0) sent[key] = Object.fromEntries(flows);
    } else if (!sameValue(value, stored)) {
      sent[key] = value;
    }
  }
  return sent;
}

function applyPatch(document: Patch, patch: Patch): Patch {
  const next = { ...document };
  for (const [key, value] of Object.entries(patch)) {
    const stored = next[key];
    next[key] =
      key === USAGE_DATA && isRecord(value) && isRecord(stored)
        ? { ...stored, ...value }
        : value;
  }
  return next;
}

function revokedFlows(patch: Patch): string[] {
  const usage = patch[USAGE_DATA];
  return isRecord(usage)
    ? Object.keys(usage).filter((flow) => usage[flow] === false)
    : [];
}

function hasUsageDataSwitches(patch: Patch): boolean {
  if (!hasKey(patch, USAGE_DATA)) return true;
  const usage = patch[USAGE_DATA];
  return (
    isRecord(usage) &&
    Object.values(usage).every((choice) => typeof choice === 'boolean')
  );
}

function withdrawsConsent(patch: Patch): boolean {
  if (!hasKey(patch, LEGAL_CONSENT)) return false;
  const value = patch[LEGAL_CONSENT];
  return !hasAcceptedLegalConsent({
    legalConsentAcceptedAt: typeof value === 'string' ? value : undefined,
  });
}

const declinesAtOnboarding = (patch: Patch): boolean =>
  patch[DECLINED_AT_ONBOARDING] === true;

function pendingRestrictionsOf(
  file: PreferenceOutboxFile,
): HostPendingRestrictions {
  const patches = file.entries.map((entry) => entry.patch);
  return {
    revokedFlows: [
      ...new Set([...patches.flatMap(revokedFlows), ...file.revocations]),
    ],
    consentWithdrawn: patches.some(withdrawsConsent),
    declinedAtOnboarding: patches.some(declinesAtOnboarding),
  };
}

const acceptsConsent = (document: Patch): boolean => {
  const value = document[LEGAL_CONSENT];
  return hasAcceptedLegalConsent({
    legalConsentAcceptedAt: typeof value === 'string' ? value : undefined,
  });
};

const setsConsentOff = (previous: Patch, next: Patch): boolean =>
  withdrawsConsent(next) &&
  (!hasKey(previous, LEGAL_CONSENT) ||
    !sameValue(previous[LEGAL_CONSENT], next[LEGAL_CONSENT]));

function restrictionsOfChange(
  previous: Patch,
  next: Patch,
): HostPendingRestrictions {
  return {
    revokedFlows: revokedFlows(next),
    consentWithdrawn:
      (acceptsConsent(previous) && !acceptsConsent(next)) ||
      setsConsentOff(previous, next),
    declinedAtOnboarding:
      declinesAtOnboarding(next) && !declinesAtOnboarding(previous),
  };
}

const unionOf = (
  a: HostPendingRestrictions,
  b: HostPendingRestrictions,
): HostPendingRestrictions => ({
  revokedFlows: [...new Set([...a.revokedFlows, ...b.revokedFlows])],
  consentWithdrawn: a.consentWithdrawn || b.consentWithdrawn,
  declinedAtOnboarding: a.declinedAtOnboarding || b.declinedAtOnboarding,
});

function revocationPatch(revocations: readonly string[]): Patch {
  return revocations.length === 0
    ? {}
    : {
        [USAGE_DATA]: Object.fromEntries(
          revocations.map((flow) => [flow, false]),
        ),
      };
}

function withoutFlows(
  entry: PreferenceOutboxEntry,
  flows: readonly string[],
): PreferenceOutboxEntry {
  const usage = entry.patch[USAGE_DATA];
  if (!isRecord(usage)) return entry;
  const kept = Object.entries(usage).filter(([flow]) => !flows.includes(flow));
  const patch = { ...entry.patch };
  if (kept.length > 0) patch[USAGE_DATA] = Object.fromEntries(kept);
  else Reflect.deleteProperty(patch, USAGE_DATA);
  return { ...entry, patch };
}

function keptBySaveRules(patch: Patch): boolean {
  const rules = applyPreferenceSaveRules(patch);
  return !('refused' in rules) && rules.dropped.length === 0;
}

function mergeEntries(
  older: PreferenceOutboxEntry,
  newer: PreferenceOutboxEntry,
): PreferenceOutboxEntry | null {
  if (older.route !== newer.route) return null;
  const patch = applyPatch(older.patch, newer.patch);
  if (older.route === 'caller' && !keptBySaveRules(patch)) return null;
  if (withdrawsConsent(older.patch) && !withdrawsConsent(patch)) return null;
  if (declinesAtOnboarding(older.patch) && !declinesAtOnboarding(patch))
    return null;
  const base: Patch = {};
  const baseOf = (entry: PreferenceOutboxEntry, key: string): boolean => {
    if (entry.base === undefined || !hasKey(entry.base, key)) return false;
    base[key] = entry.base[key];
    return true;
  };
  for (const key of Object.keys(patch)) {
    if (hasKey(newer.patch, key) && !hasKey(newer.base ?? {}, key)) continue;
    if (hasKey(older.patch, key)) baseOf(older, key);
    else baseOf(newer, key);
  }
  return {
    route: older.route,
    patch,
    ...(Object.keys(base).length > 0 && { base }),
  };
}

const touchesAny = (
  entries: readonly PreferenceOutboxEntry[],
  entry: PreferenceOutboxEntry,
): boolean =>
  entries.some((other) =>
    Object.keys(entry.patch).some((key) => hasKey(other.patch, key)),
  );

function mergeOldestPair(
  entries: readonly PreferenceOutboxEntry[],
): PreferenceOutboxEntry[] | null {
  for (let older = 0; older < entries.length; older += 1)
    for (let newer = older + 1; newer < entries.length; newer += 1) {
      const merged = mergeEntries(entries[older], entries[newer]);
      if (merged === null) continue;
      const before = entries.slice(0, older);
      const between = entries.slice(older + 1, newer);
      const after = entries.slice(newer + 1);
      if (!touchesAny(between, entries[newer]))
        return [...before, merged, ...between, ...after];
      if (!touchesAny(between, entries[older]))
        return [...before, ...between, merged, ...after];
    }
  return null;
}

interface PreferenceOutboxQueued {
  readonly file: PreferenceOutboxFile;
  readonly queued: boolean;
}

function keepRevocations(
  file: PreferenceOutboxFile,
  revoked: readonly string[],
): PreferenceOutboxFile {
  return {
    ...file,
    revocations: [...new Set([...file.revocations, ...revoked])],
    entries: file.entries
      .map((kept) => withoutFlows(kept, revoked))
      .filter((kept) => Object.keys(kept.patch).length > 0),
  };
}

function withRestrictionsOf(
  file: PreferenceOutboxFile,
  from: PreferenceOutboxFile,
): PreferenceOutboxFile {
  const has = pendingRestrictionsOf(file);
  const kept = keepRevocations(
    file,
    pendingRestrictionsOf(from).revokedFlows.filter(
      (flow) => !has.revokedFlows.includes(flow),
    ),
  );
  let withdrawn = has.consentWithdrawn;
  let declined = has.declinedAtOnboarding;
  const added: PreferenceOutboxEntry[] = [];
  for (const entry of from.entries) {
    const patch: Patch = {};
    if (!withdrawn && withdrawsConsent(entry.patch)) {
      patch[LEGAL_CONSENT] = entry.patch[LEGAL_CONSENT];
      withdrawn = true;
    }
    if (!declined && declinesAtOnboarding(entry.patch)) {
      patch[DECLINED_AT_ONBOARDING] = true;
      declined = true;
    }
    if (Object.keys(patch).length > 0)
      added.push({ route: entry.route, patch });
  }
  return added.length === 0
    ? kept
    : { ...kept, entries: [...kept.entries, ...added] };
}

function replayBaseOf(
  route: DomainPreferencesWriteRoute,
  sent: Patch,
  read: Patch,
): Patch {
  const base: Patch = {};
  if (route !== 'internal') return base;
  for (const key of Object.keys(sent)) {
    if (key === USAGE_DATA || PROTECTED_KEYS.has(key)) continue;
    if (key === LEGAL_CONSENT && withdrawsConsent(sent)) continue;
    base[key] = read[key] ?? null;
  }
  return base;
}

function queuePreferenceSave(
  file: PreferenceOutboxFile,
  entry: PreferenceOutboxEntry,
  maxEntries: number = PREFERENCE_OUTBOX_MAX_ENTRIES,
): PreferenceOutboxQueued {
  const held = keepRevocations(file, revokedFlows(entry.patch));
  let entries: PreferenceOutboxEntry[] | null = [...held.entries, entry];
  while (entries !== null && entries.length > Math.max(1, maxEntries))
    entries = mergeOldestPair(entries);
  return entries === null
    ? { file: held, queued: false }
    : { file: { ...held, entries }, queued: true };
}

function mergeRecord(stored: Patch, was: Patch, value: Patch): Patch {
  const merged = { ...stored };
  for (const key of new Set([...Object.keys(was), ...Object.keys(value)])) {
    if (sameValue(was[key], value[key])) continue;
    if (hasKey(value, key)) merged[key] = value[key];
    else Reflect.deleteProperty(merged, key);
  }
  return merged;
}

const SHARING_AUDIENCES: readonly unknown[] = [
  'off',
  ...TELEMETRY_SHARE_SCOPES,
];

function narrowerAudience(audience: unknown, than: unknown): boolean {
  const rank = SHARING_AUDIENCES.indexOf(audience);
  return rank >= 0 && rank < SHARING_AUDIENCES.indexOf(than);
}

const sharingOf = (value: object | null): Patch => {
  const sharing: unknown =
    value === null ? undefined : Reflect.get(value, TELEMETRY_SHARING);
  return isRecord(sharing) ? sharing : {};
};

function mergeSharing(stored: Patch, was: Patch, value: Patch): Patch {
  const merged = mergeRecord(stored, was, value);
  for (const [scope, audience] of Object.entries(value))
    if (
      narrowerAudience(audience, was[scope]) &&
      narrowerAudience(stored[scope], audience)
    )
      merged[scope] = stored[scope];
  return merged;
}

function ruleId(rule: unknown): string | undefined {
  if (typeof rule !== 'object' || rule === null) return undefined;
  const id: unknown = Reflect.get(rule, 'id');
  return typeof id === 'string' ? id : undefined;
}

function isDenyRule(rule: unknown): boolean {
  return (
    typeof rule === 'object' &&
    rule !== null &&
    Reflect.get(rule, 'behavior') === 'deny'
  );
}

export function narrowedRules<R>(
  stored: readonly R[],
  queued: readonly R[],
): R[] {
  const has = (rules: readonly R[], rule: R): boolean => {
    const id = ruleId(rule);
    return id !== undefined && rules.some((other) => ruleId(other) === id);
  };
  return [
    ...stored.filter((rule) => isDenyRule(rule) || has(queued, rule)),
    ...queued.filter((rule) => isDenyRule(rule) && !has(stored, rule)),
  ];
}

const CLAUDE_MOD_ADMISSIONS = 'claudeModAdmissions';
const CLAUDE_MODS_DISABLED = 'claudeModsDisabled';
const OPENCODE_ENABLED = 'opencodeEnabled';

function isObsoleteClaudeModsEnableKey(key: string, value: unknown): boolean {
  return key === CLAUDE_MODS_DISABLED && value !== true;
}

function isAdvisorOptOut(key: string, value: unknown): boolean {
  return (
    (key === 'pipelineAdvisorEnabled' && value === false) ||
    (key === 'pipelineAdvisorAutomaticRuns' && value === 'failed')
  );
}

function isObsoleteAdvisorKey(key: string, value: unknown): boolean {
  return (
    key === 'pipelineAdvisorModel' ||
    key === 'pipelineAdvisorThinkingLevel' ||
    ((key === 'pipelineAdvisorEnabled' ||
      key === 'pipelineAdvisorAutomaticRuns') &&
      !isAdvisorOptOut(key, value))
  );
}

function isObsoleteOutboxKey(key: string, value: unknown): boolean {
  return (
    isObsoleteClaudeModsEnableKey(key, value) ||
    key === OPENCODE_ENABLED ||
    isObsoleteAdvisorKey(key, value)
  );
}

function admissionIdentity(item: unknown): string | null {
  if (!isRecord(item)) return null;
  const pluginId = item.pluginId;
  const contentDigest = item.contentDigest;
  if (typeof pluginId !== 'string' || typeof contentDigest !== 'string') {
    return null;
  }
  return `${pluginId}\0${contentDigest}`;
}

function narrowClaudeModAdmissionsReplay(
  latestValue: unknown,
  queuedValue: unknown,
): unknown[] | null {
  if (!Array.isArray(latestValue) || latestValue.length === 0) return null;
  if (!Array.isArray(queuedValue)) return null;
  const allowed = new Set<string>();
  for (const item of queuedValue) {
    const id = admissionIdentity(item);
    if (id !== null) allowed.add(id);
  }
  const narrowed = latestValue.filter((item) => {
    const id = admissionIdentity(item);
    return id !== null && allowed.has(id);
  });
  return narrowed.length < latestValue.length ? narrowed : null;
}

function stripObsoleteOutboxKeys(
  entry: PreferenceOutboxEntry,
): PreferenceOutboxEntry | null {
  const patch: Patch = {};
  let removed = false;
  for (const [key, value] of Object.entries(entry.patch)) {
    if (isObsoleteOutboxKey(key, value) || DAEMON_OWNED_KEY_SET.has(key)) {
      removed = true;
      continue;
    }
    patch[key] = value;
  }
  if (!removed) return entry;
  if (Object.keys(patch).length === 0) return null;
  if (entry.base === undefined) return { route: entry.route, patch };
  const base: Patch = {};
  for (const [key, value] of Object.entries(entry.base)) {
    if (hasKey(patch, key)) base[key] = value;
  }
  return {
    route: entry.route,
    patch,
    ...(Object.keys(base).length > 0 && { base }),
  };
}

function withDaemonOwnedRestrictions(
  file: PreferenceOutboxFile,
  restrictions: Readonly<Record<string, false>>,
): PreferenceOutboxFile {
  const next: PreferenceOutboxFile = { ...file };
  Reflect.deleteProperty(next, 'daemonOwnedRestrictions');
  return Object.keys(restrictions).length > 0
    ? { ...next, daemonOwnedRestrictions: restrictions }
    : next;
}

export type DaemonOwnedRestrictionOutcome = 'sent' | 'kept';

async function sendDaemonOwnedRestriction(
  key: string,
): Promise<DaemonOwnedRestrictionOutcome> {
  if (key !== 'cursorEnabled') return 'sent';
  const route = await import('../cursor/daemon-cursor-route');
  if (liveTransitions.has(key)) return 'kept';
  const call = route.instructCursorConnectionOnDaemon(
    'core.cursor.connection.disconnect',
    {},
  );
  const settled = call.then(
    () => undefined,
    () => undefined,
  );
  sentRestrictions.add(settled);
  void settled.finally(() => sentRestrictions.delete(settled));
  try {
    await call;
    return 'sent';
  } catch {
    return 'kept';
  }
}

const liveTransitions = new Map<string, number>();
const sentRestrictions = new Set<Promise<void>>();
const daemonOwnedRedeliveries = new Set<() => void>();
const daemonOwnedQueues = new Set<() => Readonly<Record<string, false>>>();

export function hasQueuedDaemonOwnedTurnOff(key: string): boolean {
  for (const queuedTurnOffs of daemonOwnedQueues)
    if (hasKey(queuedTurnOffs(), key)) return true;
  return false;
}

export async function beginDaemonOwnedTransition(
  key: string,
): Promise<() => void> {
  liveTransitions.set(key, (liveTransitions.get(key) ?? 0) + 1);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const left = (liveTransitions.get(key) ?? 1) - 1;
    if (left > 0) {
      liveTransitions.set(key, left);
      return;
    }
    liveTransitions.delete(key);
    for (const redeliver of daemonOwnedRedeliveries) redeliver();
  };
  try {
    await Promise.all(sentRestrictions);
  } catch {}
  return release;
}

function sanitizeLoadedOutboxFile(file: PreferenceOutboxFile): {
  readonly file: PreferenceOutboxFile;
  readonly changed: boolean;
} {
  let changed = false;
  const entries: PreferenceOutboxEntry[] = [];
  const last: Record<string, unknown> = {};
  for (const entry of file.entries) {
    for (const key of DAEMON_OWNED_KEY_SET)
      if (hasKey(entry.patch, key)) last[key] = entry.patch[key];
    const cleaned = stripObsoleteOutboxKeys(entry);
    if (cleaned !== entry) changed = true;
    if (cleaned !== null) entries.push(cleaned);
  }
  const restrictions: Record<string, false> = {
    ...file.daemonOwnedRestrictions,
  };
  for (const [key, value] of Object.entries(last)) {
    if (value === false) restrictions[key] = false;
    else Reflect.deleteProperty(restrictions, key);
  }
  if (!changed) return { file, changed: false };
  return {
    file: withDaemonOwnedRestrictions({ ...file, entries }, restrictions),
    changed: true,
  };
}

function replayPreferenceOutboxEntry(
  latest: Patch,
  entry: PreferenceOutboxEntry,
): Patch {
  const replay: Patch = {};
  for (const [key, value] of Object.entries(entry.patch)) {
    if (key === 'globalApprovalRules') {
      const stored = latest[key] ?? [];
      if (Array.isArray(stored) && Array.isArray(value))
        replay[key] = narrowedRules(stored, value);
      continue;
    }
    if (isObsoleteOutboxKey(key, value)) continue;
    if (key === CLAUDE_MOD_ADMISSIONS) {
      const narrowed = narrowClaudeModAdmissionsReplay(latest[key], value);
      if (narrowed !== null) replay[key] = narrowed;
      continue;
    }
    if (
      isAdvisorOptOut(key, value) ||
      entry.base === undefined ||
      !hasKey(entry.base, key)
    ) {
      replay[key] = value;
      continue;
    }
    const was = entry.base[key];
    const stored = latest[key] ?? null;
    if (sameValue(stored, was)) replay[key] = value;
    else if (isRecord(was) && isRecord(value) && isRecord(stored))
      replay[key] =
        key === TELEMETRY_SHARING
          ? mergeSharing(stored, was, value)
          : mergeRecord(stored, was, value);
  }
  return replay;
}

function restrictionsAlone(
  entry: PreferenceOutboxEntry,
): PreferenceOutboxEntry | null {
  const patch: Patch = { ...revocationPatch(revokedFlows(entry.patch)) };
  for (const [key, value] of Object.entries(entry.patch))
    if (isAdvisorOptOut(key, value)) patch[key] = value;
  if (withdrawsConsent(entry.patch))
    patch[LEGAL_CONSENT] = entry.patch[LEGAL_CONSENT];
  if (declinesAtOnboarding(entry.patch)) patch[DECLINED_AT_ONBOARDING] = true;
  if (Object.keys(patch).length === 0 || sameValue(patch, entry.patch))
    return null;
  const base: Patch = {};
  for (const key of Object.keys(patch))
    if (entry.base !== undefined && hasKey(entry.base, key))
      base[key] = entry.base[key];
  return {
    route: entry.route,
    patch,
    ...(Object.keys(base).length > 0 && { base }),
  };
}

function sharingNarrowingsOf(patch: Patch, acknowledged: Patch): Patch {
  const narrowed: Patch = {};
  const sharing = patch[TELEMETRY_SHARING];
  if (isRecord(sharing))
    for (const [scope, audience] of Object.entries(sharing))
      if (audience !== 'off' && narrowerAudience(audience, acknowledged[scope]))
        narrowed[scope] = acknowledged[scope];
  return narrowed;
}

function optInsOf(patch: Patch, acknowledged: Patch): string[] {
  const optIns: string[] = [];
  const usage = patch[USAGE_DATA];
  if (isRecord(usage))
    for (const [flow, choice] of Object.entries(usage))
      if (choice === true) optIns.push(`${USAGE_DATA}.${flow}`);
  if (hasKey(patch, LEGAL_CONSENT) && !withdrawsConsent(patch))
    optIns.push(LEGAL_CONSENT);
  if (hasKey(patch, SKILL_SUGGESTIONS) && patch[SKILL_SUGGESTIONS] !== false)
    optIns.push(SKILL_SUGGESTIONS);
  const suggestions = patch[SUGGESTIONS];
  if (isRecord(suggestions) && suggestions.enabled !== false)
    optIns.push(SUGGESTIONS_MASTER);
  if (patch[LEGACY_SUGGESTIONS_MASTER] === true)
    optIns.push(LEGACY_SUGGESTIONS_MASTER);
  const sharing = patch[TELEMETRY_SHARING];
  const narrowed = sharingNarrowingsOf(patch, acknowledged);
  if (isRecord(sharing))
    for (const [scope, audience] of Object.entries(sharing))
      if (audience !== 'off' && !hasKey(narrowed, scope))
        optIns.push(`${TELEMETRY_SHARING}.${scope}`);
  const catalog = patch[CATALOG_SYNC];
  if (hasKey(patch, CATALOG_SYNC) && catalog !== 'off' && catalog !== null)
    optIns.push(CATALOG_SYNC);
  return optIns;
}

const RECORDS_WITH_OPT_INS: ReadonlySet<string> = new Set([
  SUGGESTIONS,
  TELEMETRY_SHARING,
]);

function withoutOptIns(
  entry: PreferenceOutboxEntry,
  acknowledged: Patch,
): PreferenceOutboxEntry | null {
  const optIns = optInsOf(entry.patch, acknowledged);
  const narrowed = sharingNarrowingsOf(entry.patch, acknowledged);
  if (optIns.length === 0 && Object.keys(narrowed).length === 0) return entry;
  const patch: Patch = {};
  const base: Patch = {};
  for (const [key, value] of Object.entries(entry.patch)) {
    if (key === USAGE_DATA && isRecord(value)) {
      const flows = Object.entries(value).filter(
        ([, choice]) => choice !== true,
      );
      if (flows.length > 0) patch[key] = Object.fromEntries(flows);
    } else if (RECORDS_WITH_OPT_INS.has(key) && isRecord(value)) {
      patch[key] = value;
      const kept: Patch = key === TELEMETRY_SHARING ? { ...narrowed } : {};
      for (const optIn of optIns) {
        const field = optIn.slice(key.length + 1);
        if (optIn.startsWith(`${key}.`) && hasKey(value, field))
          kept[field] = value[field];
      }
      if (Object.keys(kept).length > 0) base[key] = kept;
    } else if (!optIns.includes(key)) patch[key] = value;
  }
  if (Object.keys(patch).length === 0) return null;
  for (const key of Object.keys(patch))
    if (
      !hasKey(base, key) &&
      entry.base !== undefined &&
      hasKey(entry.base, key)
    )
      base[key] = entry.base[key];
  return {
    route: entry.route,
    patch,
    ...(Object.keys(base).length > 0 && { base }),
  };
}

export type PreferencesProjection =
  | {
      readonly kind: 'read';
      readonly source: 'primary' | 'lastGood';
      readonly preferences: Patch;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly denied: readonly string[] };

const provenOnDisk = (projection: PreferencesProjection): boolean =>
  projection.kind === 'missing' ||
  (projection.kind === 'read' && projection.source === 'primary');

async function readEnvelope(
  path: string,
  signal?: AbortSignal,
): Promise<Patch | 'missing' | 'unreadable'> {
  signal?.throwIfAborted();
  try {
    const raw = await readFile(path, {
      encoding: 'utf8',
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    const record = readPreferencesEnvelopeRecord(parseJson(raw));
    return record ?? 'unreadable';
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw error;
    }
    return errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

export interface PreferencesProjectionPaths {
  readonly document: string;
  readonly lastGood: string;
  readonly usageDataDenials: string;
}

export async function readPreferencesProjection(
  paths: PreferencesProjectionPaths,
  usageDataKeys: readonly string[],
  signal?: AbortSignal,
): Promise<PreferencesProjection> {
  signal?.throwIfAborted();
  let denied: readonly string[];
  try {
    const journal: unknown = JSON.parse(
      await readFile(paths.usageDataDenials, {
        encoding: 'utf8',
        ...(signal ? { signal } : {}),
      }),
    );
    denied =
      isStringArray(journal) &&
      journal.every((flow) => usageDataKeys.includes(flow))
        ? journal
        : usageDataKeys;
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw error;
    }
    denied = errorCode(error) === 'ENOENT' ? [] : usageDataKeys;
  }
  const revoked = revocationPatch(denied);
  const primary = await readEnvelope(paths.document, signal);
  if (typeof primary !== 'string')
    return {
      kind: 'read',
      source: 'primary',
      preferences: applyPatch(primary, revoked),
    };
  const lastGood = await readEnvelope(paths.lastGood, signal);
  if (typeof lastGood !== 'string')
    return {
      kind: 'read',
      source: 'lastGood',
      preferences: applyPatch(lastGood, revoked),
    };
  return primary === 'missing' && lastGood === 'missing' && denied.length === 0
    ? { kind: 'missing' }
    : { kind: 'unreadable', denied };
}

function isPreferencesDaemonUnavailable(error: unknown): boolean {
  return (
    !(error instanceof CanopyOutcomeUnknownError) &&
    toCanopyClientError(error).payload.kind === 'unavailable'
  );
}

export function warnThroughDaemonHealth(
  health: Pick<ElectronDaemonHealth, 'noteFallback'>,
): (cause?: unknown) => void {
  return (cause) => {
    if (isReachedDaemonPreferencesRefusal(cause)) return;
    health.noteFallback('preferences', 'host_unavailable');
  };
}

export interface PreferenceOutboxClientSeam<T extends object> {
  readonly hooks: DaemonPreferencesHooks<T>;
  readonly applyForeignCommit?: (
    commit: DaemonForeignCommit<T>,
  ) => Promise<void>;
  readonly onWritesOpened?: () => void;
  readonly onSnapshotChanged?: () => void;
  readonly beforeDiscoveredServed?: (previous: T, next: T) => void;
}

export interface PreferenceOutboxPortOptions<T extends object> {
  readonly createClient: (
    seam: PreferenceOutboxClientSeam<T>,
  ) => DaemonPreferencesClient<T>;
  readonly hooks?: DaemonPreferencesHooks<T>;
  readonly applyForeignCommit?: (
    commit: DaemonForeignCommit<T>,
  ) => Promise<void>;
  readonly codec: Pick<
    PreferencesCodec<T>,
    'defaults' | 'normalize' | 'project'
  >;
  readonly store: PreferenceOutboxStore;
  readonly readProjection: (
    signal?: AbortSignal,
  ) => Promise<PreferencesProjection>;
  readonly usageDataKeys: readonly string[];
  readonly denyUsageData?: (flows: readonly string[]) => void;
  readonly withdrawUsageDataConsent?: () => void;
  readonly warn: (cause?: unknown) => void;
  readonly onHeldChanged?: (held: boolean) => void;
  readonly onReconnect?: (listener: () => void) => () => void;
  readonly onHostAuthorityChanged?: () => void;
  readonly onServedChanged?: () => void;
  readonly beforeDiscoveredServed?: (previous: T, next: T) => void;
  readonly beforeBaseChanges?: (previous: T, next: T) => void;
  readonly maxEntries?: number;
  readonly log: { error(message: string, error?: unknown): void };
}

export interface PreferenceOutboxPort<
  T extends object,
> extends DaemonPreferencesClient<T> {
  drain(): Promise<void>;
  pending(): number;
  hostAuthority(): HostAuthority<T> | null;
  migrateNotificationOffer(): Promise<T>;
  projectReadOnly(signal?: AbortSignal): Promise<{
    readonly base: T;
    readonly projected: T;
  }>;
}

const isRefusedByDaemon = (error: unknown): boolean =>
  !(error instanceof CanopyOutcomeUnknownError) &&
  toCanopyClientError(error).payload.kind === 'invalid_argument';

const refusedBySaveRules = (key: string): CanopyClientError =>
  new CanopyClientError({
    kind: 'invalid_argument',
    code: 'core.config.protectedKey',
    message: `${key} has its own owner and can't be saved here.`,
    retry: { kind: 'never' },
  });

const malformedUsageData = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'invalid_argument',
    message: 'Usage data choices must each be on or off.',
    retry: { kind: 'never' },
  });

const outboxFull = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'resource_exhausted',
    message:
      "Couldn't save this preference. Too many changes are already waiting for the background service.",
    retry: { kind: 'after_refresh', resource: 'core.config.document' },
  });

export class PreferenceOutboxConditionalSaveUnsentError extends Error {
  readonly code = 'PREFERENCES_CONDITIONAL_SAVE_UNSENT';
  get payload(): CanopyErrorPayload {
    return {
      kind: 'unavailable',
      code: 'core.config.conditionalSaveUnsent',
      message: this.message,
      retry: { kind: 'never' },
      details: { effects: 'none' },
    };
  }
  readonly unavailableCause: unknown;
  constructor(options: { cause?: unknown } = {}) {
    super("Couldn't save preferences. Refresh them before trying again.");
    this.unavailableCause = options.cause;
  }
}

class PreferenceOutboxRecoveryRequiredError extends Error {
  readonly code = 'PREFERENCES_RECOVERY_REQUIRED';
  constructor() {
    super('Preferences could not be read. Changes were not saved.');
  }
}

export function createPreferenceOutboxPort<T extends object>(
  options: PreferenceOutboxPortOptions<T>,
): PreferenceOutboxPort<T> {
  const { codec, store, hooks = {}, log } = options;
  const maxEntries = options.maxEntries ?? PREFERENCE_OUTBOX_MAX_ENTRIES;
  const noop = (): void => undefined;

  const release = store.claim();

  let state: PreferenceOutboxFile = EMPTY;
  let stateLoadedPath: string | null = null;
  let tentativeRollbackState: PreferenceOutboxFile | null = null;
  const overlayCommitted = (value: T): T => {
    const committed = tentativeRollbackState ?? state;
    return committed.entries.length > 0 ? overlayWith(committed, value) : value;
  };
  let sending: HostPendingRestrictions | null = null;
  let attempting: HostPendingRestrictions | null = null;
  let loading: Promise<void> | null = null;
  let draining = false;
  let unavailableCause: unknown;
  const isUnavailable = (error: unknown): boolean => {
    if (!isPreferencesDaemonUnavailable(error)) return false;
    unavailableCause = error;
    return true;
  };
  const warn = (): void => options.warn(unavailableCause);
  const notify = (): void => {
    try {
      options.onHostAuthorityChanged?.();
    } catch (error) {
      log.error('The preferences host settings could not be updated.', error);
    }
  };

  const queued = (): boolean =>
    state.revocations.length > 0 || state.entries.length > 0;
  const restricting = (): boolean =>
    Object.keys(state.daemonOwnedRestrictions ?? {}).length > 0;
  function setState(next: PreferenceOutboxFile): void {
    const held = queued();
    state = next;
    stateLoadedPath = store.currentPath();
    if (queued() === held) return;
    try {
      options.onHeldChanged?.(!held);
    } catch (error) {
      log.error('The held settings notice could not be updated.', error);
    }
  }
  const queuesUsageData = (): boolean =>
    state.revocations.length > 0 ||
    state.entries.some((entry) => hasKey(entry.patch, USAGE_DATA));

  const normalize = (record: Patch): T => codec.normalize(record, 'persisted');

  function overlayWith(file: PreferenceOutboxFile, value: T): T {
    if (isEmpty(file)) return value;
    let record = applyPatch(recordOf(value), revocationPatch(file.revocations));
    for (const entry of file.entries)
      record = applyPatch(record, replayPreferenceOutboxEntry(record, entry));
    if (file.daemonOwnedRestrictions)
      record = applyPatch(record, { ...file.daemonOwnedRestrictions });
    return normalize(record);
  }
  const overlay = (value: T): T => overlayWith(state, value);

  function overlayCommit(
    commit: DaemonForeignCommit<T>,
  ): DaemonForeignCommit<T> | null {
    if (!queued()) return commit;
    const previous = overlay(commit.previous);
    const next = overlay(commit.next);
    const changedKeys = new Set(
      [...commit.changedKeys].filter(
        (key) => !sameValue(Reflect.get(previous, key), Reflect.get(next, key)),
      ),
    );
    return changedKeys.size === 0 && commit.claudeModEffect === undefined
      ? null
      : { ...commit, previous, next, changedKeys };
  }

  const applyForeignCommit = options.applyForeignCommit;
  const createClient = (
    seam: PreferenceOutboxClientSeam<T>,
  ): DaemonPreferencesClient<T> => {
    try {
      return options.createClient(seam);
    } catch (error) {
      release();
      throw error;
    }
  };
  const client = createClient({
    hooks: {
      ...hooks,
      beforeSave: async (change, sent) => {
        const restricts =
          sent === undefined
            ? restrictionsOfChange(
                recordOf(change.previous),
                recordOf(change.next),
              )
            : {
                revokedFlows: revokedFlows(sent),
                consentWithdrawn: withdrawsConsent(sent),
                declinedAtOnboarding: declinesAtOnboarding(sent),
              };
        sending = sending === null ? restricts : unionOf(sending, restricts);
        if (!draining)
          attempting =
            attempting === null ? restricts : unionOf(attempting, restricts);
        if (restricts.consentWithdrawn) options.withdrawUsageDataConsent?.();
        await hooks.beforeSave?.(change, sent);
      },
      onSaveDurable: (change) => {
        if (!draining) hooks.onSaveDurable?.(change);
      },
      afterSave: async (change) => {
        if (!draining) await hooks.afterSave?.(change);
      },
      onCommitted: (next) => {
        if (!draining) hooks.onCommitted?.(next);
      },
    },
    ...(applyForeignCommit !== undefined && {
      applyForeignCommit: (commit: DaemonForeignCommit<T>): Promise<void> => {
        const seen = overlayCommit(commit);
        return seen === null
          ? Promise.resolve()
          : applyForeignCommit({
              ...seen,
              confirmsAuthority: () =>
                !queued() && seen.confirmsAuthority?.() !== false,
              latest: () => overlay(commit.latest?.() ?? commit.next),
            });
      },
    }),
    onWritesOpened: () => void drain(),
    onSnapshotChanged: () => {
      const acknowledged = client.acknowledged();
      if (client.isLive() && acknowledged !== null)
        daemonAnswered(acknowledged);
      notify();
    },
    ...(options.beforeDiscoveredServed !== undefined && {
      beforeDiscoveredServed: (previous: T, next: T): void => {
        options.beforeDiscoveredServed?.(
          overlayCommitted(previous),
          overlayCommitted(next),
        );
      },
    }),
  });

  let tail: Promise<void> = Promise.resolve();
  function serial<R>(task: () => Promise<R>): Promise<R> {
    const run = tail.then(task).finally(() => {
      sending = null;
      attempting = null;
      notify();
    });
    tail = run.then(noop, noop);
    return run;
  }

  async function settled(): Promise<void> {
    for (let seen = tail; ; seen = tail) {
      await seen;
      if (seen === tail) return;
    }
  }

  type Base =
    | { readonly source: 'daemon'; readonly value: T }
    | { readonly source: 'disk'; readonly projection: PreferencesProjection };

  let daemonRead = false;
  let diskProof: 'proven' | 'unproven' | null = null;
  let lastDisk: T | null = null;
  let lastDiskRead: Base | null = null;
  let daemonAnswers = 0;
  let diskReads = 0;
  let diskShown = 0;

  function daemonAnswered(value: T): boolean {
    daemonAnswers += 1;
    daemonRead = true;
    diskProof = null;
    const disk = lastDisk;
    lastDisk = null;
    lastDiskRead = null;
    if (disk === null) return false;
    options.beforeBaseChanges?.(
      overlayCommitted(disk),
      overlayCommitted(value),
    );
    return true;
  }

  async function readDaemon(
    readPersisted: () => Promise<T> = () => client.read('persisted'),
  ): Promise<T> {
    const value = await readPersisted();
    if (daemonAnswered(value)) notify();
    return value;
  }

  async function readBase(readPersisted?: () => Promise<T>): Promise<Base> {
    for (let overtaken = 0; ; overtaken += 1) {
      try {
        return { source: 'daemon', value: await readDaemon(readPersisted) };
      } catch (error) {
        if (!isUnavailable(error) || overtaken >= 2) throw error;
      }
      warn();
      const answers = daemonAnswers;
      const generation = (diskReads += 1);
      const projection = await options.readProjection();
      if (answers !== daemonAnswers) continue;
      const base: Base = { source: 'disk', projection };
      if (generation < diskShown) return lastDiskRead ?? base;
      diskShown = generation;
      diskProof = provenOnDisk(projection) ? 'proven' : 'unproven';
      const served = lastDisk ?? client.acknowledged();
      const nextBase = baseValue(base);
      if (served !== null)
        options.beforeBaseChanges?.(
          overlayCommitted(served),
          overlayCommitted(nextBase),
        );
      lastDisk = nextBase;
      lastDiskRead = base;
      notify();
      return base;
    }
  }

  function baseValue(base: Base): T {
    if (base.source === 'daemon') return base.value;
    const { projection } = base;
    if (projection.kind === 'read') return normalize(projection.preferences);
    if (projection.kind === 'missing') return codec.defaults;
    return normalize(
      applyPatch(recordOf(codec.defaults), revocationPatch(projection.denied)),
    );
  }

  async function load(): Promise<void> {
    const read = await store.read();
    if (read.kind === 'read') {
      const sanitized = sanitizeLoadedOutboxFile(read.file);
      setState(sanitized.file);
      if (sanitized.changed) {
        await store.write(sanitized.file).catch((error: unknown) => {
          log.error(
            'The sanitized preference outbox could not be saved.',
            error,
          );
        });
      }
    } else {
      setState({ ...EMPTY, revocations: options.usageDataKeys });
      await store.write(state).catch((error: unknown) => {
        log.error('The preference outbox could not be replaced.', error);
      });
    }
    if (!queued()) return;
    const pending = pendingRestrictionsOf(state);
    if (pending.revokedFlows.length > 0)
      options.denyUsageData?.(pending.revokedFlows);
    if (pending.consentWithdrawn) options.withdrawUsageDataConsent?.();
    const value = baseValue(await readBase());
    hooks.onSaveOutcomeUnknown?.({ previous: value, next: overlay(value) });
  }

  function loaded(): Promise<void> {
    loading ??= load().catch((error: unknown) => {
      loading = null;
      throw error;
    });
    return loading;
  }

  async function persist(next: PreferenceOutboxFile): Promise<void> {
    setState(next);
    await store.write(next).catch((writeError: unknown) => {
      log.error('The preference outbox could not be written.', writeError);
    });
  }

  async function requeueLost(
    entry: PreferenceOutboxEntry,
    rest: readonly PreferenceOutboxEntry[],
  ): Promise<void> {
    const acknowledged = sharingOf(client.acknowledged());
    const dropped = optInsOf(entry.patch, acknowledged);
    if (dropped.length > 0)
      log.error(
        "A preferences save's reply was lost: its opt-ins are not sent again.",
        { dropped },
      );
    const kept = withoutOptIns(entry, acknowledged);
    const previousState = state;
    const nextState: PreferenceOutboxFile = {
      ...state,
      entries: kept === null ? [...rest] : [kept, ...rest],
    };
    tentativeRollbackState = previousState;
    try {
      await persist(nextState);
    } finally {
      tentativeRollbackState = null;
    }
    const base = lastDisk ?? client.acknowledged();
    if (base !== null) {
      options.beforeBaseChanges?.(
        overlayWith(previousState, base),
        overlayWith(nextState, base),
      );
    }
    if (dropped.length === 0) return;
    try {
      options.onServedChanged?.();
    } catch (error) {
      log.error('The preferences change notice could not be sent.', error);
    }
  }

  let delivering: Promise<void> | undefined;
  let portDisposed = false;
  let deliverAgain = false;
  function deliverDaemonOwnedRestrictions(): void {
    if (portDisposed) return;
    if (delivering !== undefined) {
      deliverAgain = true;
      return;
    }
    if (!restricting()) return;
    const run = (async (): Promise<void> => {
      for (const key of Object.keys(state.daemonOwnedRestrictions ?? {})) {
        let outcome: DaemonOwnedRestrictionOutcome;
        try {
          outcome = await sendDaemonOwnedRestriction(key);
        } catch (error) {
          log.error('A queued turn-off could not be sent to its owner.', error);
          continue;
        }
        if (outcome !== 'sent' || portDisposed) continue;
        await serial(async () => {
          if (portDisposed) return;
          if (!hasKey(state.daemonOwnedRestrictions ?? {}, key)) return;
          const left: Record<string, false> = {
            ...state.daemonOwnedRestrictions,
          };
          Reflect.deleteProperty(left, key);
          await persist(withDaemonOwnedRestrictions(state, left));
        });
      }
    })()
      .catch((error: unknown) =>
        log.error('A queued turn-off could not be delivered.', error),
      )
      .finally(() => {
        if (delivering === run) delivering = undefined;
        if (deliverAgain) {
          deliverAgain = false;
          if (!portDisposed) deliverDaemonOwnedRestrictions();
        }
      });
    delivering = run;
  }

  let needsConfirmation = false;
  async function confirmAfterLostReply(): Promise<T> {
    const next = await readDaemon(() =>
      client.runSerialized(async (_read, current, adopt) => {
        await adopt({ readOnly: true });
        return current();
      }),
    );
    needsConfirmation = false;
    return next;
  }

  async function drainNow(): Promise<void> {
    if (!queued() && !restricting()) return;
    let before: T;
    try {
      before = await readDaemon();
    } catch (error) {
      if (!isUnavailable(error))
        log.error('Queued preference saves could not be sent.', error);
      return;
    }
    const shown = overlay(before);
    deliverDaemonOwnedRestrictions();
    const replay = (patch: (latest: Patch) => Patch): PreferencesUpdater<T> => {
      return (latest) => {
        const record = recordOf(latest);
        const keys = patch(record);
        if (!hasUsageDataSwitches(keys)) throw malformedUsageData();
        const next = normalize(applyPatch(record, keys));
        const sent: Partial<T> = { ...next };
        for (const key of Object.keys(next))
          if (!hasKey(keys, key)) Reflect.deleteProperty(sent, key);
        for (const key of Object.keys(keys))
          if (!hasKey(next, key)) Reflect.set(sent, key, undefined);
        return sent;
      };
    };
    const send = (
      entry: PreferenceOutboxEntry,
      patchOf: (latest: Patch) => Patch,
    ): Promise<unknown> =>
      client.update(replay(patchOf), undefined, { route: entry.route });
    let sent = false;
    draining = true;
    try {
      if (state.revocations.length > 0) {
        const revocations = revocationPatch(state.revocations);
        await send(
          { route: 'internal', patch: revocations },
          () => revocations,
        );
        await persist({ ...state, revocations: [] });
        sent = true;
      }
      while (state.entries.length > 0) {
        const [entry, ...rest] = state.entries;
        let next = rest;
        try {
          await send(entry, (latest) =>
            replayPreferenceOutboxEntry(latest, entry),
          );
        } catch (error) {
          if (error instanceof CanopyOutcomeUnknownError) {
            await requeueLost(entry, rest);
            if (!queued()) {
              sent = false;
              needsConfirmation = true;
              await confirmAfterLostReply();
              sent = true;
            }
            throw error;
          }
          if (!isRefusedByDaemon(error)) throw error;
          log.error('The daemon refused a queued preference save.', error);
          const restriction = restrictionsAlone(entry);
          if (restriction !== null) next = [restriction, ...rest];
        }
        await persist({ ...state, entries: next });
        sent = true;
      }
    } catch (error) {
      if (!isUnavailable(error))
        log.error('Queued preference saves could not be sent.', error);
    } finally {
      draining = false;
    }
    if (!sent) return;
    const after = await readDaemon().catch(
      () => client.acknowledged() ?? before,
    );
    if (!queued()) {
      needsConfirmation = false;
      hooks.onSaveDurable?.({ previous: before, next: after });
    }
    const change = { previous: shown, next: overlay(after) };
    options.beforeBaseChanges?.(change.previous, change.next);
    await hooks.afterSave?.(change);
    hooks.onCommitted?.(change.next);
  }

  async function enqueue(
    updater: PreferencesUpdater<T>,
    onCommitted: ((committed: T) => void) | undefined,
    updateOptions: DomainPreferencesUpdateOptions,
  ): Promise<PortPreferencesChange<T>> {
    const read = await readBase();
    const stored = baseValue(read);
    const previous = overlay(stored);
    const refuse =
      read.source === 'disk'
        ? read.projection.kind === 'unreadable'
        : client.isRecoveryLatched() && !client.holdsSaves();
    const proven =
      read.source === 'disk'
        ? provenOnDisk(read.projection)
        : !client.isRecoveryLatched();
    const patch = await updater(previous);
    if (patch === null) {
      if (
        !proven &&
        updateOptions.isClientOnly?.() === true &&
        (!refuse || read.source === 'disk')
      )
        return { previous, next: previous, unread: true };
      if (!refuse) return { previous, next: previous };
      throw new PreferenceOutboxRecoveryRequiredError();
    }
    const document = recordOf(previous);
    const { route } = updateOptions;
    let sent = diffPatch(document, recordOf(patch), !proven);
    if (Object.keys(sent).length > 0) ConfigDocumentPatchSchema.parse(sent);
    if (!hasUsageDataSwitches(sent)) throw malformedUsageData();
    if (route === 'caller') {
      const rules = applyPreferenceSaveRules(sent);
      if ('refused' in rules) throw refusedBySaveRules(rules.refused);
      sent = rules.patch;
    }
    const revoked = revokedFlows(sent);
    if (refuse) {
      if (revoked.length > 0) {
        options.denyUsageData?.(revoked);
        await persist(keepRevocations(state, revoked));
        warn();
      }
      throw new PreferenceOutboxRecoveryRequiredError();
    }
    if (Object.keys(sent).length === 0) {
      const change = { previous, next: previous };
      await hooks.afterSave?.(change);
      hooks.onCommitted?.(previous);
      onCommitted?.(previous);
      return change;
    }
    const rules = sent.globalApprovalRules;
    const existing = document.globalApprovalRules ?? [];
    if (
      Array.isArray(rules) &&
      (!Array.isArray(existing) ||
        !sameValue(narrowedRules(existing, rules), rules))
    )
      throw new PreferenceOutboxConditionalSaveUnsentError();
    const base = replayBaseOf(route, sent, document);
    if (revoked.length > 0) options.denyUsageData?.(revoked);
    const entry = {
      route,
      patch: sent,
      ...(Object.keys(base).length > 0 && { base }),
    };
    const result = queuePreferenceSave(state, entry, maxEntries);
    const change = { previous, next: overlayWith(result.file, stored) };
    const held = state;
    tentativeRollbackState = held;
    setState(result.file);
    if (pendingRestrictionsOf(result.file).consentWithdrawn)
      options.withdrawUsageDataConsent?.();
    try {
      await hooks.beforeSave?.(change);
      await store.write(result.file);
    } catch (error) {
      tentativeRollbackState = null;
      const rolledBack = withRestrictionsOf(held, result.file);
      setState(rolledBack);
      const currentBase = client.acknowledged() ?? lastDisk ?? stored;
      options.beforeBaseChanges?.(
        overlayWith(held, currentBase),
        overlayWith(rolledBack, currentBase),
      );
      throw error;
    }
    tentativeRollbackState = null;
    warn();
    if (!result.queued) throw outboxFull();
    hooks.onSaveOutcomeUnknown?.(change);
    const currentBase = client.acknowledged() ?? lastDisk ?? stored;
    options.beforeBaseChanges?.(
      overlayWith(held, currentBase),
      overlayWith(result.file, currentBase),
    );
    await hooks.afterSave?.(change);
    hooks.onCommitted?.(change.next);
    onCommitted?.(change.next);
    return change;
  }

  async function readAfterWrites(): Promise<Base> {
    await settled();
    await loaded();
    return readBase();
  }

  function latched(): boolean {
    if (!daemonRead) return diskProof !== 'proven';
    return (
      client.isRecoveryLatched() ||
      (!client.isLive() && diskProof === 'unproven')
    );
  }

  function hostAuthority(): HostAuthority<T> | null {
    const acknowledged = client.acknowledged();
    const base = lastDisk ?? acknowledged;
    if (base === null) return null;
    return {
      kind: latched() ? 'unconfirmed' : 'confirmed',
      served: overlay(base),
      acknowledged: [acknowledged, lastDisk].filter(
        (value): value is T => value !== null,
      ),
      pending:
        sending === null
          ? pendingRestrictionsOf(state)
          : unionOf(pendingRestrictionsOf(state), sending),
    };
  }

  const drain = (): Promise<void> =>
    serial(async () => {
      unavailableCause = undefined;
      await loaded();
      if (queued()) return drainNow();
      if (restricting()) deliverDaemonOwnedRestrictions();
      if (needsConfirmation) {
        const next = await confirmAfterLostReply();
        hooks.onSaveDurable?.({ previous: next, next });
        return;
      }
      await readDaemon().catch(noop);
    }).catch((error: unknown) =>
      log.error('Queued preference saves could not be sent.', error),
    );

  const unsubscribe = options.onReconnect?.(() => void drain()) ?? noop;
  const supersede = (key: string): Promise<void> =>
    serial(async () => {
      await loaded();
      if (!hasKey(state.daemonOwnedRestrictions ?? {}, key)) return;
      const left: Record<string, false> = { ...state.daemonOwnedRestrictions };
      Reflect.deleteProperty(left, key);
      await persist(withDaemonOwnedRestrictions(state, left));
    }).catch((error: unknown) =>
      log.error('A queued turn-off could not be dropped.', error),
    );
  daemonOwnedSupersessions.add(supersede);
  const redeliver = (): void => deliverDaemonOwnedRestrictions();
  daemonOwnedRedeliveries.add(redeliver);
  const queuedTurnOffs = (): Readonly<Record<string, false>> =>
    state.daemonOwnedRestrictions ?? {};
  daemonOwnedQueues.add(queuedTurnOffs);

  async function requeueDirect(
    raw: Patch,
    sentFrom: Patch,
    route: DomainPreferencesWriteRoute,
  ): Promise<void> {
    if (
      revokedFlows(raw).length === 0 &&
      !withdrawsConsent(raw) &&
      !declinesAtOnboarding(raw)
    )
      return;
    const rules = route === 'caller' ? applyPreferenceSaveRules(raw) : null;
    const sent = rules === null || 'refused' in rules ? raw : rules.patch;
    const base = replayBaseOf(route, sent, sentFrom);
    const entry: PreferenceOutboxEntry = {
      route,
      patch: sent,
      ...(Object.keys(base).length > 0 && { base }),
    };
    await requeueLost(entry, state.entries);
  }

  async function readAuthorityFromBase(
    base: Base,
    readOptions: { includeServed?: boolean },
    readClientAuthority: (options?: {
      includeServed?: boolean;
    }) => Promise<PreferencesAuthorityRead<T>>,
  ): Promise<PreferencesAuthorityRead<T>> {
    if (base.source === 'daemon') {
      const read = await readClientAuthority(readOptions);
      if (!queued()) return read;
      const served = codec.project(overlay(base.value));
      if (read.authority === 'unreadable')
        return read.served === undefined ? read : { ...read, served };
      return { ...read, preferences: served, authority: 'ok' };
    }
    const { projection } = base;
    if (projection.kind === 'missing' && !queued())
      return { preferences: codec.defaults, authority: 'absent' };
    const served = codec.project(overlay(baseValue(base)));
    if (
      projection.kind === 'missing' ||
      (projection.kind === 'read' && projection.source === 'primary')
    )
      return { preferences: served, authority: 'ok' };
    const unreadable: PreferencesAuthorityRead<T> = {
      preferences: codec.defaults,
      authority: 'unreadable',
    };
    return readOptions.includeServed === true
      ? { ...unreadable, served }
      : unreadable;
  }

  return {
    update: (updater, onCommitted, updateOptions) =>
      serial(async () => {
        unavailableCause = undefined;
        await loaded();
        await drainNow();
        const conditional =
          updateOptions.conditional === true ||
          updateOptions.expectedEnablement !== undefined;
        if (!queued()) {
          let sentFrom: Patch = {};
          try {
            return await client.update(
              (latest) => {
                sentFrom = recordOf(latest);
                return updater(latest);
              },
              onCommitted,
              updateOptions,
            );
          } catch (error) {
            if (conditional) {
              const own = attempting;
              if (own !== null) {
                const restrictions: Patch = {
                  ...revocationPatch(own.revokedFlows),
                  ...(own.consentWithdrawn && { [LEGAL_CONSENT]: null }),
                  ...(own.declinedAtOnboarding && {
                    [DECLINED_AT_ONBOARDING]: true,
                  }),
                };
                if (Object.keys(restrictions).length > 0)
                  await persist(
                    withRestrictionsOf(state, {
                      ...EMPTY,
                      entries: [{ route: 'internal', patch: restrictions }],
                    }),
                  );
              }
              if (isUnavailable(error))
                throw new PreferenceOutboxConditionalSaveUnsentError({
                  cause: error,
                });
              throw error;
            }
            if (error instanceof DaemonPreferencesSendInDoubtError)
              await requeueDirect(error.sent, sentFrom, updateOptions.route);
            if (!isUnavailable(error)) throw error;
          }
        }
        if (conditional) throw new PreferenceOutboxConditionalSaveUnsentError();
        return enqueue(updater, onCommitted, updateOptions);
      }),
    runSerialized: (operation) =>
      serial(() =>
        client.runSerialized(
          (
            readClientAuthorityDirect,
            readPersistedDirect,
            adoptCommittedDirect,
          ) =>
            operation(
              async (readOptions = {}) => {
                await loaded();
                return readAuthorityFromBase(
                  await readBase(readPersistedDirect),
                  readOptions,
                  readClientAuthorityDirect,
                );
              },
              async () => {
                await loaded();
                return overlay(baseValue(await readBase(readPersistedDirect)));
              },
              async (adoptOptions) =>
                (await adoptCommittedDirect(adoptOptions)) && !queued(),
            ),
        ),
      ),
    read: async (view) => {
      const value = overlay(baseValue(await readAfterWrites()));
      return view === 'runtime' ? codec.project(value) : value;
    },
    readAuthority: async (readOptions = {}) =>
      readAuthorityFromBase(await readAfterWrites(), readOptions, (opts) =>
        client.readAuthority(opts),
      ),
    hasPersistedState: async () => {
      const base = await readAfterWrites();
      if (queued()) return true;
      return base.source === 'daemon'
        ? client.hasPersistedState()
        : base.projection.kind !== 'missing';
    },
    readStoredPayload: () => client.readStoredPayload(),
    stampGeneration: (isStopped) => client.stampGeneration(isStopped),
    flush: async () => {
      await settled();
      await client.flush();
    },
    idle: async () => {
      await settled();
      await client.idle();
    },
    refresh: async () => {
      await settled();
      await client.refresh?.();
      const ack = client.acknowledged();
      if (ack !== null) {
        if (daemonAnswered(ack)) notify();
      } else {
        lastDisk = null;
        lastDiskRead = null;
      }
    },
    isRecoveryLatched: latched,
    holdsSaves: () => client.holdsSaves(),
    isLive: () => client.isLive(),
    acknowledged: () => client.acknowledged(),
    peekLoadError: () => client.peekLoadError(),
    acknowledgeLoadError: () => client.acknowledgeLoadError(),
    migrationTimestamp: () => client.migrationTimestamp(),
    resetForTests: () => {
      client.resetForTests();
      setState(EMPTY);
      stateLoadedPath = null;
      sending = null;
      attempting = null;
      loading = null;
      daemonRead = false;
      diskProof = null;
      lastDisk = null;
      lastDiskRead = null;
      daemonAnswers = 0;
      diskReads = 0;
      diskShown = 0;
    },
    readLegacyClientLocal: async () => {
      const base = await readAfterWrites();
      if (base.source === 'daemon' || daemonRead)
        return client.readLegacyClientLocal();
      const { projection } = base;
      if (projection.kind === 'missing') return { kind: 'missing' };
      if (projection.kind === 'unreadable')
        return { kind: 'pending', served: {} };
      const values = pickStoredKeys(
        projection.preferences,
        CLIENT_LOCAL_PREFERENCE_KEYS,
      );
      return projection.source === 'primary'
        ? { kind: 'read', values }
        : { kind: 'pending', served: values };
    },
    readStoredProductAnalyticsChoice: async () => {
      await settled();
      try {
        await loaded();
      } catch {
        return 'unconfirmed';
      }
      return queuesUsageData()
        ? 'unconfirmed'
        : client.readStoredProductAnalyticsChoice();
    },
    hasPendingOverlay: async () => {
      await settled();
      try {
        await loaded();
      } catch {
        return true;
      }
      return queued();
    },
    projectReadOnly: async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const targetPath = store.currentPath();
      const [projection, file] = await Promise.all([
        options.readProjection(signal),
        stateLoadedPath === targetPath
          ? Promise.resolve(state)
          : store.readReadOnly(signal),
      ]);
      signal?.throwIfAborted();
      const base = baseValue({ source: 'disk', projection });
      const projected = overlayWith(file, base);
      return {
        base: codec.project(base),
        projected: codec.project(projected),
      };
    },
    isDaemonOwned: () => true,
    migrateNotificationOffer: () =>
      serial(async () => {
        unavailableCause = undefined;
        await loaded();
        await drainNow();
        if (queued()) {
          return overlay(baseValue(await readBase()));
        }
        if (!client.migrateNotificationOffer) {
          throw new Error(
            'Daemon preferences client is missing migrateNotificationOffer.',
          );
        }
        const base = await readBase(() => {
          if (!client.migrateNotificationOffer) {
            throw new Error(
              'Daemon preferences client is missing migrateNotificationOffer.',
            );
          }
          return client.migrateNotificationOffer();
        });
        return overlay(baseValue(base));
      }),
    drain,
    pending: () =>
      state.entries.length + (state.revocations.length > 0 ? 1 : 0),
    hostAuthority,
    dispose: () => {
      daemonOwnedSupersessions.delete(supersede);
      daemonOwnedRedeliveries.delete(redeliver);
      daemonOwnedQueues.delete(queuedTurnOffs);
      portDisposed = true;
      deliverAgain = false;
      unsubscribe();
      release();
      client.dispose();
    },
  };
}
