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
  CONFIG_DOCUMENT_PROTECTED_KEYS,
  ConfigDocumentPatchSchema,
  isLegacyTerminalSettingsSave,
} from '@canopy/protocol/canopy-core/core';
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

/*
 * Electron main's outbox of domain preference saves made while the daemon is
 * unavailable (CAN-7993, CAN-5722 slice O), after the terminal record outbox
 * (`main/terminal/record-outbox.ts`). It wraps the daemon client: a save the
 * client could not deliver is kept here, durably and in order, and applied
 * at once to what main reads; the next save, a reconnect, or the daemon's
 * notice that its write latch opened (CAN-8593) drains it through the
 * client. The preference store selects it around the client only under a
 * daemon-owned preferences row (CAN-5722 F1c1); today's rows keep the
 * in-process port. One port per file in a process (T37).
 *
 * Entries are blind keyed patches, each replayed on its save's route.
 * A caller's patch is kept as the save rules would write it live, so its
 * replay through them writes the same keys. Protected keys replay as kept,
 * since only the owning core writes them (T12). An internal save also keeps
 * the value each open key had when its updater read it, and its replay
 * re-merges that key onto what the daemon holds then, so a change another
 * client made meanwhile is not overwritten. Past the bound, neighbours of one
 * route merge per key. Usage-data revocations are kept apart, sent first and
 * never evicted; a consent withdrawal replays blind and never merges into a
 * later acceptance.
 * A save whose reply was lost, queued or a direct one that restricts, stays
 * at the head of the queue and is sent again whole under a fresh key, the
 * latest write winning, except its privacy opt-ins, which are never sent
 * again (CAN-8593); a narrowed sharing audience lands only where the daemon
 * still shares wider. A restriction the daemon refused with the rest of its
 * save is sent again alone. What a restriction holds back from the host is
 * in memory before any write or read that could reconcile it.
 *
 * A save the client answers is returned as it answered it, `unread` included.
 * The outbox's own answers are read from the client's cache or the disk
 * projection; a client-only one is `unread` over a document no read proved
 * (CAN-7991's cold-cache rule, CAN-8593). Over an unreadable projection or
 * a latched daemon, every other save is refused and only its revocations are
 * kept. Until a daemon read succeeds, the projection also decides whether
 * preferences are proven and what client-local values seed from, as with no
 * daemon (plan section 7 item 1); from then on the client's verdict does.
 */

type Patch = Record<string, unknown>;

export interface PreferenceOutboxEntry {
  readonly route: DomainPreferencesWriteRoute;
  /** Diffed as the client would send it: changed keys, `null` to clear one. */
  readonly patch: Patch;
  /**
   * An internal save's open keys, with the value its updater read (`null`
   * when absent). A caller's save and protected keys replay blind.
   */
  readonly base?: Patch;
}

export interface PreferenceOutboxFile {
  readonly version: 1;
  readonly producer: 'electron_main';
  /** Usage-data flows turned off while queued: sent first, never evicted. */
  readonly revocations: readonly string[];
  readonly entries: readonly PreferenceOutboxEntry[];
}

export const PREFERENCE_OUTBOX_FILE_NAME = 'preference-outbox.json';
/** Past it, the two oldest entries merge into one. */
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

const EMPTY: PreferenceOutboxFile = {
  version: 1,
  producer: 'electron_main',
  revocations: [],
  entries: [],
};

const sameValue = (a: unknown, b: unknown): boolean =>
  stableStringify(a) === stableStringify(b);

const isEmpty = (file: PreferenceOutboxFile): boolean =>
  file.revocations.length === 0 && file.entries.length === 0;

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
    // Damaged: what it held is unknown, so every flow is revoked on load.
    if (read === null) return null;
    entries.push(read);
  }
  return { ...EMPTY, revocations: parsed.revocations, entries };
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
  /** Set aside as a damaged copy: what it held is unknown. */
  | { readonly kind: 'damaged' };

/** Outbox files a port in this process holds (T37): one writer per file. */
const claimedOutboxPaths = new Set<string>();

/** A second outbox on a file another port in this process holds. */
export class PreferenceOutboxInUseError extends Error {
  readonly code = 'PREFERENCE_OUTBOX_IN_USE';
  constructor() {
    super('Another preference outbox already holds this file.');
  }
}

/** One file in main's data root; main is its only writer. */
export class PreferenceOutboxStore {
  public constructor(private readonly root: () => string) {}

  private path(): string {
    return join(this.root(), PREFERENCE_OUTBOX_FILE_NAME);
  }

  /** Holds the file for one port; throws while another holds it. */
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
      // Bytes that cannot be read are set aside too, never overwritten.
      file = null;
    }
    if (file) return { kind: 'read', file };
    await rename(path, damagedCopyPath(path)).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    return { kind: 'damaged' };
  }

  /** Nothing queued removes the file. */
  public async write(file: PreferenceOutboxFile): Promise<void> {
    if (isEmpty(file)) return rm(this.path(), { force: true });
    // A fresh profile's first save can come before anything made the root.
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

/**
 * What the daemon is sent, as the client diffs it: changed keys only,
 * `usageData` by changed flow, never client-local keys, `undefined` as
 * `null`. Over an `unproven` copy a clear goes even when the copy lacks the
 * key, and a flow turned off even when the copy has it off. The legacy
 * terminal settings intent goes as sent. A copy of the client's private
 * `patchToSend`; a change to either changes both.
 */
function diffPatch(latest: Patch, patch: Patch, unproven: boolean): Patch {
  const entries = Object.entries(patch).flatMap(
    ([key, value]): Array<[string, unknown]> => {
      if (CLIENT_LOCAL_KEYS.has(key)) return [];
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

/** Blind: `usageData` merges per flow, every other key is replaced. */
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

/**
 * As the daemon refuses a `usageData` patch that is not a record of switches:
 * normalized, any other value would read as on and replay as an opt-in.
 */
function hasUsageDataSwitches(patch: Patch): boolean {
  if (!hasKey(patch, USAGE_DATA)) return true;
  const usage = patch[USAGE_DATA];
  return (
    isRecord(usage) &&
    Object.values(usage).every((choice) => typeof choice === 'boolean')
  );
}

/** Whether `patch` sets legal consent to anything but an acceptance. */
function withdrawsConsent(patch: Patch): boolean {
  if (!hasKey(patch, LEGAL_CONSENT)) return false;
  const value = patch[LEGAL_CONSENT];
  return !hasAcceptedLegalConsent({
    legalConsentAcceptedAt: typeof value === 'string' ? value : undefined,
  });
}

const declinesAtOnboarding = (patch: Patch): boolean =>
  patch[DECLINED_AT_ONBOARDING] === true;

/**
 * What `file` holds back from the host until the daemon has it (CAN-8593):
 * every flow any entry turns off, a requeued or refused one's included.
 */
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

/**
 * Whether the change sets consent to anything but an acceptance: an explicit
 * clear, even over a held restore that shows no consent to withdraw
 * (CAN-8593).
 */
const setsConsentOff = (previous: Patch, next: Patch): boolean =>
  withdrawsConsent(next) &&
  (!hasKey(previous, LEGAL_CONSENT) ||
    !sameValue(previous[LEGAL_CONSENT], next[LEGAL_CONSENT]));

/**
 * The restrictions a whole document change makes, as the store's
 * `beforeSave` denies them: every flow `next` has off, consent no longer
 * accepted or set to anything but an acceptance, a new onboarding decline.
 */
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

/** Both sets of restrictions. */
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

/** An entry without these flows: a later revocation supersedes them. */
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

/** Whether the save rules would write `patch` as it is. */
function keptBySaveRules(patch: Patch): boolean {
  const rules = applyPreferenceSaveRules(patch);
  return !('refused' in rules) && rules.dropped.length === 0;
}

/**
 * One entry for two consecutive ones of a route, or null when they may not
 * merge: two caller patches only when the rules would write their union as
 * sent, so no shape-guarded key is lost or gained. A key keeps the base its
 * first write had, and replays blind once a blind write set it.
 */
function mergeEntries(
  older: PreferenceOutboxEntry,
  newer: PreferenceOutboxEntry,
): PreferenceOutboxEntry | null {
  if (older.route !== newer.route) return null;
  const patch = applyPatch(older.patch, newer.patch);
  if (older.route === 'caller' && !keptBySaveRules(patch)) return null;
  // A queued restriction stays in force until it drains.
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

/**
 * Merges the oldest pair that may merge; null when none may. A pair need not
 * be neighbours: one moves to the other when no entry between them writes
 * its keys, which leaves every replay unchanged. So only saves of both routes
 * alternating on the same keys, or caller saves whose unions the rules would
 * change, can fill the bound.
 */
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
  /** False when the bound left no room: only the save's revocations are kept. */
  readonly queued: boolean;
}

/** Pure: the outbox with `revoked` kept, superseding queued choices of them. */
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

/**
 * Pure: `file` with every restriction `from` holds that it lacks, blind, so
 * returning to it after a failed save never lifts one (CAN-8593).
 */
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

/**
 * An internal save's open keys, with the value each had in `read`, the copy
 * its updater read. A consent withdrawal replays blind, as a revocation
 * does: over a held restore, `read` may lack the consent it withdraws.
 */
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

/** Pure: the outbox after `entry` is queued. */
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

/** Per sub-key: what the save changed from `was`, on top of `stored`. */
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

/** Whether `audience` shares with fewer than `than`; false for unknown ones. */
function narrowerAudience(audience: unknown, than: unknown): boolean {
  const rank = SHARING_AUDIENCES.indexOf(audience);
  return rank >= 0 && rank < SHARING_AUDIENCES.indexOf(than);
}

/** `value`'s sharing record; empty for none, as before any daemon read. */
const sharingOf = (value: object | null): Patch => {
  const sharing: unknown =
    value === null ? undefined : Reflect.get(value, TELEMETRY_SHARING);
  return isRecord(sharing) ? sharing : {};
};

/**
 * As `mergeRecord`, but an audience the save narrowed never lands wider than
 * the stored one, so it never undoes another client's later narrowing.
 */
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

/** The patch an entry replays onto the daemon's `latest`. */
function replayPreferenceOutboxEntry(
  latest: Patch,
  entry: PreferenceOutboxEntry,
): Patch {
  const replay: Patch = {};
  for (const [key, value] of Object.entries(entry.patch)) {
    if (entry.base === undefined || !hasKey(entry.base, key)) {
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
    // Otherwise another client changed the key after the save read it, and
    // a value derived from that older read must not overwrite the change.
  }
  return replay;
}

/**
 * `entry`'s restrictions alone (revoked flows, a consent withdrawal, an
 * onboarding decline), with their base; null when it has none or nothing
 * else, so a refused restriction is dropped rather than sent forever.
 */
function restrictionsAlone(
  entry: PreferenceOutboxEntry,
): PreferenceOutboxEntry | null {
  const patch: Patch = { ...revocationPatch(revokedFlows(entry.patch)) };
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

/**
 * The sharing audiences in `patch` narrower than the acknowledged ones, each
 * with the acknowledged audience: a lost reply sends them again.
 */
function sharingNarrowingsOf(patch: Patch, acknowledged: Patch): Patch {
  const narrowed: Patch = {};
  const sharing = patch[TELEMETRY_SHARING];
  if (isRecord(sharing))
    for (const [scope, audience] of Object.entries(sharing))
      if (audience !== 'off' && narrowerAudience(audience, acknowledged[scope]))
        narrowed[scope] = acknowledged[scope];
  return narrowed;
}

/**
 * The keys of `patch` a lost reply never sends again: its privacy opt-ins.
 * `acknowledged` is the sharing record the daemon last answered.
 */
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
  // The master gates skill suggestions' prompt scanning, and the suggestions
  // command writes the whole record, so a dismissal carries it on too.
  const suggestions = patch[SUGGESTIONS];
  if (isRecord(suggestions) && suggestions.enabled !== false)
    optIns.push(SUGGESTIONS_MASTER);
  // An older controller's one-key intent, which the save rules turn into it.
  if (patch[LEGACY_SUGGESTIONS_MASTER] === true)
    optIns.push(LEGACY_SUGGESTIONS_MASTER);
  // Uploads to the cloud: every data type shared with any audience no
  // narrower than the acknowledged one, and the personal catalog enrolled.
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

/** Records whose opt-ins are sub-keys: the rest of the record goes again. */
const RECORDS_WITH_OPT_INS: ReadonlySet<string> = new Set([
  SUGGESTIONS,
  TELEMETRY_SHARING,
]);

/**
 * `entry` as a send whose reply was lost goes again (CAN-8593): whole, the
 * latest write winning, but without its privacy opt-ins, which may have
 * committed and been withdrawn since; null when nothing is left. A narrowed
 * sharing audience goes again over the acknowledged one as its base, so it
 * lands only where the daemon still shares wider.
 */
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
      // The rest of the record goes again; a base holding its opt-ins as sent
      // makes the replay merge it over the daemon's copy, opt-ins left as is.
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

/**
 * The disk projection's read of the preferences row, read-only. Only the
 * primary proves authority, as the repository's `readAuthority` holds.
 */
export type PreferencesProjection =
  | {
      readonly kind: 'read';
      readonly source: 'primary' | 'lastGood';
      readonly preferences: Patch;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly denied: readonly string[] };

/** A fresh profile or a readable primary; a last-good copy proves nothing. */
const provenOnDisk = (projection: PreferencesProjection): boolean =>
  projection.kind === 'missing' ||
  (projection.kind === 'read' && projection.source === 'primary');

async function readEnvelope(
  path: string,
): Promise<Patch | 'missing' | 'unreadable'> {
  try {
    const record = readPreferencesEnvelopeRecord(
      parseJson(await readFile(path, 'utf8')),
    );
    return record ?? 'unreadable';
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** The preferences row's files the projection reads; the host resolves them. */
export interface PreferencesProjectionPaths {
  readonly document: string;
  readonly lastGood: string;
  readonly usageDataDenials: string;
}

/**
 * The stored preferences as the daemon last wrote them, never repaired or
 * written here (CAN-5573's projection-only fallback): the primary, else the
 * last-good copy, with the denial journal's revocations over it. The journal
 * reads as the daemon's does: unreadable or holding an unknown flow, it
 * denies every flow; held without a document, the document is unreadable.
 */
export async function readPreferencesProjection(
  paths: PreferencesProjectionPaths,
  usageDataKeys: readonly string[],
): Promise<PreferencesProjection> {
  let denied: readonly string[];
  try {
    const journal: unknown = JSON.parse(
      await readFile(paths.usageDataDenials, 'utf8'),
    );
    denied =
      isStringArray(journal) &&
      journal.every((flow) => usageDataKeys.includes(flow))
        ? journal
        : usageDataKeys;
  } catch (error) {
    denied = errorCode(error) === 'ENOENT' ? [] : usageDataKeys;
  }
  const revoked = revocationPatch(denied);
  const primary = await readEnvelope(paths.document);
  if (typeof primary !== 'string')
    return {
      kind: 'read',
      source: 'primary',
      preferences: applyPatch(primary, revoked),
    };
  const lastGood = await readEnvelope(paths.lastGood);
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

/**
 * A failure that proves nothing was sent: the daemon could not be reached.
 * An unknown outcome may have committed, so it is never queued.
 */
function isPreferencesDaemonUnavailable(error: unknown): boolean {
  return (
    !(error instanceof CanopyOutcomeUnknownError) &&
    toCanopyClientError(error).payload.kind === 'unavailable'
  );
}

/**
 * The `warn` the store wires: CAN-5541's notice. Health ignores it until the
 * store enables the `preferences` consumer, after the first attach attempt.
 * A reached daemon's refusal (another build, no owner session, its write
 * latch) never latches.
 */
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
  /** The client's `onWritesOpened`: sends what the daemon refused as held. */
  readonly onWritesOpened?: () => void;
  /** The client's `onSnapshotChanged`: what the daemon acknowledged changed. */
  readonly onSnapshotChanged?: () => void;
}

export interface PreferenceOutboxPortOptions<T extends object> {
  /** Builds the daemon client with the hooks and commit consumer the outbox hands it. */
  readonly createClient: (
    seam: PreferenceOutboxClientSeam<T>,
  ) => DaemonPreferencesClient<T>;
  readonly hooks?: DaemonPreferencesHooks<T>;
  /** `applyForeignPreferenceCommit`; handed each commit with the queue over it. */
  readonly applyForeignCommit?: (
    commit: DaemonForeignCommit<T>,
  ) => Promise<void>;
  /** Overlays the stored record; `project` gives the runtime view of the result. */
  readonly codec: Pick<
    PreferencesCodec<T>,
    'defaults' | 'normalize' | 'project'
  >;
  readonly store: PreferenceOutboxStore;
  readonly readProjection: () => Promise<PreferencesProjection>;
  /** Every usage-data flow: a damaged outbox revokes them all. */
  readonly usageDataKeys: readonly string[];
  /** The in-memory deny (T15), before anything is written. */
  readonly denyUsageData?: (flows: readonly string[]) => void;
  /** The in-memory consent withdrawal, for one an earlier run queued. */
  readonly withdrawUsageDataConsent?: () => void;
  /**
   * CAN-5541's notice: a save was kept, or a read served from disk. `cause`
   * is the latest unavailable failure the client answered.
   */
  readonly warn: (cause?: unknown) => void;
  /**
   * Whether anything is kept for the daemon, each time that changes: after
   * the first load finds an earlier run's saves, a save is kept, or the last
   * entry drains (CAN-8237). Never called while nothing changed.
   */
  readonly onHeldChanged?: (held: boolean) => void;
  /** Calls `listener` once the daemon is reachable again; returns the unsubscribe. */
  readonly onReconnect?: (listener: () => void) => () => void;
  /**
   * After each change `hostAuthority()` may answer differently: a save or
   * drain settles, the client's document changes, a disk read (CAN-8593).
   */
  readonly onHostAuthorityChanged?: () => void;
  /**
   * What reads serve changed with no save or commit to say so: a lost
   * reply's opt-ins were dropped from the queue (CAN-8593).
   */
  readonly onServedChanged?: () => void;
  /**
   * Synchronous, before reads serve a stored document that did not come from
   * the client's cache replacing its own: a disk projection, or the daemon's
   * document again after one. `previous` is what reads served until now.
   */
  readonly beforeBaseChanges?: (previous: T, next: T) => void;
  readonly maxEntries?: number;
  readonly log: { error(message: string, error?: unknown): void };
}

export interface PreferenceOutboxPort<
  T extends object,
> extends DaemonPreferencesClient<T> {
  /** Sends what is queued, in order, until it is empty or a send fails. */
  drain(): Promise<void>;
  /** Queued entries, revocations included; 0 when nothing is kept. */
  pending(): number;
  /**
   * What main's host consumers may act on (CAN-8593), synchronously; null
   * before anything was read.
   */
  hostAuthority(): HostAuthority<T> | null;
}

/** The daemon refused the value itself: no resend can commit it. */
const isRefusedByDaemon = (error: unknown): boolean =>
  !(error instanceof CanopyOutcomeUnknownError) &&
  toCanopyClientError(error).payload.kind === 'invalid_argument';

/** As `core.config.document.update` refuses a key with its own owner. */
const refusedBySaveRules = (key: string): CanopyClientError =>
  new CanopyClientError({
    kind: 'invalid_argument',
    code: 'core.config.protectedKey',
    message: `${key} has its own owner and can't be saved here.`,
    retry: { kind: 'never' },
  });

/** As `core.config.document.update` refuses a malformed `usageData` patch. */
const malformedUsageData = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'invalid_argument',
    message: 'Usage data choices must each be on or off.',
    retry: { kind: 'never' },
  });

// Only when no two queued saves of one route may merge (see mergeOldestPair).
// Not `unavailable`, which reads as a daemon this save could be queued for.
const outboxFull = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'resource_exhausted',
    message:
      "Couldn't save this preference. Too many changes are already waiting for the background service.",
    retry: { kind: 'after_refresh', resource: 'core.config.document' },
  });

/** As the repository's and the client's refusal: callers match its `code`. */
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

  // Before anything else: a second port on this file throws here.
  const release = store.claim();

  let state: PreferenceOutboxFile = EMPTY;
  /**
   * The restrictions of the client's sends in the current serial task, from
   * its `beforeSave`: in force for the host until the task ends, by when the
   * daemon acknowledged them or `state` holds them (CAN-8593).
   */
  let sending: HostPendingRestrictions | null = null;
  let loading: Promise<void> | null = null;
  let draining = false;
  /** The latest failure that held a save or served a read from disk. */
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

  const queued = (): boolean => !isEmpty(state);
  /** Every change of `state`, so `onHeldChanged` sees each transition. */
  function setState(next: PreferenceOutboxFile): void {
    const held = queued();
    state = next;
    if (queued() === held) return;
    try {
      options.onHeldChanged?.(!held);
    } catch (error) {
      // The file already holds the change; a notice can't undo it.
      log.error('The held settings notice could not be updated.', error);
    }
  }
  const queuesUsageData = (): boolean =>
    state.revocations.length > 0 ||
    state.entries.some((entry) => hasKey(entry.patch, USAGE_DATA));

  const normalize = (record: Patch): T => codec.normalize(record, 'persisted');

  /** `value` as draining `file` would leave it. */
  function overlayWith(file: PreferenceOutboxFile, value: T): T {
    if (isEmpty(file)) return value;
    let record = applyPatch(recordOf(value), revocationPatch(file.revocations));
    for (const entry of file.entries)
      record = applyPatch(record, replayPreferenceOutboxEntry(record, entry));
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
    return changedKeys.size === 0
      ? null
      : { ...commit, previous, next, changedKeys };
  }

  // The host sees the queue over every value the daemon hands it, and a
  // drain settles it once: an entry's own commit would undo those after it,
  // and confirm authority while a later one is still queued.
  const applyForeignCommit = options.applyForeignCommit;
  const createClient = (
    seam: PreferenceOutboxClientSeam<T>,
  ): DaemonPreferencesClient<T> => {
    try {
      return options.createClient(seam);
    } catch (error) {
      // No port came of it: the file is free again.
      release();
      throw error;
    }
  };
  const client = createClient({
    hooks: {
      ...hooks,
      // Held from the client's own denial until the task ends: a save it
      // could not send is only queued after reads that may reconcile.
      beforeSave: async (change) => {
        const restricts = restrictionsOfChange(
          recordOf(change.previous),
          recordOf(change.next),
        );
        sending = sending === null ? restricts : unionOf(sending, restricts);
        // From the intent, before the send: the store's own hook withdraws
        // only from an accepted `previous`, which a held restore may lack.
        if (restricts.consentWithdrawn) options.withdrawUsageDataConsent?.();
        await hooks.beforeSave?.(change);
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
        // The drain confirms once the queue empties (T31). What is served
        // when it applies, the queue over it, as reads answer.
        return seen === null
          ? Promise.resolve()
          : applyForeignCommit({
              ...seen,
              confirmsAuthority: () => !queued(),
              latest: () => overlay(commit.latest?.() ?? commit.next),
            });
      },
    }),
    // Declared below; only called once a re-read settles, after this returns.
    onWritesOpened: () => void drain(),
    // Declared below; a snapshot from the live session is a daemon read,
    // whoever asked for it. A local change to a dead session's cache (an
    // acknowledged load error) proves nothing.
    onSnapshotChanged: () => {
      const acknowledged = client.acknowledged();
      if (client.isLive() && acknowledged !== null)
        daemonAnswered(acknowledged);
      notify();
    },
  });

  let tail: Promise<void> = Promise.resolve();
  // Each task ends with the host reconcile, after a save's own hooks.
  function serial<R>(task: () => Promise<R>): Promise<R> {
    const run = tail.then(task).finally(() => {
      sending = null;
      notify();
    });
    tail = run.then(noop, noop);
    return run;
  }

  /** Waits out every queued task, including one queued while it waited. */
  async function settled(): Promise<void> {
    for (let seen = tail; ; seen = tail) {
      await seen;
      if (seen === tail) return;
    }
  }

  type Base =
    | { readonly source: 'daemon'; readonly value: T }
    | { readonly source: 'disk'; readonly projection: PreferencesProjection };

  // Proof, as plan section 7 item 1 has it: until a daemon read succeeds,
  // the disk projection decides, as with no daemon; from then on the client's
  // verdict does, so a later disk read never proves what a consumer holding
  // the daemon's provisional values was told was unproven. While the client's
  // cache is not from the live session, a disk read since its last read can
  // only take proof away: its values are what consumers then hold.
  let daemonRead = false;
  let diskProof: 'proven' | 'unproven' | null = null;
  /**
   * The disk projection's values, from the last read that found the daemon
   * unreachable; null since a daemon read succeeded. What the daemon last
   * wrote: host authority counts it as acknowledged.
   */
  let lastDisk: T | null = null;
  /** The read `lastDisk` came from; null with it. */
  let lastDiskRead: Base | null = null;
  /** Counts daemon answers, so a disk read they overtook is dropped. */
  let daemonAnswers = 0;
  /**
   * Disk reads in the order they started, and the latest one `lastDisk`
   * holds: an older read that finishes later never replaces it (CAN-8593).
   */
  let diskReads = 0;
  let diskShown = 0;

  /** `value` is the daemon's document, which reads serve from now on. */
  function daemonAnswered(value: T): boolean {
    daemonAnswers += 1;
    daemonRead = true;
    diskProof = null;
    const disk = lastDisk;
    lastDisk = null;
    lastDiskRead = null;
    if (disk === null) return false;
    options.beforeBaseChanges?.(disk, value);
    return true;
  }

  /** Every daemon read; the client answers from its cache only while its session lives. */
  async function readDaemon(): Promise<T> {
    const value = await client.read('persisted');
    if (daemonAnswered(value)) notify();
    return value;
  }

  /**
   * A daemon read, else the disk projection. A daemon answer during the disk
   * read (a reconnect) is newer, so that disk copy neither proves nor stands
   * for anything and the read starts over. Overtaken twice, only the daemon
   * may answer: its failure is the read's (CAN-8593).
   */
  async function readBase(): Promise<Base> {
    for (let overtaken = 0; ; overtaken += 1) {
      try {
        return { source: 'daemon', value: await readDaemon() };
      } catch (error) {
        if (!isUnavailable(error) || overtaken >= 2) throw error;
      }
      warn();
      const answers = daemonAnswers;
      const generation = (diskReads += 1);
      const projection = await options.readProjection();
      if (answers !== daemonAnswers) continue;
      const base: Base = { source: 'disk', projection };
      // Overtaken by a newer disk read, which no daemon answer has cleared
      // since: that one answers, so a save never diffs against the older copy.
      if (generation < diskShown) return lastDiskRead ?? base;
      diskShown = generation;
      diskProof = provenOnDisk(projection) ? 'proven' : 'unproven';
      const served = lastDisk ?? client.acknowledged();
      if (served !== null) options.beforeBaseChanges?.(served, baseValue(base));
      lastDisk = baseValue(base);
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
    // Throws only when an unreadable file could not be set aside, so a file
    // that may hold saves is never overwritten.
    const read = await store.read();
    if (read.kind === 'read') {
      setState(read.file);
    } else {
      // It may have held a revocation, which is never dropped.
      setState({ ...EMPTY, revocations: options.usageDataKeys });
      await store.write(state).catch((error: unknown) => {
        log.error('The preference outbox could not be replaced.', error);
      });
    }
    if (!queued()) return;
    // An earlier run's restrictions hold before anything reads them.
    const pending = pendingRestrictionsOf(state);
    if (pending.revokedFlows.length > 0)
      options.denyUsageData?.(pending.revokedFlows);
    if (pending.consentWithdrawn) options.withdrawUsageDataConsent?.();
    // An earlier run's saves: unconfirmed until they drain.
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

  /**
   * What a send or a read of the daemon decided, in memory before the write,
   * and kept there when the file can't take it (CAN-8593): host authority
   * reads `state`, so a snapshot reconciled during the write sees it, and
   * memory never returns to a queue the daemon already settled, whose sent
   * saves would go again as fresh writes. The next write of the file carries
   * it. A save's own write is `enqueue`'s.
   */
  async function persist(next: PreferenceOutboxFile): Promise<void> {
    setState(next);
    await store.write(next).catch((writeError: unknown) => {
      log.error('The preference outbox could not be written.', writeError);
    });
  }

  /**
   * A send whose reply was lost, queued to go again at the head of `rest`,
   * without its privacy opt-ins, which are logged (CAN-8593). Reads then
   * serve without them, so open views re-read; nothing more is applied, as
   * nothing more is known to be stored.
   */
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
    await persist({
      ...state,
      entries: kept === null ? [...rest] : [kept, ...rest],
    });
    if (dropped.length === 0) return;
    try {
      options.onServedChanged?.();
    } catch (error) {
      log.error('The preferences change notice could not be sent.', error);
    }
  }

  /** Inside a serial task only. Stops, keeping the rest, at the first failure. */
  async function drainNow(): Promise<void> {
    if (!queued()) return;
    let before: T;
    try {
      before = await readDaemon();
    } catch (error) {
      if (!isUnavailable(error))
        log.error('Queued preference saves could not be sent.', error);
      return;
    }
    const shown = overlay(before);
    // Only the replayed keys, so the client diffs and judges the patch's
    // own shape, as when it was saved.
    const replay = (patch: (latest: Patch) => Patch): PreferencesUpdater<T> => {
      return (latest) => {
        const record = recordOf(latest);
        const keys = patch(record);
        // Before the codec, which reads any other value as on.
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
      // Only opt-outs: a lost reply keeps them as they are.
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
            throw error;
          }
          // Kept, it would hold every later save behind it.
          if (!isRefusedByDaemon(error)) throw error;
          log.error('The daemon refused a queued preference save.', error);
          // The daemon never had its restrictions: they go alone.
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
    // Best effort: what was sent is acknowledged and off the queue, so a
    // closed session falls back to the client's acknowledged copy.
    const after = await readDaemon().catch(
      () => client.acknowledged() ?? before,
    );
    if (!queued()) hooks.onSaveDurable?.({ previous: before, next: after });
    const change = { previous: shown, next: overlay(after) };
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
    // `refuse`: an unreadable projection, or a daemon read the client holds
    // latched (its legacy copy pending) without holding saves. Every save but
    // a client-only one is refused there, as a latched repository refuses it,
    // its revocations kept. Over the latched daemon, as the client on a warm
    // cache, a client-only save is refused too.
    // `proven`: a readable primary or a fresh profile, or a daemon read the
    // client proved. A client-only save over anything else (a last-good copy,
    // a held restore, the defaults standing in for an unreadable projection)
    // is answered on it, marked `unread`, as the client answers on a cold
    // cache, so no observer takes it as stored (CAN-8593). A domain save the
    // daemon holds is queued as any held save.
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
    // A value the protocol refuses is this save's own error, never queued.
    if (Object.keys(sent).length > 0) ConfigDocumentPatchSchema.parse(sent);
    if (!hasUsageDataSwitches(sent)) throw malformedUsageData();
    if (route === 'caller') {
      // The daemon's rules, as a live save of `sent` meets them.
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
    const base = replayBaseOf(route, sent, document);
    if (revoked.length > 0) options.denyUsageData?.(revoked);
    const entry = {
      route,
      patch: sent,
      ...(Object.keys(base).length > 0 && { base }),
    };
    const result = queuePreferenceSave(state, entry, maxEntries);
    const change = { previous, next: overlayWith(result.file, stored) };
    // In memory first, for host authority (CAN-8593); then the client's
    // pre-commit steps, as before a send, and the write. A failure of either
    // fails the save, as a failed preferences write in process, and keeps
    // only its restrictions, so a failure never turns a flow back on.
    const held = state;
    setState(result.file);
    // `beforeSave` withdraws only from an accepted `previous`; a projection
    // that shows none can still stand over consent the policy holds.
    if (pendingRestrictionsOf(result.file).consentWithdrawn)
      options.withdrawUsageDataConsent?.();
    try {
      await hooks.beforeSave?.(change);
      await store.write(result.file);
    } catch (error) {
      setState(withRestrictionsOf(held, result.file));
      throw error;
    }
    warn();
    if (!result.queued) throw outboxFull();
    // Approval authority stays at its confirmed value, so a narrowing
    // applies at once and a widening only once it drains (T31).
    hooks.onSaveOutcomeUnknown?.(change);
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

  /** No read yet: unproven. */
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
      // A reach is the first chance to read what the daemon holds: host
      // consumers seeded from disk follow it now, not at the next read.
      // Best effort: every later read reports its own failure.
      await readDaemon().catch(noop);
    }).catch((error: unknown) =>
      log.error('Queued preference saves could not be sent.', error),
    );

  const unsubscribe = options.onReconnect?.(() => void drain()) ?? noop;

  /**
   * A direct save whose reply was lost, when it restricts a flow or consent:
   * queued to go again (CAN-8593), so the restriction holds until the daemon
   * answers it. Otherwise a later acknowledged value of another key could
   * lift the in-memory deny while the daemon may never have had it.
   */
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
    // Kept as the daemon's rules write a caller's patch, as `enqueue` keeps
    // it, so the overlay never serves a key they drop. A refused one the
    // daemon never had: its restrictions still go, alone at the drain.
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

  return {
    update: (updater, onCommitted, updateOptions) =>
      serial(async () => {
        // This save's own failures decide its notice.
        unavailableCause = undefined;
        await loaded();
        await drainNow();
        if (!queued()) {
          // The value the client's last attempt read: what its send went over.
          let sentFrom: Patch = {};
          try {
            // As the client answered it, `unread` included.
            return await client.update(
              (latest) => {
                sentFrom = recordOf(latest);
                return updater(latest);
              },
              onCommitted,
              updateOptions,
            );
          } catch (error) {
            if (error instanceof DaemonPreferencesSendInDoubtError)
              await requeueDirect(error.sent, sentFrom, updateOptions.route);
            if (!isUnavailable(error)) throw error;
          }
        }
        return enqueue(updater, onCommitted, updateOptions);
      }),
    // The queue overlays the stored record, as the client caches it
    // (CAN-8045); a runtime read projects the result.
    read: async (view) => {
      const value = overlay(baseValue(await readAfterWrites()));
      return view === 'runtime' ? codec.project(value) : value;
    },
    readAuthority: async (readOptions = {}) => {
      const base = await readAfterWrites();
      if (base.source === 'daemon') {
        const read = await client.readAuthority(readOptions);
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
      // A corrupt or recovered document proves nothing, as in the repository.
      const unreadable: PreferencesAuthorityRead<T> = {
        preferences: codec.defaults,
        authority: 'unreadable',
      };
      return readOptions.includeServed === true
        ? { ...unreadable, served }
        : unreadable;
    },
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
      sending = null;
      loading = null;
      daemonRead = false;
      diskProof = null;
      lastDisk = null;
      lastDiskRead = null;
      daemonAnswers = 0;
      diskReads = 0;
      diskShown = 0;
    },
    // As the daemon's verdict (`legacy-client-local.ts`), from the projection
    // while no daemon read has succeeded: only a proven copy seeds for good.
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
    // The daemon's stored choice is not the one a queued usage-data save
    // leaves, so it proves nothing until that drains.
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
    drain,
    pending: () =>
      state.entries.length + (state.revocations.length > 0 ? 1 : 0),
    hostAuthority,
    dispose: () => {
      unsubscribe();
      release();
      client.dispose();
    },
  };
}
