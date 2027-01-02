import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  SPACE_NOTIFICATION_SYNC_MAX_SPACES,
  spaceNotificationLevelSchema,
  type SpaceNotificationSource,
} from '@canopy/protocol/space-notifications';
import type {
  SpaceNotificationHostSpace,
  SpaceNotificationPolicySnapshotWire as SpaceNotificationPolicySnapshot,
} from '@canopy/protocol/canopy-core';
import { STORAGE_OWNERSHIP, assertAdmittedWriter } from '../../storage';
import { renameReplacing } from '../rename-replacing';

type SpaceNotificationSpaceState =
  SpaceNotificationPolicySnapshot['spaces'][string];
interface SpaceNotificationScope {
  readonly projectId: string;
  readonly worktreeId: string;
}
interface SpaceNotificationSetRequest extends SpaceNotificationScope {
  readonly override: SpaceNotificationSpaceState['override'];
  readonly expectedRevision: number;
}
export interface SpaceNotificationSetResult {
  status: 'saved' | 'conflict' | 'unavailable' | 'disabled' | 'busy' | 'failed';
  snapshot: SpaceNotificationPolicySnapshot;
}

export const SPACE_NOTIFICATION_POLICY_WRITER_MODULE =
  'packages/core-runtime/src/node/notifications/space-policy.ts';

export const EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT: SpaceNotificationPolicySnapshot =
  Object.freeze({
    accountKey: null,
    writesEnabled: false,
    serverOffsetMs: 0,
    syncedAt: null,
    spaces: Object.freeze({}),
  });

function spaceNotificationScopeKey(scope: SpaceNotificationScope): string {
  return `${scope.projectId}\u001f${scope.worktreeId}`;
}

export function spaceNotificationRef(producerId: string, id: string): string {
  return createHmac('sha256', producerId).update(id).digest('base64url');
}

export class SpaceNotificationCloudError extends Error {
  constructor(readonly status: number | null) {
    super(`Notification spaces request failed (${status ?? 'refused'}).`);
  }
}

export class SpaceNotificationKeys {
  private storageKeys = new Map<string, string>();
  private worktreeIds = new Map<string, string>();

  replace(spaces: readonly SpaceNotificationHostSpace[]): void {
    this.storageKeys = new Map();
    this.worktreeIds = new Map();
    for (const space of spaces) {
      if (space.storageKey === undefined || space.storageKey === space.spaceId)
        continue;
      this.storageKeys.set(
        refKey({ workspaceId: space.workspaceId, spaceId: space.spaceId }),
        space.storageKey,
      );
      this.worktreeIds.set(
        refKey({ workspaceId: space.workspaceId, spaceId: space.storageKey }),
        space.spaceId,
      );
    }
  }

  savedReferences(workspaceId: string, worktreeId: string): readonly string[] {
    const storageKey = this.storageKeys.get(
      refKey({ workspaceId, spaceId: worktreeId }),
    );
    return storageKey === undefined ? [worktreeId] : [worktreeId, storageKey];
  }

  idForSavedReference(workspaceId: string, saved: string): string {
    return (
      this.worktreeIds.get(refKey({ workspaceId, spaceId: saved })) ?? saved
    );
  }

  publishedId(workspaceId: string, worktreeId: string): string {
    return (
      this.storageKeys.get(refKey({ workspaceId, spaceId: worktreeId })) ??
      worktreeId
    );
  }
}

const SPACES_PATH = '/api/v1/notification-spaces';
const SPACE_SCOPE_SEPARATOR = '\u001f';
export const SPACE_NOTIFICATION_SYNC_INTERVAL_MS = 60_000;
const FOCUS_SYNC_MIN_INTERVAL_MS = 10_000;

const transitionSchema = z.object({
  revision: z.number().int().nonnegative(),
  effectiveAt: z.string(),
  priorOverride: spaceNotificationLevelSchema.nullable(),
  nextOverride: spaceNotificationLevelSchema.nullable(),
});
const spaceStateSchema = z.object({
  notificationSpaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  override: spaceNotificationLevelSchema.nullable(),
  transitions: z.array(transitionSchema),
});
const persistedSchema = z.object({
  version: z.literal(1),
  accountKey: z.string().min(1),
  writesEnabled: z.boolean(),
  serverOffsetMs: z.number(),
  syncedAt: z.string().nullable(),
  spaces: z.record(z.string(), spaceStateSchema),
});
const syncResultSchema = z.object({
  serverTime: z.string(),
  transitionsSince: z.string(),
  writesEnabled: z.boolean(),
  spaces: z.array(
    z.object({
      workspaceId: z.string(),
      spaceId: z.string(),
      policy: z.object({
        spaceId: z.string().min(1),
        revision: z.number().int().nonnegative(),
        override: spaceNotificationLevelSchema.nullable(),
        transitions: z.array(transitionSchema),
      }),
    }),
  ),
});
const patchResultSchema = z.object({
  spaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  override: spaceNotificationLevelSchema.nullable(),
  writesEnabled: z.boolean(),
  transitions: z.array(transitionSchema),
  nextRevision: z.number().int().nullable().optional(),
});

function accountFileName(accountKey: string): string {
  return `${createHash('sha256').update(accountKey).digest('hex')}.json`;
}

function sameSpaceState(
  a: SpaceNotificationSpaceState | undefined,
  b: SpaceNotificationSpaceState,
): boolean {
  return (
    a !== undefined &&
    a.notificationSpaceId === b.notificationSpaceId &&
    a.revision === b.revision &&
    a.override === b.override &&
    a.transitions.length === b.transitions.length &&
    a.transitions.every(
      (t, i) =>
        t.revision === b.transitions[i]?.revision &&
        t.effectiveAt === b.transitions[i]?.effectiveAt,
    )
  );
}

function projectSnapshot(
  snapshot: SpaceNotificationPolicySnapshot,
  keys: SpaceNotificationKeys,
): SpaceNotificationPolicySnapshot {
  const projected = new Map<
    string,
    {
      readonly state: SpaceNotificationSpaceState;
      readonly isCurrentKey: boolean;
    }
  >();
  let changed = false;
  for (const [savedKey, state] of Object.entries(snapshot.spaces)) {
    const parts = savedKey.split(SPACE_SCOPE_SEPARATOR);
    if (parts.length !== 2) {
      projected.set(savedKey, { state, isCurrentKey: true });
      continue;
    }
    const projectId = parts[0];
    const savedWorktreeId = parts[1];
    if (projectId === undefined || savedWorktreeId === undefined) {
      projected.set(savedKey, { state, isCurrentKey: true });
      continue;
    }
    const currentKey = spaceNotificationScopeKey({
      projectId,
      worktreeId: keys.idForSavedReference(projectId, savedWorktreeId),
    });
    const isCurrentKey = currentKey === savedKey;
    if (!isCurrentKey) changed = true;
    const previous = projected.get(currentKey);
    if (!previous || (isCurrentKey && !previous.isCurrentKey)) {
      projected.set(currentKey, { state, isCurrentKey });
    }
  }
  if (!changed) return snapshot;
  const spaces: Record<string, SpaceNotificationSpaceState> = {};
  for (const [key, value] of projected) spaces[key] = value.state;
  return { ...snapshot, spaces };
}

function savedScopeKey(
  projectId: string,
  worktreeId: string,
  spaces: Readonly<Record<string, SpaceNotificationSpaceState>>,
  keys: SpaceNotificationKeys,
): string {
  const currentKey = spaceNotificationScopeKey({ projectId, worktreeId });
  for (const savedWorktreeId of keys.savedReferences(projectId, worktreeId)) {
    const key = spaceNotificationScopeKey({
      projectId,
      worktreeId: savedWorktreeId,
    });
    if (key in spaces) return key;
  }
  return currentKey;
}

export interface SpaceNotificationSourceListing {
  readonly sources: SpaceNotificationSource[];
  readonly complete: boolean;
}

function refKey(source: SpaceNotificationSource): string {
  return `${source.workspaceId}\u001f${source.spaceId}`;
}

export interface SpaceNotificationPolicyServiceDeps {
  readonly account: () => Promise<string | null>;
  readonly onAccountChanged: (listener: () => void) => () => void;
  readonly keys: SpaceNotificationKeys;
  readonly producerId: () => Promise<string>;
  readonly listSources: () => Promise<SpaceNotificationSourceListing>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly dir: () => string;
  readonly platform: string | null;
  readonly now: () => number;
  readonly warn: (message: string, error: unknown) => void;
}

export class SpaceNotificationPolicyService {
  private snapshot: SpaceNotificationPolicySnapshot =
    EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT;
  private readonly listeners = new Set<
    (snapshot: SpaceNotificationPolicySnapshot) => void
  >();
  private inFlight: Promise<void> | null = null;
  private syncQueued = false;
  private lastFocusSyncAt = 0;
  private interval: ReturnType<typeof setInterval> | null = null;
  private watchers = 0;
  private unsubscribeAccount: (() => void) | null = null;
  private accountReads = 0;
  private generation = 0;

  constructor(private readonly deps: SpaceNotificationPolicyServiceDeps) {}

  async start(): Promise<void> {
    this.unsubscribeAccount = this.deps.onAccountChanged(() => {
      void this.readAccount();
    });
    await this.readAccount();
  }

  stop(): void {
    this.unsubscribeAccount?.();
    this.unsubscribeAccount = null;
    this.stopPolling();
  }

  watch(): () => void {
    this.watchers += 1;
    if (!this.interval) {
      this.interval = setInterval(() => {
        void this.sync();
      }, SPACE_NOTIFICATION_SYNC_INTERVAL_MS);
      this.interval.unref?.();
    }
    let held = true;
    return (): void => {
      if (!held) return;
      held = false;
      this.watchers -= 1;
      if (this.watchers === 0) this.stopPolling();
    };
  }

  private stopPolling(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  getSnapshot(): SpaceNotificationPolicySnapshot {
    return projectSnapshot(this.snapshot, this.deps.keys);
  }

  subscribe(
    listener: (snapshot: SpaceNotificationPolicySnapshot) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  onFocus(): void {
    const now = this.deps.now();
    if (now - this.lastFocusSyncAt < FOCUS_SYNC_MIN_INTERVAL_MS) return;
    this.lastFocusSyncAt = now;
    void this.sync();
  }

  sync(): Promise<void> {
    if (this.inFlight) {
      this.syncQueued = true;
      return this.inFlight;
    }
    const run = async (): Promise<void> => {
      try {
        const { sources, complete } = await this.deps.listSources();
        const generation = this.generation;
        const known = Object.keys(this.snapshot.spaces);
        await this.syncSources(sources);
        if (generation === this.generation && complete && sources.length > 0)
          await this.forgetUnlisted(known, sources);
      } catch (error) {
        this.deps.warn('[space-notifications] sync failed', error);
      }
    };
    this.inFlight = run().finally(() => {
      this.inFlight = null;
      if (this.syncQueued) {
        this.syncQueued = false;
        void this.sync();
      }
    });
    return this.inFlight;
  }

  async refresh(
    scope: SpaceNotificationScope,
  ): Promise<SpaceNotificationPolicySnapshot> {
    try {
      await this.syncSources([
        { workspaceId: scope.projectId, spaceId: scope.worktreeId },
      ]);
    } catch (error) {
      this.deps.warn('[space-notifications] refresh failed', error);
    }
    return projectSnapshot(this.snapshot, this.deps.keys);
  }

  async set(
    request: SpaceNotificationSetRequest,
  ): Promise<SpaceNotificationSetResult> {
    const accountKey = this.snapshot.accountKey;
    const key = savedScopeKey(
      request.projectId,
      request.worktreeId,
      this.snapshot.spaces,
      this.deps.keys,
    );
    const space = this.snapshot.spaces[key];
    if (!accountKey || !space)
      return {
        status: 'unavailable',
        snapshot: projectSnapshot(this.snapshot, this.deps.keys),
      };
    if (!this.snapshot.writesEnabled)
      return {
        status: 'disabled',
        snapshot: projectSnapshot(this.snapshot, this.deps.keys),
      };
    const override = request.override === 'all' ? null : request.override;
    const generation = this.generation;
    try {
      const body = patchResultSchema.parse(
        await this.deps.request<unknown>(
          `${SPACES_PATH}/${encodeURIComponent(space.notificationSpaceId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              expectedRevision: request.expectedRevision,
              override,
            }),
          },
        ),
      );
      if (generation !== this.generation)
        return {
          status: 'failed',
          snapshot: projectSnapshot(this.snapshot, this.deps.keys),
        };
      if (
        body.spaceId === space.notificationSpaceId &&
        body.override === override &&
        body.revision >= request.expectedRevision
      ) {
        this.putSpace(key, {
          notificationSpaceId: body.spaceId,
          revision: body.revision,
          override: body.override,
          transitions: body.transitions,
        });
        if (typeof body.nextRevision === 'number') await this.refresh(request);
        return {
          status: 'saved',
          snapshot: projectSnapshot(this.snapshot, this.deps.keys),
        };
      }
    } catch (error) {
      if (generation !== this.generation)
        return {
          status: 'failed',
          snapshot: projectSnapshot(this.snapshot, this.deps.keys),
        };
      if (error instanceof SpaceNotificationCloudError && error.status === 404)
        return {
          status: 'unavailable',
          snapshot: projectSnapshot(this.snapshot, this.deps.keys),
        };
      if (
        error instanceof SpaceNotificationCloudError &&
        error.status === 503
      ) {
        await this.refresh(request);
        return {
          status: 'disabled',
          snapshot: projectSnapshot(this.snapshot, this.deps.keys),
        };
      }
      if (
        error instanceof SpaceNotificationCloudError &&
        error.status === 423
      ) {
        await this.refresh(request);
        return {
          status: 'busy',
          snapshot: projectSnapshot(this.snapshot, this.deps.keys),
        };
      }
    }
    await this.refresh(request);
    const latest = this.snapshot.spaces[key];
    if (
      latest &&
      latest.revision > request.expectedRevision &&
      latest.override === override
    )
      return {
        status: 'saved',
        snapshot: projectSnapshot(this.snapshot, this.deps.keys),
      };
    return {
      status:
        latest && latest.revision > request.expectedRevision
          ? 'conflict'
          : 'failed',
      snapshot: projectSnapshot(this.snapshot, this.deps.keys),
    };
  }

  private async readAccount(): Promise<void> {
    const read = ++this.accountReads;
    const accountKey = await this.deps.account().catch((): null => null);
    if (read === this.accountReads) await this.activateAccount(accountKey);
  }

  private async activateAccount(accountKey: string | null): Promise<void> {
    if (accountKey === this.snapshot.accountKey) return;
    this.generation += 1;
    const generation = this.generation;
    this.snapshot = { ...EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT, accountKey };
    this.emit();
    if (!accountKey) return;
    const loaded = await this.readPersisted(accountKey);
    if (generation !== this.generation) return;
    if (loaded) {
      this.snapshot = loaded;
      this.emit();
    }
    void this.sync();
  }

  private async syncSources(
    sources: readonly SpaceNotificationSource[],
  ): Promise<void> {
    const accountKey = this.snapshot.accountKey;
    if (!accountKey || sources.length === 0) return;
    const generation = this.generation;
    const producerId = await this.deps.producerId();
    const scopeKeys = new Map<string, string>();
    for (const source of sources) {
      const currentKey = spaceNotificationScopeKey({
        projectId: source.workspaceId,
        worktreeId: source.spaceId,
      });
      if (!scopeKeys.has(currentKey)) {
        scopeKeys.set(
          currentKey,
          savedScopeKey(
            source.workspaceId,
            source.spaceId,
            this.snapshot.spaces,
            this.deps.keys,
          ),
        );
      }
    }
    for (
      let index = 0;
      index < sources.length;
      index += SPACE_NOTIFICATION_SYNC_MAX_SPACES
    ) {
      const local = new Map<string, SpaceNotificationSource>();
      const chunk = sources
        .slice(index, index + SPACE_NOTIFICATION_SYNC_MAX_SPACES)
        .map((source) => {
          const ref = {
            workspaceId: spaceNotificationRef(producerId, source.workspaceId),
            spaceId: spaceNotificationRef(
              producerId,
              this.deps.keys.publishedId(source.workspaceId, source.spaceId),
            ),
          };
          local.set(refKey(ref), source);
          return ref;
        });
      const startedAt = this.deps.now();
      const result = syncResultSchema.parse(
        await this.deps.request<unknown>(
          `${SPACES_PATH}/producers/${encodeURIComponent(producerId)}`,
          { method: 'POST', body: JSON.stringify({ spaces: chunk }) },
        ),
      );
      if (generation !== this.generation) return;
      const receivedAt = this.deps.now();
      const serverMs = Date.parse(result.serverTime);
      const serverOffsetMs = Number.isFinite(serverMs)
        ? Math.round(serverMs - (startedAt + receivedAt) / 2)
        : this.snapshot.serverOffsetMs;
      const spaces = { ...this.snapshot.spaces };
      let changed =
        result.writesEnabled !== this.snapshot.writesEnabled ||
        Math.abs(serverOffsetMs - this.snapshot.serverOffsetMs) > 1_000;
      for (const entry of result.spaces) {
        const source = local.get(refKey(entry));
        if (!source) continue;
        const currentKey = spaceNotificationScopeKey({
          projectId: source.workspaceId,
          worktreeId: source.spaceId,
        });
        const key = scopeKeys.get(currentKey) ?? currentKey;
        const next: SpaceNotificationSpaceState = {
          notificationSpaceId: entry.policy.spaceId,
          revision: entry.policy.revision,
          override: entry.policy.override,
          transitions: entry.policy.transitions,
        };
        const previous = spaces[key];
        if (
          previous?.notificationSpaceId === next.notificationSpaceId &&
          previous.revision > next.revision
        )
          continue;
        if (sameSpaceState(previous, next)) continue;
        spaces[key] = next;
        changed = true;
      }
      this.snapshot = {
        ...this.snapshot,
        writesEnabled: result.writesEnabled,
        serverOffsetMs,
        syncedAt: new Date(receivedAt).toISOString(),
        spaces,
      };
      if (changed) this.emit();
      if (changed) await this.persist();
    }
  }

  private async forgetUnlisted(
    known: readonly string[],
    sources: readonly SpaceNotificationSource[],
  ): Promise<void> {
    const listed = new Set<string>();
    const seenScopes = new Set<string>();
    for (const source of sources) {
      const currentKey = spaceNotificationScopeKey({
        projectId: source.workspaceId,
        worktreeId: source.spaceId,
      });
      if (seenScopes.has(currentKey)) continue;
      seenScopes.add(currentKey);
      for (const savedWorktreeId of this.deps.keys.savedReferences(
        source.workspaceId,
        source.spaceId,
      )) {
        listed.add(
          spaceNotificationScopeKey({
            projectId: source.workspaceId,
            worktreeId: savedWorktreeId,
          }),
        );
      }
    }
    const stale = known.filter(
      (key) => !listed.has(key) && key in this.snapshot.spaces,
    );
    if (stale.length === 0) return;
    const spaces = { ...this.snapshot.spaces };
    for (const key of stale) delete spaces[key];
    this.snapshot = { ...this.snapshot, spaces };
    this.emit();
    await this.persist();
  }

  private putSpace(key: string, state: SpaceNotificationSpaceState): void {
    const previous = this.snapshot.spaces[key];
    if (previous && previous.revision > state.revision) return;
    this.snapshot = {
      ...this.snapshot,
      spaces: { ...this.snapshot.spaces, [key]: state },
    };
    this.emit();
    void this.persist();
  }

  private async readPersisted(
    accountKey: string,
  ): Promise<SpaceNotificationPolicySnapshot | null> {
    try {
      const raw = await readFile(
        join(this.deps.dir(), accountFileName(accountKey)),
        'utf8',
      );
      const parsed = persistedSchema.safeParse(JSON.parse(raw));
      if (!parsed.success || parsed.data.accountKey !== accountKey) return null;
      return {
        accountKey: parsed.data.accountKey,
        writesEnabled: parsed.data.writesEnabled,
        serverOffsetMs: parsed.data.serverOffsetMs,
        syncedAt: parsed.data.syncedAt,
        spaces: parsed.data.spaces,
      };
    } catch {
      return null;
    }
  }

  private persistChain: Promise<void> = Promise.resolve();

  private persist(): Promise<void> {
    const write = this.persistChain.then(() => this.writeSnapshot());
    this.persistChain = write;
    return write;
  }

  private async writeSnapshot(): Promise<void> {
    const { accountKey } = this.snapshot;
    if (!accountKey) return;
    try {
      await writeReplica(
        join(this.deps.dir(), accountFileName(accountKey)),
        JSON.stringify({ version: 1, ...this.snapshot, accountKey }),
        this.deps.platform,
      );
    } catch (error) {
      this.deps.warn('[space-notifications] persist failed', error);
    }
  }

  private emit(): void {
    const snapshot = projectSnapshot(this.snapshot, this.deps.keys);
    this.listeners.forEach((listener): void => listener(snapshot));
  }
}

async function writeReplica(
  path: string,
  data: string,
  platform: string | null,
): Promise<void> {
  assertAdmittedWriter(
    'space_notification_policy',
    'daemon',
    SPACE_NOTIFICATION_POLICY_WRITER_MODULE,
    STORAGE_OWNERSHIP,
  );
  await mkdir(join(path, '..'), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { encoding: 'utf8', mode: 0o600 });
    await renameReplacing(temp, path, { platform });
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}
