import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_MAX_PENDING,
  CORE_CATALOG_SKILL_SHARE_NUDGE_OPERATIONS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_QUERY_DEFINITIONS,
  CORE_CATALOG_SKILL_SHARE_NUDGE_STREAM_DEFINITIONS,
  SKILL_SHARE_NUDGE_USE_THRESHOLD,
  isShareTargetKey,
  isSkillShareNudgeResolution,
  shareTargetKey,
  type CatalogSkillShareNudgeEvent,
  type PendingSkillShareNudge,
  type ResolveSkillShareNudgeRequest,
  type SkillShareNudgeOrigin,
  type SkillShareNudgeResolution,
  type SkillShareTarget as ShareTarget,
} from '@canopy/protocol/canopy-core';

// Skill share nudges (CAN-9911): sole writer of skill-usage.json, peer only.
/** Ended agent sessions remembered, so a use reported late never surfaces. */
const ENDED_SESSIONS_MAX = 4096;

// Moved from Electron main's lib/skill-usage-registry.ts (CAN-9911).
interface SkillUsageItem {
  count: number;
  nudge?: SkillShareNudgeResolution;
  resolvedAt?: string;
}
interface SkillUsageFile {
  version: 1;
  items: Record<string, SkillUsageItem>;
}
function empty(): SkillUsageFile {
  return { version: 1, items: {} };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
async function readFileState(path: string): Promise<SkillUsageFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (isRecord(error) && error.code === 'ENOENT')
    )
      return empty();
    throw error;
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.items))
    return empty();
  const result = empty();
  for (const [key, item] of Object.entries(parsed.items)) {
    if (
      !isShareTargetKey(key) ||
      !isRecord(item) ||
      typeof item.count !== 'number' ||
      !Number.isSafeInteger(item.count) ||
      item.count < 0 ||
      (item.nudge !== undefined && !isSkillShareNudgeResolution(item.nudge)) ||
      (item.resolvedAt !== undefined &&
        (typeof item.resolvedAt !== 'string' ||
          !Number.isFinite(Date.parse(item.resolvedAt))))
    )
      continue;
    result.items[key] = {
      count: item.count,
      ...(isSkillShareNudgeResolution(item.nudge) ? { nudge: item.nudge } : {}),
      ...(typeof item.resolvedAt === 'string'
        ? { resolvedAt: item.resolvedAt }
        : {}),
    };
  }
  return result;
}
let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const pending = chain.then(operation, operation);
  chain = pending.catch(() => undefined);
  return pending;
}
async function write(path: string, state: SkillUsageFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // A complete sibling file renamed into place: never seen half-written.
  const temp = join(dirname(path), `.skill-usage.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(state, null, 2), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await renameWithRetry(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}
/** Machine-local daemon-owned state (CAN-9911). Lost/corrupt state can cause suggestions to recur. */
function recordSkillUse(
  path: string,
  targetKey: string,
): Promise<{ shouldEvaluateNudge: boolean }> {
  return serialize(async () => {
    if (!isShareTargetKey(targetKey))
      throw new Error('Invalid skill usage identity');
    const state = await readFileState(path);
    const item = state.items[targetKey] ?? { count: 0 };
    if (item.nudge) return { shouldEvaluateNudge: false };
    item.count = Math.min(Number.MAX_SAFE_INTEGER, item.count + 1);
    state.items[targetKey] = item;
    await write(path, state);
    return {
      shouldEvaluateNudge: item.count >= SKILL_SHARE_NUDGE_USE_THRESHOLD,
    };
  });
}
function resolveSkillShareNudge(
  path: string,
  targetKey: string,
  resolution: SkillShareNudgeResolution,
): Promise<void> {
  return serialize(async () => {
    if (
      !isShareTargetKey(targetKey) ||
      !isSkillShareNudgeResolution(resolution)
    )
      throw new Error('Invalid skill usage resolution');
    const state = await readFileState(path);
    const item = state.items[targetKey] ?? { count: 0 };
    if (
      item.nudge &&
      !(
        item.nudge === 'shown' &&
        (resolution === 'dismissed' || resolution === 'shared')
      )
    )
      return;
    item.nudge = resolution;
    item.resolvedAt = new Date().toISOString();
    state.items[targetKey] = item;
    await write(path, state);
  });
}

// Moved from Electron main's agents/skill-share-nudge-state.ts (CAN-9911).
const originKey = (origin: SkillShareNudgeOrigin): string =>
  JSON.stringify([origin.projectId, origin.worktreeId, origin.chatId]);
interface PendingEntry {
  origin: SkillShareNudgeOrigin;
  pending: PendingSkillShareNudge;
  shownBy?: number;
  isLive: () => boolean;
}
/** Separate durable once-ever suppression from the banner currently displayed in one window. */
class SkillShareNudgeState {
  constructor(
    private readonly usagePath: string,
    private readonly isAllowed: () => boolean = (): boolean => true,
    private readonly gateRevision: () => number = (): number => 0,
  ) {}
  private generation = 0;
  clearAll(): void {
    this.generation += 1;
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) this.changed(entry.origin);
  }
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<
    (origin: SkillShareNudgeOrigin) => void
  >();
  private chain: Promise<unknown> = Promise.resolve();
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const attempt = this.chain.then(operation, operation);
    this.chain = attempt.catch(() => undefined);
    return attempt;
  }
  subscribe(listener: (origin: SkillShareNudgeOrigin) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed(origin: SkillShareNudgeOrigin): void {
    const payload = {
      projectId: origin.projectId,
      worktreeId: origin.worktreeId,
      chatId: origin.chatId,
    };
    for (const listener of Array.from(this.listeners)) listener(payload);
  }
  recordUse(
    origin: SkillShareNudgeOrigin,
    target: ShareTarget,
    isLive: () => boolean,
  ): Promise<void> {
    if (!this.isAllowed()) return Promise.resolve();
    const generation = this.generation;
    const revision = this.gateRevision();
    return this.enqueue(async () => {
      if (
        !this.isAllowed() ||
        generation !== this.generation ||
        revision !== this.gateRevision()
      )
        return;
      const result = await recordSkillUse(
        this.usagePath,
        shareTargetKey(target),
      );
      if (
        !result.shouldEvaluateNudge ||
        !isLive() ||
        !this.isAllowed() ||
        generation !== this.generation ||
        revision !== this.gateRevision()
      )
        return;
      const key = originKey(origin);
      const existing = this.pending.get(key);
      if (
        existing &&
        shareTargetKey(existing.pending.target) === shareTargetKey(target)
      ) {
        existing.isLive = isLive;
        return;
      }
      this.pending.set(key, {
        isLive,
        origin: {
          projectId: origin.projectId,
          worktreeId: origin.worktreeId,
          chatId: origin.chatId,
        },
        pending: { id: randomUUID(), target: { ...target }, state: 'pending' },
      });
      this.changed(origin);
    });
  }
  /** Every chat with a share suggestion pending, for main's mirror. */
  pendingOrigins(): SkillShareNudgeOrigin[] {
    return Array.from(this.pending.values(), (entry) => ({
      ...entry.origin,
    }));
  }
  /** Whether any window has a share suggestion pending for this chat. */
  hasPending(origin: SkillShareNudgeOrigin): boolean {
    return this.pending.has(originKey(origin));
  }
  getPending(
    origin: SkillShareNudgeOrigin,
    senderId: number,
  ): PendingSkillShareNudge | null {
    const entry = this.pending.get(originKey(origin));
    if (!entry || (entry.shownBy !== undefined && entry.shownBy !== senderId))
      return null;
    return { ...entry.pending, target: { ...entry.pending.target } };
  }
  resolve(
    request: ResolveSkillShareNudgeRequest,
    senderId: number,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const key = originKey(request);
      const entry = this.pending.get(key);
      if (
        !entry ||
        entry.pending.id !== request.pendingId ||
        shareTargetKey(entry.pending.target) !==
          shareTargetKey(request.target) ||
        (entry.shownBy !== undefined && entry.shownBy !== senderId)
      )
        return false;
      await resolveSkillShareNudge(
        this.usagePath,
        shareTargetKey(entry.pending.target),
        request.resolution,
      );
      // The entry can be removed synchronously by session disposal while persistence is in flight.
      if (request.resolution === 'shown') {
        entry.shownBy = senderId;
        entry.pending.state = 'shown';
      } else if (this.pending.get(key) === entry) {
        this.pending.delete(key);
      }
      for (const [otherKey, other] of Array.from(this.pending)) {
        if (
          other === entry ||
          shareTargetKey(other.pending.target) !==
            shareTargetKey(request.target)
        )
          continue;
        // Preserve an already visible banner until its frontend confirms sharing/dismissal.
        if (other.pending.state === 'shown') continue;
        this.pending.delete(otherKey);
        this.changed(other.origin);
      }
      this.changed(entry.origin);
      return true;
    });
  }
  clear(origin: SkillShareNudgeOrigin, owner?: () => boolean): void {
    const key = originKey(origin);
    if (owner && this.pending.get(key)?.isLive !== owner) return;
    if (this.pending.delete(key)) this.changed(origin);
  }
}

function refuseUnlessPeer(context: CanopyHandlerContext): void {
  if (!isDesktopPeerCaller(context.caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop reaches skill share nudges.',
      retry: { kind: 'never' },
    });
}

// No registry identities or skill content in errors.
function failed(error: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.catalog.skillShareNudge.failed',
      message: 'Could not save share suggestion state.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    error,
  );
}

const unconfigured = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.skillShareNudge.unconfigured',
    message: 'Share suggestions are not configured yet.',
    retry: { kind: 'never' },
  });

function createDaemonSkillShareNudges(dataRoot: string): {
  readonly module: RuntimeModule;
  /** Whether a chat has a share nudge pending (skill suggestions check it). */
  readonly hasPending: (origin: SkillShareNudgeOrigin) => boolean;
} {
  let configured = false;
  let allowed = false;
  let revision = 0;
  const state = new SkillShareNudgeState(
    join(dataRoot, 'skill-usage.json'),
    () => allowed,
    () => revision,
  );
  const live = new Map<string, () => boolean>();
  const ended = new Set<string>();
  const liveness = (sessionId: string): (() => boolean) => {
    let isLive = live.get(sessionId);
    if (!isLive) {
      isLive = (): boolean => !ended.has(sessionId);
      live.set(sessionId, isLive);
    }
    return isLive;
  };
  const endSession = (
    origin: SkillShareNudgeOrigin,
    sessionId: string,
  ): void => {
    ended.add(sessionId);
    if (ended.size > ENDED_SESSIONS_MAX) {
      const oldest = ended.values().next().value;
      if (oldest !== undefined) ended.delete(oldest);
    }
    const isLive = live.get(sessionId);
    live.delete(sessionId);
    if (isLive) state.clear(origin, isLive);
  };
  const event = (
    changed: SkillShareNudgeOrigin | null,
  ): CatalogSkillShareNudgeEvent => ({
    pendingOrigins: state
      .pendingOrigins()
      .slice(0, CORE_CATALOG_SKILL_SHARE_NUDGE_MAX_PENDING),
    changed,
  });

  const module = defineRuntimeModule({
    name: 'core.catalog.skillShareNudge',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_SKILL_SHARE_NUDGE_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_SKILL_SHARE_NUDGE_INSTRUCTION_DEFINITIONS,
      streams: CORE_CATALOG_SKILL_SHARE_NUDGE_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.catalog.skillShareNudge.getPending': (
          { origin, windowId },
          context,
        ) => {
          refuseUnlessPeer(context);
          if (!configured) throw unconfigured();
          return { pending: state.getPending(origin, windowId) };
        },
      },
      instructions: {
        'core.catalog.skillShareNudge.resolve': async (
          { origin, windowId, pendingId, target, resolution },
          context,
        ) => {
          refuseUnlessPeer(context);
          if (!configured) throw unconfigured();
          try {
            const resolved = await state.resolve(
              { ...origin, pendingId, target, resolution },
              windowId,
            );
            return { resolved };
          } catch (error) {
            throw failed(error);
          }
        },
        'core.catalog.skillShareNudge.recordUse': async (
          { origin, target, sessionId },
          context,
        ) => {
          refuseUnlessPeer(context);
          if (!configured) throw unconfigured();
          if (ended.has(sessionId)) return {};
          try {
            await state.recordUse(origin, target, liveness(sessionId));
          } catch (error) {
            throw failed(error);
          }
          return {};
        },
        'core.catalog.skillShareNudge.clear': (
          { origin, sessionId },
          context,
        ) => {
          refuseUnlessPeer(context);
          endSession(origin, sessionId);
          return {};
        },
        'core.catalog.skillShareNudge.configure': (
          { allowed: next, reset },
          context,
        ) => {
          refuseUnlessPeer(context);
          configured = true;
          if (next !== allowed) {
            allowed = next;
            revision += 1;
          }
          if (reset) live.clear();
          if (!allowed || reset) state.clearAll();
          return {};
        },
      },
      streams: {
        'core.catalog.skillShareNudge.events': (_params, context, sink) => {
          refuseUnlessPeer(context);
          sink.emit(event(null));
          const unsubscribe = state.subscribe((origin) => {
            if (sink.emit(event(origin)) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
  return {
    module,
    hasPending: (origin): boolean => allowed && state.hasPending(origin),
  };
}

/** The module, the peer-only grant and the lease-bound operations. */
export const daemonSkillShareNudges = {
  create: createDaemonSkillShareNudges,
  callerGrants: [CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS.host],
  operations: CORE_CATALOG_SKILL_SHARE_NUDGE_OPERATIONS,
} as const;
