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
  /**
   * A pre-upgrade queued turn-off of a key only a core-daemon module writes
   * (CAN-9909: `cursorEnabled: false`, a Disconnect the daemon never had).
   * It is stripped from `entries`, since the document refuses the key, and
   * kept here until that module's own operation confirms or refuses it.
   */
  readonly daemonOwnedRestrictions?: Readonly<Record<string, false>>;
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
    // Damaged: what it held is unknown, so every flow is revoked on load.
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

/**
 * `undefined` when absent or empty; null when not a record. A key this build
 * does not own, or a value other than false, is skipped, so it never costs
 * the valid turn-offs beside it.
 */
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
  /** Set aside as a damaged copy: what it held is unknown. */
  | { readonly kind: 'damaged' };

/** Each live port's way to drop a queued daemon-owned turn-off (CAN-9909). */
const daemonOwnedSupersessions = new Set<(key: string) => Promise<void>>();

/**
 * A newer transition of `key` in this run (Cursor's own Connect or
 * Disconnect) makes an earlier version's queued turn-off of it obsolete:
 * every live outbox drops it, on disk too, so it is never sent afterwards.
 */
export async function supersedeQueuedDaemonOwnedTurnOff(
  key: string,
): Promise<void> {
  await Promise.all(Array.from(daemonOwnedSupersessions, (drop) => drop(key)));
}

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

  /** Resolved path currently targeted by this store. */
  public currentPath(): string {
    return resolve(this.path());
  }

  /**
   * Strictly read-only parse of the outbox file using the owner's parser and
   * sanitizer — never writes or quarantines damaged files (CAN-9905).
   */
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

/** A rule's string id, or undefined: entries stay `unknown` until checked. */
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

/**
 * A queued approval rule list replays only its narrowing of the daemon's
 * (CAN-9909): its denies the daemon lacks are added and the daemon's allows
 * it lacks are removed. An allow it held that the daemon has since removed is
 * not restored, nor is a deny the daemon holds removed. Rules match by id; a
 * rule with no string id matches none.
 */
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

function isObsoleteOutboxKey(key: string, value: unknown): boolean {
  return isObsoleteClaudeModsEnableKey(key, value) || key === OPENCODE_ENABLED;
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

/**
 * Projects a queued `claudeModAdmissions` patch down to pure narrowing against
 * `latest`: keeps only `(pluginId, contentDigest)` pairs already present in
 * `latest` that also remain in the queued patch. Pre-upgrade queued
 * revocations still remove admissions, while queued re-admissions or re-digests
 * can never widen consent over a daemon revocation.
 */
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

/**
 * Drops persisted pre-upgrade `claudeModsDisabled: false` widening keys (so a
 * queued outbox entry can never re-enable Mods over a daemon kill switch),
 * `opencodeEnabled` keys (CAN-9909: only core-daemon's OpenCode setup writes
 * `opencodeEnabled`, so a pre-upgrade queued save must never bypass setup or
 * runtime verification) and daemon-owned keys (`cursorEnabled`, CAN-9909; a
 * queued turn-off of one is kept apart, in `daemonOwnedRestrictions`, by the
 * caller). `claudeModsDisabled: true` is a restriction and stays;
 * `claudeModAdmissions` stays until overlay/replay narrows it against the
 * daemon's current list so queued pre-upgrade revocations are preserved while
 * re-admissions are ignored.
 */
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

/** `file` holding exactly `restrictions`, with no field when there are none. */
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

/** What became of a queued turn-off sent to its daemon module. */
export type DaemonOwnedRestrictionOutcome = 'sent' | 'kept';

/**
 * Sends a queued turn-off of a daemon-owned key through the operation of the
 * module that owns it: `cursorEnabled: false` is Cursor's Disconnect. Only a
 * confirmed send finishes it. Anything else, a refusal included, is `kept`
 * and goes again on the next drain: a refused or failed call establishes no
 * newer transition, and only a newer committed Connect or Disconnect in this
 * process supersedes it (`supersedeQueuedDaemonOwnedTurnOff`).
 */
async function sendDaemonOwnedRestriction(
  key: string,
): Promise<DaemonOwnedRestrictionOutcome> {
  // No owner in this build can ever take it.
  if (key !== 'cursorEnabled') return 'sent';
  const route = await import('../cursor/daemon-cursor-route');
  // Checked and sent in one synchronous step: a live transition that begins
  // after this either waits for the call below or blocks the next one.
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

/** Keys with a live owner transition (a Cursor Connect) in this process. */
const liveTransitions = new Map<string, number>();
/** Queued turn-offs already sent and not yet settled. */
const sentRestrictions = new Set<Promise<void>>();
/**
 * Each live port's delivery, started when the last transition of a key
 * releases: a turn-off the fence held back is sent then, not left until some
 * later save or reconnect drains.
 */
const daemonOwnedRedeliveries = new Set<() => void>();
/** Each live port's queued daemon-owned turn-offs. */
const daemonOwnedQueues = new Set<() => Readonly<Record<string, false>>>();

/**
 * Whether a live outbox still holds a turn-off of `key` its owner hasn't
 * confirmed (CAN-9909: a pre-upgrade Cursor Disconnect). Execution readiness
 * reads the key as off until it lands or a newer committed transition
 * supersedes it, even while the owner still answers on.
 */
export function hasQueuedDaemonOwnedTurnOff(key: string): boolean {
  for (const queuedTurnOffs of daemonOwnedQueues)
    if (hasKey(queuedTurnOffs(), key)) return true;
  return false;
}

/**
 * Orders queued turn-offs against a live transition of `key` (CAN-9909):
 * Cursor's Connect calls this before `setup.reserve`. It waits for any queued
 * turn-off already sent to settle, so none can land after the transition's
 * enable, and no queued turn-off is sent until the returned release runs.
 * A transition that commits then supersedes the queued turn-off
 * ({@link supersedeQueuedDaemonOwnedTurnOff}); one that fails leaves it
 * queued, sent on the next drain.
 */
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
    // A transition that committed has superseded the turn-off already; one
    // that failed leaves it queued, so it goes out now, outside every
    // document-save queue.
    for (const redeliver of daemonOwnedRedeliveries) redeliver();
  };
  try {
    await Promise.all(sentRestrictions);
  } catch {
    // Settled promises only; never rejects.
  }
  return release;
}

function sanitizeLoadedOutboxFile(file: PreferenceOutboxFile): {
  readonly file: PreferenceOutboxFile;
  readonly changed: boolean;
} {
  let changed = false;
  const entries: PreferenceOutboxEntry[] = [];
  // The last value queued for each daemon-owned key decides: a turn-off the
  // daemon never had is kept for its module, a turn-on is a widening only
  // that module may make, so it is dropped.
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

/** The patch an entry replays onto the daemon's `latest`. */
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
  /** The client's `beforeDiscoveredServed`: foreign revision adopted, overlaid. */
  readonly beforeDiscoveredServed?: (previous: T, next: T) => void;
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
  readonly readProjection: (
    signal?: AbortSignal,
  ) => Promise<PreferencesProjection>;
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
   * Synchronous, as a document another client committed replaces the cached
   * one, overlaid with any queued outbox entries so `previous` and `next`
   * match what reads actually serve (CAN-9909).
   */
  readonly beforeDiscoveredServed?: (previous: T, next: T) => void;
  /**
   * Synchronous, before reads serve a stored document that did not come from
   * the client's cache replacing its own: a disk projection, or the daemon's
   * document again after one. `previous` is what reads served until now.
   */
  readonly beforeBaseChanges?: (previous: T, next: T) => void;
  readonly maxEntries?: number;
  readonly log: { error(message: string, error?: unknown): void };
  /** Delivers a queued daemon-owned turn-off; the module's own operation by default. */
  readonly sendDaemonOwnedRestriction?: (
    key: string,
  ) => Promise<DaemonOwnedRestrictionOutcome>;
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
  /**
   * Cold-load OS notification offer suppression migration on core-daemon
   * (CAN-9912), serialized with outbox saves and draining any queued saves
   * first so pending overrides are overlaid consistently.
   */
  migrateNotificationOffer(): Promise<T>;
  /**
   * Strictly read-only runtime projection of the disk base and the outbox
   * overlay using the owner's parser, replay rules and loaded in-memory state
   * without writing, quarantining or contacting the daemon (CAN-9905).
   */
  projectReadOnly(signal?: AbortSignal): Promise<{
    readonly base: T;
    readonly projected: T;
  }>;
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

/**
 * A conditional save the daemon could not take now. Its patch is never queued:
 * a blind replay would discard its namespace revision or workflow
 * enablement precondition (CAN-8422). Privacy denials are kept independently;
 * the caller reads again before retrying the guarded save.
 */
export class PreferenceOutboxConditionalSaveUnsentError extends Error {
  readonly code = 'PREFERENCES_CONDITIONAL_SAVE_UNSENT';
  // Preserve the local error identity and carry definite non-delivery
  // through the existing IPC operation-failure codec.
  get payload(): CanopyErrorPayload {
    return {
      kind: 'unavailable',
      code: 'core.config.conditionalSaveUnsent',
      message: this.message,
      retry: { kind: 'never' },
      details: { effects: 'none' },
    };
  }
  /** The daemon failure that kept the save from being sent, if any. */
  readonly unavailableCause: unknown;
  constructor(options: { cause?: unknown } = {}) {
    super("Couldn't save preferences. Refresh them before trying again.");
    this.unavailableCause = options.cause;
  }
}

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
  /** Resolved outbox file path for which `state` reflects loaded/settled in-memory state. */
  let stateLoadedPath: string | null = null;
  /**
   * While `enqueue` is awaiting `beforeSave`/`store.write`, `state` holds the
   * tentative overlay for host authority, while consumers notified by
   * `beforeDiscoveredServed`/`beforeBaseChanges` have only observed `held`.
   * Keep `held` here until persistence settles so foreign daemon commits are
   * never masked by a tentative overlay that later rolls back (CAN-9909).
   */
  let tentativeRollbackState: PreferenceOutboxFile | null = null;
  /**
   * Projects `value` through the last committed outbox state, excluding any
   * tentative overlay whose `store.write` is still in flight, so a failing
   * local save can never mask a foreign daemon commit or base swap (CAN-9909).
   */
  const overlayCommitted = (value: T): T => {
    const committed = tentativeRollbackState ?? state;
    return committed.entries.length > 0 ? overlayWith(committed, value) : value;
  };
  /**
   * The restrictions of the client's sends in the current serial task, from
   * its `beforeSave`: in force for the host until the task ends, by when the
   * daemon acknowledged them or `state` holds them (CAN-8593).
   */
  let sending: HostPendingRestrictions | null = null;
  /**
   * The restrictions of the task's own save attempt alone, never a drained
   * entry's: the daemon acknowledged those, so a failed conditional save
   * re-persists only what it carried itself.
   */
  let attempting: HostPendingRestrictions | null = null;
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

  // A queued daemon-owned turn-off goes to its module's own operation, not
  // the document, so it never holds a document save back.
  const queued = (): boolean =>
    state.revocations.length > 0 || state.entries.length > 0;
  const restricting = (): boolean =>
    Object.keys(state.daemonOwnedRestrictions ?? {}).length > 0;
  /** Every change of `state`, so `onHeldChanged` sees each transition. */
  function setState(next: PreferenceOutboxFile): void {
    const held = queued();
    state = next;
    stateLoadedPath = store.currentPath();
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
    // A queued daemon-owned turn-off reads as applied until its owner has it.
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
      beforeSave: async (change, sent) => {
        // Retain only this attempt's privacy choices, not unchanged denials
        // from an older snapshot that another client may have opted into.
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
        // From the intent, before the send: the store's own hook withdraws
        // only from an accepted `previous`, which a held restore may lack.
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
        // The drain confirms once the queue empties (T31). What is served
        // when it applies, the queue over it, as reads answer.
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
  // Each task ends with the host reconcile, after a save's own hooks.
  function serial<R>(task: () => Promise<R>): Promise<R> {
    const run = tail.then(task).finally(() => {
      sending = null;
      attempting = null;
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
    options.beforeBaseChanges?.(
      overlayCommitted(disk),
      overlayCommitted(value),
    );
    return true;
  }

  /**
   * Every daemon read; the client answers from its cache only while its
   * session lives. Inside the client's serialized slot, `readPersisted` is
   * its unqueued read: `client.read` waits for that same slot (CAN-9909).
   */
  async function readDaemon(
    readPersisted: () => Promise<T> = () => client.read('persisted'),
  ): Promise<T> {
    const value = await readPersisted();
    if (daemonAnswered(value)) notify();
    return value;
  }

  /**
   * A daemon read, else the disk projection. A daemon answer during the disk
   * read (a reconnect) is newer, so that disk copy neither proves nor stands
   * for anything and the read starts over. Overtaken twice, only the daemon
   * may answer: its failure is the read's (CAN-8593).
   */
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
      // Overtaken by a newer disk read, which no daemon answer has cleared
      // since: that one answers, so a save never diffs against the older copy.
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
    // Throws only when an unreadable file could not be set aside, so a file
    // that may hold saves is never overwritten.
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
    const previousState = state;
    const nextState: PreferenceOutboxFile = {
      ...state,
      entries: kept === null ? [...rest] : [kept, ...rest],
    };
    // Keep `tentativeRollbackState = previousState` while `persist(nextState)`
    // writes to disk so a concurrent daemon resync adopting the same value
    // during the write is never masked by the unpersisted overlay (CAN-9909).
    tentativeRollbackState = previousState;
    try {
      await persist(nextState);
    } finally {
      tentativeRollbackState = null;
    }
    // Notify served-projection observers whenever the outbox overlay changed
    // (including direct requeues after a lost daemon reply that combine a
    // usage-data revocation with routing preference changes, CAN-9909).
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

  /**
   * Each queued daemon-owned turn-off goes to its module's operation outside
   * the serialized drain, so a slow or stalled owner call never holds a
   * document save back; only the durable removal after a confirmed send is
   * serialized with the other state changes. One delivery runs at a time.
   * It stays queued, on disk, until that operation confirms it.
   */
  let delivering: Promise<void> | undefined;
  let portDisposed = false;
  // A request that arrived while a pass was running (a fence released just
  // after that pass found it held): one more pass runs when it ends.
  let deliverAgain = false;
  function deliverDaemonOwnedRestrictions(): void {
    // A disposed port has released its file: it sends and writes nothing.
    if (portDisposed) return;
    if (delivering !== undefined) {
      deliverAgain = true;
      return;
    }
    if (!restricting()) return;
    const send =
      options.sendDaemonOwnedRestriction ?? sendDaemonOwnedRestriction;
    const run = (async (): Promise<void> => {
      for (const key of Object.keys(state.daemonOwnedRestrictions ?? {})) {
        let outcome: DaemonOwnedRestrictionOutcome;
        try {
          outcome = await send(key);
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

  // Losing the final opt-in can empty the queue before we can read what
  // actually committed. Keep only the need for a fresh read across reconnects.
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

  /** Inside a serial task only. Stops, keeping the rest, at the first failure. */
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
            if (!queued()) {
              // The last entry consisted entirely of opt-ins. Nothing is
              // replayable. Confirm only a fresh read, never the lost send.
              sent = false;
              needsConfirmation = true;
              await confirmAfterLostReply();
              sent = true;
            }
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
    // Evaluate the attempted list under the outbox lock, including queued
    // edits. Only acknowledge a change the narrowing replay can deliver.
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
    // In memory first, for host authority (CAN-8593); then the client's
    // pre-commit steps, as before a send, and the write. A failure of either
    // fails the save, as a failed preferences write in process, and keeps
    // only its restrictions, so a failure never turns a flow back on.
    const held = state;
    tentativeRollbackState = held;
    setState(result.file);
    // `beforeSave` withdraws only from an accepted `previous`; a projection
    // that shows none can still stand over consent the policy holds.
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
    // Approval authority stays at its confirmed value, so a narrowing
    // applies at once and a widening only once it drains (T31).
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
      // A queued daemon-owned turn-off goes out on its own, never in place of
      // the reconnect confirmation below.
      if (restricting()) deliverDaemonOwnedRestrictions();
      if (needsConfirmation) {
        // An unchanged document emits no foreign commit. Its fresh read
        // still proves authority, even after several failed reconnects.
        const next = await confirmAfterLostReply();
        hooks.onSaveDurable?.({ previous: next, next });
        return;
      }
      // A reach is the first chance to read what the daemon holds: host
      // consumers seeded from disk follow it now, not at the next read.
      // Best effort: every later read reports its own failure.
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
    // A corrupt or recovered document proves nothing, as in the repository.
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
        // This save's own failures decide its notice.
        unavailableCause = undefined;
        await loaded();
        await drainNow();
        // A conditional save goes to the daemon's commit or nowhere.
        const conditional =
          updateOptions.conditional === true ||
          updateOptions.expectedEnablement !== undefined;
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
            if (conditional) {
              // Main already applied these denials before delivery. Keep
              // them across later acknowledgements and restart, independently
              // of the guarded patch, which must never replay blind.
              // Only this attempt's: a drained entry's the daemon already
              // acknowledged, and replaying it could override a later opt-in.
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
              // Never replay without the predicate: the caller refreshes
              // state before trying again, including an uncertain send.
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
              // As `read` does, without waiting for this slot.
              async () => {
                await loaded();
                return overlay(baseValue(await readBase(readPersistedDirect)));
              },
              // Saves queued over the adopted document are what is served:
              // approval authority waits for them to drain (CAN-9909).
              async (adoptOptions) =>
                (await adoptCommittedDirect(adoptOptions)) && !queued(),
            ),
        ),
      ),
    // The queue overlays the stored record, as the client caches it
    // (CAN-8045); a runtime read projects the result.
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
        // Clear any stale disk cache so the next read re-reads authority.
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
    hasPendingOverlay: async () => {
      await settled();
      try {
        await loaded();
      } catch {
        // Keep callers on the outbox read path when loading the outbox fails.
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
