import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { powerMonitor } from 'electron';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { getDataDir } from '../lib/paths';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from '../lib/resolve-worktree';
import { fsyncDirectory } from '../lib/fsync-directory';
import {
  quarantineLegacyScope,
  quarantinedSource,
  unrecoverableLegacyScope,
  type LegacyUnrecoverable,
} from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-quarantine';
import { isErrnoException } from '../lib/type-guards';
import type { ChatScopeKey } from './chat-state-contracts';
import {
  chatFormat4FailureReason,
  recordChatFormat4Outcome,
  type ChatFormat4Outcome,
  type ChatFormat4PauseReason,
  type ChatFormat4Reason,
} from './chat-format4-telemetry';
import type { ChatStateV2Repository } from './chat-state-v2-repository';
import { anyChatWorks } from '../canopy-runtime/chats-working-port';

export type ChatFormat4SweepAttempt =
  | { readonly outcome: 'promoted' }
  | { readonly outcome: 'already_format4' }
  | { readonly outcome: 'held' }
  | { readonly outcome: 'withheld' }
  | {
      readonly outcome: 'failed';
      readonly reason: ChatFormat4Reason;
      readonly unrecoverable?: string;
    };

export interface ChatFormat4SweepOffer {
  readonly quarantine?: string;
}

export interface ChatFormat4SweepTarget {
  sweepFormat4(
    scope: ChatScopeKey,
    offer?: ChatFormat4SweepOffer,
  ): Promise<ChatFormat4SweepAttempt>;
  promotionAllowed(): boolean;
  sweepAllowed?(): boolean;
}

export interface ChatFormat4SweepConditions {
  turnInFlight(): boolean | Promise<boolean>;
  idleMs(): number;
  onBattery(): boolean;
  freeBytes(path: string): Promise<number | undefined>;
}

export interface ChatFormat4SweepClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface ChatFormat4SweepOptions {
  readonly dataDir: string;
  readonly target: ChatFormat4SweepTarget;
  readonly conditions: ChatFormat4SweepConditions;
  readonly resolveStore: (scope: ChatScopeKey) => ChatStorageV2;
  readonly report?: (outcome: ChatFormat4Outcome) => void;
  readonly clock?: ChatFormat4SweepClock;
}

export const CHAT_FORMAT4_SWEEP_START_DELAY_MS = 120_000;
export const CHAT_FORMAT4_SWEEP_IDLE_MS = 60_000;
export const CHAT_FORMAT4_SWEEP_RECHECK_MS = 60_000;
export const CHAT_FORMAT4_SWEEP_MIN_GAP_MS = 5_000;
export const CHAT_FORMAT4_SWEEP_GAP_FACTOR = 4;
export const CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS = 5;
export const CHAT_FORMAT4_SWEEP_FIRST_RETRY_MS = 30_000;
export const CHAT_FORMAT4_SWEEP_HELD_RETRY_MS = [600_000, 3_600_000] as const;
export const CHAT_FORMAT4_SWEEP_LAUNCH_BACKOFF = [1, 2, 4] as const;
export const CHAT_FORMAT4_SWEEP_DISK_MARGIN_BYTES = 256 * 1024 * 1024;
export const CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS = 600_000;
export const CHAT_FORMAT4_SWEEP_RECENT_FIRST = 10;

export const CHAT_FORMAT4_SWEEP_STATE_FILE_NAME =
  'chat-format4-sweep-state.json';
export const CHAT_FORMAT4_SWEEP_DONE_FILE_NAME =
  'chat-format4-sweep-complete.json';

type ChatFormat4SweepFormat = 'v1' | 'v2' | 'v3' | 'v4' | 'unknown';

interface ChatFormat4SweepCandidate {
  readonly scope: ChatScopeKey;
  readonly key: string;
  readonly directory: string;
  readonly format: ChatFormat4SweepFormat;
  readonly bytes: number;
  readonly usedAt: number;
}

export interface ChatFormat4SweepInventory {
  readonly candidates: readonly ChatFormat4SweepCandidate[];
  readonly unmapped: number;
}

export interface ChatFormat4SweepPassResult {
  readonly status: 'complete' | 'remaining' | 'withheld' | 'stopped';
  readonly promoted: number;
  readonly remaining: number;
}

const PLAN_EXPLORE_NAMESPACE = 'plan-explore-chats';
const MANIFESTS = 'chat-storage-manifests';

export function chatFormat4SweepKey(directory: string): string {
  return createHash('sha256').update(directory).digest('hex').slice(0, 16);
}

interface Unreadable {
  count: number;
}

async function listEntries(
  directory: string,
  unreadable: Unreadable,
  keep: (entry: Dirent) => boolean,
): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter(keep)
      .map((entry) => entry.name);
  } catch (error) {
    if (!missing(error)) unreadable.count += 1;
    return [];
  }
}

function listNames(
  directory: string,
  unreadable: Unreadable,
): Promise<string[]> {
  return listEntries(directory, unreadable, (entry) => entry.isFile());
}

function listDirectories(
  directory: string,
  unreadable: Unreadable,
): Promise<string[]> {
  return listEntries(directory, unreadable, (entry) => entry.isDirectory());
}

function jsonIds(names: readonly string[]): string[] {
  return names
    .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'))
    .map((name) => basename(name, '.json'));
}

function legacyIds(names: readonly string[], suffix: string): string[] {
  const ids = new Set<string>();
  for (const name of names) {
    const kept = quarantinedSource(name) ?? name;
    const file = kept.endsWith('.bak') ? kept.slice(0, -'.bak'.length) : kept;
    if (file.endsWith(suffix) && file.length > suffix.length)
      ids.add(file.slice(0, -suffix.length));
  }
  return Array.from(ids).filter((id) => !NON_SCOPE_CHAT_FILES.has(id));
}

async function treeBytes(directory: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    else if (entry.isFile())
      total += await stat(path).then(
        (info) => info.size,
        () => 0,
      );
  }
  return total;
}

async function latestMtime(paths: readonly string[]): Promise<number> {
  let latest = 0;
  for (const path of paths)
    latest = Math.max(
      latest,
      await stat(path).then(
        (info) => info.mtimeMs,
        () => 0,
      ),
    );
  return latest;
}

const NON_SCOPE_CHAT_FILES: ReadonlySet<string> = new Set(['registry']);

async function scopeIdsUnder(
  root: string,
  unreadable: Unreadable,
): Promise<{
  ids: string[];
  manifests: string[];
}> {
  const tabs = legacyIds(
    await listNames(join(root, 'chats'), unreadable),
    '.json',
  );
  const manifests = jsonIds(await listNames(join(root, MANIFESTS), unreadable));
  const archives = legacyIds(
    await listNames(join(root, 'chat-archives'), unreadable),
    '.json',
  );
  const journals = legacyIds(
    await listNames(join(root, 'chat-journals'), unreadable),
    '.jsonl',
  );
  return {
    ids: Array.from(new Set([...tabs, ...archives, ...journals, ...manifests])),
    manifests,
  };
}

async function listChatFormat4SweepCandidates(
  dataDir: string,
  resolveStore: (scope: ChatScopeKey) => ChatStorageV2,
  {
    formatOnly = false,
    readFormat = (store): Promise<ChatFormat4SweepFormat> => store.format(),
  }: {
    readonly formatOnly?: boolean;
    readonly readFormat?: (
      store: ChatStorageV2,
    ) => Promise<ChatFormat4SweepFormat>;
  } = {},
): Promise<ChatFormat4SweepInventory> {
  const candidates: ChatFormat4SweepCandidate[] = [];
  let unmapped = 0;
  const unreadable: Unreadable = { count: 0 };
  const seen = new Set<string>();

  const add = async (
    scope: ChatScopeKey,
    expectedRoot: string,
  ): Promise<void> => {
    let store: ChatStorageV2;
    try {
      store = resolveStore(scope);
    } catch {
      unmapped += 1;
      return;
    }
    const { workspaceRoot, legacyPaths = [] } = store.descriptor();
    if (workspaceRoot !== expectedRoot) {
      unmapped += 1;
      return;
    }
    if (seen.has(store.directory)) return;
    seen.add(store.directory);
    let format: ChatFormat4SweepFormat;
    try {
      format = await readFormat(store);
    } catch {
      format = 'unknown';
    }
    if (format === 'v1' && !(await legacyScopeFiles(legacyPaths))) return;
    candidates.push({
      scope,
      key: chatFormat4SweepKey(store.directory),
      directory: store.directory,
      format,
      bytes:
        format === 'v4' || (formatOnly && format === 'unknown')
          ? 0
          : (await treeBytes(store.directory)) +
            (await legacyBytes(legacyPaths)),
      usedAt:
        formatOnly && (format === 'v4' || format === 'unknown')
          ? 0
          : await latestMtime([store.manifestPath, ...legacyPaths]),
    });
  };

  for (const parent of [
    join(dataDir, 'workspaces'),
    join(dataDir, 'app-workspaces'),
  ])
    for (const projectId of await listDirectories(parent, unreadable)) {
      const root = join(parent, projectId);
      const { ids } = await scopeIdsUnder(root, unreadable);
      for (const id of ids) {
        if (id.startsWith(`${PLAN_EXPLORE_NAMESPACE}-`)) {
          unmapped += 1;
          continue;
        }
        await add({ projectId, worktreeId: id }, root);
      }
    }

  const planIds = [
    ...legacyIds(
      await listNames(join(dataDir, PLAN_EXPLORE_NAMESPACE), unreadable),
      '.json',
    ),
    ...legacyIds(
      await listNames(join(dataDir, 'chat-journals'), unreadable),
      '.jsonl',
    ),
  ];
  const rootManifests = jsonIds(
    await listNames(join(dataDir, MANIFESTS), unreadable),
  );
  for (const name of rootManifests) {
    if (name.startsWith(`${PLAN_EXPLORE_NAMESPACE}-`))
      planIds.push(name.slice(PLAN_EXPLORE_NAMESPACE.length + 1));
    else unmapped += 1;
  }
  for (const planId of Array.from(new Set(planIds)))
    await add(
      { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: planId },
      dataDir,
    );

  return { candidates, unmapped: unmapped + unreadable.count };
}

async function legacyScopeFiles(paths: readonly string[]): Promise<boolean> {
  const [path, ...others] = paths;
  if (path === undefined) return false;
  if (await present(`${path}.bak`)) return true;
  for (const file of paths) if (await hasQuarantined(file)) return true;
  for (const other of others)
    if ((await present(other)) || (await present(`${other}.bak`))) return true;
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return !missing(error);
  }
  try {
    const raw: unknown = JSON.parse(text);
    return isRecord(raw) && Array.isArray(raw.tabs);
  } catch {
    return true;
  }
}

async function hasQuarantined(path: string): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(dirname(path));
  } catch (error) {
    return !missing(error);
  }
  const own = basename(path);
  return names.some((name) => {
    const source = quarantinedSource(name);
    return source === own || source === `${own}.bak`;
  });
}

function missing(error: unknown): boolean {
  return (
    isErrnoException(error) &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

function present(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: unknown) => !missing(error),
  );
}

async function nearestExisting(path: string): Promise<string> {
  let current = path;
  for (;;) {
    if (
      await stat(current).then(
        () => true,
        () => false,
      )
    )
      return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function legacyBytes(paths: readonly string[]): Promise<number> {
  let total = 0;
  for (const path of paths.flatMap((file) => [file, `${file}.bak`]))
    total += await stat(path).then(
      (info) => info.size,
      () => 0,
    );
  return total;
}

function orderChatFormat4SweepCandidates(
  candidates: readonly ChatFormat4SweepCandidate[],
): ChatFormat4SweepCandidate[] {
  const byRecency = [...candidates].sort(
    (a, b) => b.usedAt - a.usedAt || a.bytes - b.bytes,
  );
  const recent = byRecency.slice(0, CHAT_FORMAT4_SWEEP_RECENT_FIRST);
  const rest = byRecency
    .slice(CHAT_FORMAT4_SWEEP_RECENT_FIRST)
    .sort((a, b) => a.bytes - b.bytes || b.usedAt - a.usedAt);
  return [...recent, ...rest];
}

interface ScopeBackoff {
  failedSessions: number;
  retryAtLaunch: number;
  unrecoverable?: { fingerprint: string; launch: number };
}

interface SweepState {
  version: 1;
  launch: number;
  scopes: Record<string, ScopeBackoff>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSweepState(raw: unknown): SweepState {
  const empty: SweepState = { version: 1, launch: 0, scopes: {} };
  if (!isRecord(raw) || raw.version !== 1) return empty;
  const launch = raw.launch;
  if (typeof launch !== 'number' || !Number.isInteger(launch) || launch < 0)
    return empty;
  const scopes: Record<string, ScopeBackoff> = {};
  if (isRecord(raw.scopes))
    for (const [key, value] of Object.entries(raw.scopes)) {
      if (!/^[0-9a-f]{16}$/.test(key) || !isRecord(value)) continue;
      const { failedSessions, retryAtLaunch, unrecoverable } = value;
      if (
        typeof failedSessions === 'number' &&
        Number.isInteger(failedSessions) &&
        failedSessions > 0 &&
        typeof retryAtLaunch === 'number' &&
        Number.isInteger(retryAtLaunch)
      )
        scopes[key] = {
          failedSessions,
          retryAtLaunch,
          ...(isRecord(unrecoverable) &&
          typeof unrecoverable.fingerprint === 'string' &&
          /^[0-9a-f]{64}$/.test(unrecoverable.fingerprint) &&
          typeof unrecoverable.launch === 'number' &&
          Number.isInteger(unrecoverable.launch)
            ? {
                unrecoverable: {
                  fingerprint: unrecoverable.fingerprint,
                  launch: unrecoverable.launch,
                },
              }
            : {}),
        };
    }
  return { version: 1, launch, scopes };
}

async function writeDurably(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'w');
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDirectory(dirname(path));
}

export function chatFormat4SweepDonePath(dataDir: string): string {
  return join(dataDir, CHAT_FORMAT4_SWEEP_DONE_FILE_NAME);
}

export function chatFormat4SweepStatePath(dataDir: string): string {
  return join(dataDir, CHAT_FORMAT4_SWEEP_STATE_FILE_NAME);
}

export async function readChatFormat4SweepState(
  dataDir: string,
): Promise<SweepState> {
  try {
    return parseSweepState(
      JSON.parse(await readFile(chatFormat4SweepStatePath(dataDir), 'utf8')),
    );
  } catch {
    return { version: 1, launch: 0, scopes: {} };
  }
}

const realClock: ChatFormat4SweepClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    }),
};

interface SessionScope {
  attempts: number;
  notBefore: number;
  held: number;
  reported: boolean;
}

export class ChatFormat4Sweep {
  private readonly clock: ChatFormat4SweepClock;
  private readonly controller = new AbortController();
  private readonly session = new Map<string, SessionScope>();
  private readonly pausesReported = new Set<ChatFormat4PauseReason>();
  private state: SweepState = { version: 1, launch: 0, scopes: {} };
  private running: Promise<void> | undefined;

  public constructor(private readonly options: ChatFormat4SweepOptions) {
    this.clock = options.clock ?? realClock;
  }

  public start(
    initialDelayMs: number = CHAT_FORMAT4_SWEEP_START_DELAY_MS,
  ): void {
    if (this.running || this.controller.signal.aborted) return;
    this.running = this.loop(initialDelayMs).catch(() => undefined);
  }

  public async stop(): Promise<void> {
    this.controller.abort();
    await this.running;
  }

  private get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  private async loop(initialDelayMs: number): Promise<void> {
    await this.clock.sleep(initialDelayMs, this.controller.signal);
    if (this.stopped) return;
    await this.beginLaunch();
    while (!this.stopped) {
      const result = await this.runPass().catch(() => undefined);
      if (result?.status === 'complete' || result?.status === 'stopped') return;
      await this.clock.sleep(
        result?.status === 'withheld'
          ? CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS
          : this.nextPassDelay(),
        this.controller.signal,
      );
    }
  }

  private nextPassDelay(): number {
    const now = this.clock.now();
    let delay: number = CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS;
    for (const entry of this.session.values())
      if (
        entry.attempts > 0 &&
        entry.attempts < CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS
      )
        delay = Math.min(delay, Math.max(0, entry.notBefore - now));
    return Math.max(delay, CHAT_FORMAT4_SWEEP_MIN_GAP_MS);
  }

  public async beginLaunch(): Promise<void> {
    const { dataDir } = this.options;
    this.state = await readChatFormat4SweepState(dataDir);
    this.state.launch += 1;
    await this.saveState();
  }

  private async saveState(): Promise<void> {
    await writeDurably(
      chatFormat4SweepStatePath(this.options.dataDir),
      `${JSON.stringify(this.state)}\n`,
    ).catch(() => undefined);
  }

  private report(outcome: ChatFormat4Outcome): void {
    try {
      this.options.report?.(outcome);
    } catch {}
  }

  private switchedOff(): 'switch_off' | 'sweep_switch_off' | undefined {
    const { target } = this.options;
    if (!target.promotionAllowed()) return 'switch_off';
    if (target.sweepAllowed?.() !== true) return 'sweep_switch_off';
    return undefined;
  }

  private pause(reason: ChatFormat4PauseReason): void {
    if (this.pausesReported.has(reason)) return;
    this.pausesReported.add(reason);
    this.report({ event: 'sweep_paused', reason });
  }

  private async waitForIdle(): Promise<boolean> {
    const { conditions } = this.options;
    while (!this.stopped) {
      if (conditions.onBattery()) this.pause('battery');
      else if (
        (await conditions.turnInFlight()) ||
        conditions.idleMs() < CHAT_FORMAT4_SWEEP_IDLE_MS
      )
        this.pause('activity');
      else return true;
      await this.clock.sleep(
        CHAT_FORMAT4_SWEEP_RECHECK_MS,
        this.controller.signal,
      );
    }
    return false;
  }

  private sessionScope(key: string): SessionScope {
    let entry = this.session.get(key);
    if (!entry) {
      entry = { attempts: 0, notBefore: 0, held: 0, reported: false };
      this.session.set(key, entry);
    }
    return entry;
  }

  private offerFor(
    candidate: ChatFormat4SweepCandidate,
  ): ChatFormat4SweepOffer {
    const seen = this.state.scopes[candidate.key]?.unrecoverable;
    return seen && seen.launch < this.state.launch
      ? { quarantine: seen.fingerprint }
      : {};
  }

  private offerable(candidate: ChatFormat4SweepCandidate): boolean {
    const backoff = this.state.scopes[candidate.key];
    if (backoff && backoff.retryAtLaunch > this.state.launch) return false;
    const entry = this.session.get(candidate.key);
    if (!entry) return true;
    return (
      entry.attempts < CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS &&
      entry.notBefore <= this.clock.now()
    );
  }

  private hasRoom(candidate: ChatFormat4SweepCandidate): Promise<boolean> {
    return chatFormat4CandidateHasRoom(candidate, (path) =>
      this.options.conditions.freeBytes(path),
    );
  }

  private async recordFailure(
    candidate: ChatFormat4SweepCandidate,
    reason: ChatFormat4Reason,
    unrecoverable?: string,
  ): Promise<void> {
    const entry = this.sessionScope(candidate.key);
    entry.attempts += 1;
    entry.notBefore =
      this.clock.now() +
      CHAT_FORMAT4_SWEEP_FIRST_RETRY_MS * 2 ** (entry.attempts - 1);
    if (entry.attempts < CHAT_FORMAT4_SWEEP_SESSION_ATTEMPTS || entry.reported)
      return;
    entry.reported = true;
    const previous = this.state.scopes[candidate.key];
    const failedSessions = (previous?.failedSessions ?? 0) + 1;
    const wait =
      CHAT_FORMAT4_SWEEP_LAUNCH_BACKOFF[
        Math.min(failedSessions, CHAT_FORMAT4_SWEEP_LAUNCH_BACKOFF.length) - 1
      ] ?? 1;
    const seen =
      unrecoverable === undefined
        ? previous?.unrecoverable
        : previous?.unrecoverable?.fingerprint === unrecoverable
          ? previous.unrecoverable
          : { fingerprint: unrecoverable, launch: this.state.launch };
    this.state.scopes[candidate.key] = {
      failedSessions,
      retryAtLaunch: this.state.launch + 1 + wait,
      ...(seen ? { unrecoverable: seen } : {}),
    };
    await this.saveState();
    this.report({ event: 'sweep_scope_backed_off', reason });
  }

  private async recordSuccess(key: string): Promise<void> {
    this.session.delete(key);
    if (!(key in this.state.scopes)) return;
    delete this.state.scopes[key];
    await this.saveState();
  }

  private async markComplete(complete: boolean): Promise<void> {
    const path = chatFormat4SweepDonePath(this.options.dataDir);
    if (complete)
      await writeDurably(path, `${JSON.stringify({ version: 1 })}\n`).catch(
        () => undefined,
      );
    else await rm(path, { force: true }).catch(() => undefined);
  }

  public async runPass(): Promise<ChatFormat4SweepPassResult> {
    const { target, dataDir, resolveStore } = this.options;
    const off = this.switchedOff();
    if (off) {
      this.pause(off);
      return { status: 'withheld', promoted: 0, remaining: 0 };
    }
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveStore,
    );
    const below = inventory.candidates.filter((item) => item.format !== 'v4');
    const pending = orderChatFormat4SweepCandidates(below);
    let promoted = 0;
    let left = pending.length;
    for (const candidate of pending) {
      if (this.stopped) break;
      if (!this.offerable(candidate)) continue;
      if (!(await this.waitForIdle())) break;
      const offNow = this.switchedOff();
      if (offNow) {
        this.pause(offNow);
        return { status: 'withheld', promoted, remaining: left };
      }
      if (!(await this.hasRoom(candidate))) {
        this.pause('disk');
        const entry = this.session.get(candidate.key);
        if (entry)
          entry.notBefore = Math.max(
            entry.notBefore,
            this.clock.now() + CHAT_FORMAT4_SWEEP_PASS_INTERVAL_MS,
          );
        continue;
      }
      const startedAt = this.clock.now();
      let attempt: ChatFormat4SweepAttempt;
      try {
        attempt = await target.sweepFormat4(
          candidate.scope,
          this.offerFor(candidate),
        );
      } catch {
        attempt = { outcome: 'failed', reason: 'other' };
      }
      const elapsed = Math.max(0, this.clock.now() - startedAt);
      switch (attempt.outcome) {
        case 'promoted':
        case 'already_format4':
          promoted += attempt.outcome === 'promoted' ? 1 : 0;
          left -= 1;
          await this.recordSuccess(candidate.key);
          break;
        case 'held': {
          const entry = this.sessionScope(candidate.key);
          entry.notBefore =
            this.clock.now() +
            (CHAT_FORMAT4_SWEEP_HELD_RETRY_MS[entry.held] ??
              CHAT_FORMAT4_SWEEP_HELD_RETRY_MS[
                CHAT_FORMAT4_SWEEP_HELD_RETRY_MS.length - 1
              ]);
          entry.held += 1;
          break;
        }
        case 'withheld':
          this.pause('switch_off');
          return { status: 'withheld', promoted, remaining: left };
        case 'failed':
          await this.recordFailure(
            candidate,
            attempt.reason,
            attempt.unrecoverable,
          );
          break;
      }
      if (attempt.outcome === 'held') continue;
      await this.clock.sleep(
        Math.max(
          CHAT_FORMAT4_SWEEP_MIN_GAP_MS,
          elapsed * CHAT_FORMAT4_SWEEP_GAP_FACTOR,
        ),
        this.controller.signal,
      );
    }
    if (this.stopped) return { status: 'stopped', promoted, remaining: left };
    const after = await listChatFormat4SweepCandidates(dataDir, resolveStore);
    const stillBelow = new Set(
      after.candidates
        .filter((item) => item.format !== 'v4')
        .map((item) => item.key),
    );
    for (const key of this.session.keys())
      if (!stillBelow.has(key)) this.session.delete(key);
    const remaining =
      after.candidates.filter((item) => item.format !== 'v4').length +
      after.unmapped;
    await this.markComplete(remaining === 0);
    this.report({ event: 'sweep_pass_completed', remaining });
    return {
      status: remaining === 0 ? 'complete' : 'remaining',
      promoted,
      remaining,
    };
  }
}

async function chatFormat4CandidateHasRoom(
  candidate: Pick<ChatFormat4SweepCandidate, 'directory' | 'bytes'>,
  freeBytes: (path: string) => Promise<number | undefined>,
): Promise<boolean> {
  const free = await freeBytes(
    await nearestExisting(dirname(candidate.directory)),
  );
  if (free === undefined) return false;
  return free >= candidate.bytes * 2 + CHAT_FORMAT4_SWEEP_DISK_MARGIN_BYTES;
}

async function chatFormat4FreeBytes(path: string): Promise<number | undefined> {
  try {
    const info = await statfs(path);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return undefined;
  }
}

export function resolveChatFormat4SweepStore(
  scope: ChatScopeKey,
): ChatStorageV2 {
  return ChatStorageV2.fromLegacyPaths(
    {
      tabs: resolveChatTabsFilePath(scope.projectId, scope.worktreeId),
      archives: resolveChatArchivesFilePath(scope.projectId, scope.worktreeId),
      journal: resolveChatJournalFilePath(scope.projectId, scope.worktreeId),
    },
    { maxManifestVersion: 4 },
  );
}

interface ChatFormat4SweepAdmission {
  isScopeDeleting?(scope: ChatScopeKey): boolean;
  codeReviewQualified?(): boolean;
}

function chatFormat4ScopeAdmitted(
  scope: ChatScopeKey,
  admission: ChatFormat4SweepAdmission,
): boolean {
  return (
    admission.isScopeDeleting?.(scope) !== true &&
    (scope.projectId !== CODE_REVIEW_CHAT_PROJECT_ID ||
      admission.codeReviewQualified?.() === true)
  );
}

export function repositoryChatFormat4SweepTarget(
  repository: Pick<ChatStateV2Repository, 'sweepFormat4'>,
  promotionAllowed: () => boolean,
  admission: ChatFormat4SweepAdmission = {},
): ChatFormat4SweepTarget {
  return {
    promotionAllowed,
    async sweepFormat4(scope, offer = {}): Promise<ChatFormat4SweepAttempt> {
      const admit = (): boolean => chatFormat4ScopeAdmitted(scope, admission);
      if (!admit()) return { outcome: 'held' };
      const { quarantine } = offer;
      const legacy: { verdict?: LegacyUnrecoverable } = {};
      const attempt = await repository.sweepFormat4(scope, {
        admit,
        afterFailedLegacyLoad: async (paths): Promise<string | undefined> => {
          legacy.verdict = await unrecoverableLegacyScope(paths);
          return legacy.verdict?.kind === 'set_aside'
            ? legacy.verdict.fingerprint
            : undefined;
        },
        ...(quarantine === undefined
          ? {}
          : {
              beforeLegacyLoad: (paths): Promise<boolean> =>
                quarantineLegacyScope(paths, quarantine),
            }),
      });
      if (attempt.outcome !== 'failed') return attempt;
      if (attempt.unrecoverable !== undefined)
        return {
          outcome: 'failed',
          reason: 'unrecoverable',
          unrecoverable: attempt.unrecoverable,
        };
      return legacy.verdict?.kind === 'journal'
        ? { outcome: 'failed', reason: 'unrecoverable_journal' }
        : { outcome: 'failed', reason: rootFailureReason(attempt.cause) };
    },
  };
}

function rootFailureReason(error: unknown): ChatFormat4Reason {
  let current = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    const reason = chatFormat4FailureReason(current);
    if (reason !== 'other') return reason;
    current =
      typeof current === 'object' && current !== null
        ? Reflect.get(current, 'cause')
        : undefined;
  }
  return 'other';
}

export const CHAT_FORMAT4_SWEEP_COMPILED_ON = true;

export const desktopSweepConditions: ChatFormat4SweepConditions = {
  turnInFlight: anyChatWorks,
  idleMs: (): number => {
    try {
      return powerMonitor.getSystemIdleTime() * 1000;
    } catch {
      return 0;
    }
  },
  onBattery: (): boolean => {
    try {
      return powerMonitor.isOnBatteryPower();
    } catch {
      return false;
    }
  },
  freeBytes: (path) => chatFormat4FreeBytes(path),
};

export function startChatFormat4Sweep(
  repository: Pick<ChatStateV2Repository, 'sweepFormat4'>,
  promotionAllowed: () => boolean,
  sweepAllowed: () => boolean,
  isScopeDeleting: (scope: ChatScopeKey) => boolean = (): boolean => false,
  compiledOn: boolean = CHAT_FORMAT4_SWEEP_COMPILED_ON,
): ChatFormat4Sweep | undefined {
  if (!compiledOn) return undefined;
  let codeReviewQualified = (): boolean => false;
  void import('../lib/code-review-storage-admission').then(
    ({ getCodeReviewNamespaceGuardrail }) => {
      codeReviewQualified = (): boolean =>
        getCodeReviewNamespaceGuardrail().qualified;
    },
    () => undefined,
  );
  const sweep = new ChatFormat4Sweep({
    dataDir: getDataDir(),
    target: {
      ...repositoryChatFormat4SweepTarget(repository, promotionAllowed, {
        isScopeDeleting,
        codeReviewQualified: (): boolean => codeReviewQualified(),
      }),
      sweepAllowed,
    },
    resolveStore: resolveChatFormat4SweepStore,
    report: recordChatFormat4Outcome,
    conditions: desktopSweepConditions,
  });
  sweep.start();
  return sweep;
}
