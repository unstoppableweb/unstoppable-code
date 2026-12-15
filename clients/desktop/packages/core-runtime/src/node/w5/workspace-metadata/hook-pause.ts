import {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '../boundary-operation';
import type { W5Resource } from '../commit-log/commit-log';
import { createW5CompositionLocks } from '../composition-operation';
import { createW5SingleDecisionOperation } from '../single-decision-operation';
import type {
  W5WorktreeHooksPausedOutcome,
  W5WorktreeHooksPausedRow,
} from '../worktree-outcome';
import type { W5WorkspaceCommandHost } from './ports';
import {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type ScriptHookSettingsSource,
} from './settings';

/**
 * A change to one worktree's paused hooks (`core.worktree.hooks.setPaused`).
 * `replace` sets the whole paused set (the renderer's toggle). `pause` and
 * `resume` add or remove only the named keys, applied to the latest row, so
 * two competing changes never undo each other.
 */
export type WorktreeHookPauseChange =
  | { kind: 'replace'; pausedHookKeys: readonly unknown[] }
  | { kind: 'pause' | 'resume'; hookKeys: readonly string[] };

/** `expectedRevision` is the row revision (`worktree:{ws}/{wt}`). */
export interface WorktreeHooksSetPausedRequest extends W5BoundaryOptions {
  workspaceId: string;
  worktreeId: string;
  change: WorktreeHookPauseChange;
  source: ScriptHookSettingsSource;
  /**
   * Stable wire parameters fingerprinted for keyed replay when the concrete
   * `change` is resolved lazily from current state (`core.hookConfig.pause.change`).
   */
  fingerprintParameters?: unknown;
  /**
   * Lazily resolves the concrete `WorktreeHookPauseChange` inside `admit`, only
   * for newly admitted attempts (never on same-key receipt replay).
   */
  resolveChange?: () => Promise<WorktreeHookPauseChange>;
}

/** The list row fields a pause change reads and writes. */
export interface WorktreeHookPauseRow {
  uuid: string;
  pausedHookKeys?: string[];
}

/** How the host read the list it edits. */
export interface WorktreeHookPauseListRead {
  authority: string;
  /** The named reason an unreadable list could not be read. */
  unserved?: { readonly message: string };
}

/** The host's guarded read-modify-write of one workspace's worktree list. */
export interface WorktreeHookPauseListEditor<Row extends WorktreeHookPauseRow> {
  edit(
    workspaceId: string,
    update: (rows: Row[], read: WorktreeHookPauseListRead | undefined) => Row[],
  ): Promise<unknown>;
}

export interface WorktreeHookPauseCommandHost<
  Row extends WorktreeHookPauseRow,
> extends W5WorkspaceCommandHost<ScriptHookSettingsSource> {
  worktrees: WorktreeHookPauseListEditor<Row>;
  /** Whether a caller-selected scope may reach a settings writer. */
  isWritableScope: (workspaceId: string) => boolean;
  readOnlyScopeMessage: string;
  /** The saved outcome's row, as `core.worktree.get` projects it. */
  outcomeRow: (row: Row) => W5WorktreeHooksPausedRow;
  /** Decodes a replayed outcome. */
  decode: (outcome: unknown) => W5WorktreeHooksPausedOutcome;
}

export interface WorktreeHookPauseResult<Row> {
  outcome: W5WorktreeHooksPausedOutcome;
  /** The written row, when this call decided (not a replay). */
  live: Row | undefined;
}

const WORKTREES_UNAVAILABLE_MESSAGE =
  "Couldn't change this worktree's paused hooks because its worktree list couldn't be read. Try again.";

function refuse(reason: ScriptHookSettingsRefusal, message: string): never {
  throw new ScriptHookSettingsRefusedError(reason, message);
}

/** Unique non-empty keys, sorted: the persisted form of `pausedHookKeys`. */
export function normalizePausedHookKeys(keys: readonly unknown[]): string[] {
  return Array.from(
    new Set(
      keys.filter(
        (key): key is string => typeof key === 'string' && key.length > 0,
      ),
    ),
  ).sort();
}

function admitPauseChange(
  change: WorktreeHookPauseChange,
): WorktreeHookPauseChange {
  if (change.kind === 'replace') {
    const keys: unknown = change.pausedHookKeys;
    if (!Array.isArray(keys)) {
      refuse('invalid-request', 'Invalid paused hooks.');
    }
    return { kind: 'replace', pausedHookKeys: normalizePausedHookKeys(keys) };
  }
  const keys: unknown = change.hookKeys;
  if (!Array.isArray(keys)) {
    refuse('invalid-request', 'Invalid hook keys.');
  }
  return { kind: change.kind, hookKeys: normalizePausedHookKeys(keys) };
}

function nextPausedHookKeys(
  current: readonly string[],
  change: WorktreeHookPauseChange,
): string[] {
  if (change.kind === 'replace') {
    return normalizePausedHookKeys(change.pausedHookKeys);
  }
  const next = new Set(current);
  for (const key of change.hookKeys) {
    if (change.kind === 'pause') next.add(key);
    else next.delete(key);
  }
  return normalizePausedHookKeys(Array.from(next));
}

function applyPauseChange<Row extends WorktreeHookPauseRow>(
  worktree: Row,
  change: WorktreeHookPauseChange,
): Row {
  const current = normalizePausedHookKeys(worktree.pausedHookKeys ?? []);
  const next = nextPausedHookKeys(current, change);
  if (
    current.length === next.length &&
    current.every((key, index) => key === next[index])
  ) {
    return worktree;
  }
  if (next.length === 0) {
    const cleared = { ...worktree };
    delete cleared.pausedHookKeys;
    return cleared;
  }
  return { ...worktree, pausedHookKeys: next };
}

/**
 * `core.worktree.hooks.setPaused` (#26, W5d2) over the host's worktree list:
 * one decision-only unit under the `worktrees:{ws}` list lock, with an
 * optional row revision and key. An unreadable or partial list is not proof
 * that the worktree is gone, so it is refused as unavailable, never as
 * missing. Electron main and the daemon run this same command.
 */
export function createWorktreeHookPauseCommand<
  Row extends WorktreeHookPauseRow,
>(
  host: WorktreeHookPauseCommandHost<Row>,
): (
  request: WorktreeHooksSetPausedRequest,
) => Promise<WorktreeHookPauseResult<Row>> {
  const run = createW5SingleDecisionOperation<ScriptHookSettingsSource>(
    host.decision,
    (error) => error instanceof ScriptHookSettingsRefusedError,
  );
  const locks = createW5CompositionLocks(host.paths);

  return async (request) => {
    const { workspaceId, worktreeId, expectedRevision } = request;
    host.validateId(workspaceId, 'workspaceId');
    if (!host.isWritableScope(workspaceId)) {
      refuse('read-only-scope', host.readOnlyScopeMessage);
    }
    host.validateId(worktreeId, 'worktreeId');
    const initialChange = request.resolveChange
      ? undefined
      : admitPauseChange(request.change);
    const resource: W5Resource = { kind: 'worktree', workspaceId, worktreeId };

    let live: Row | undefined;
    const outcome = await run(
      {
        operation: 'core.worktree.hooks.setPaused',
        source: request.source,
        idempotencyKey: request.idempotencyKey,
        parameters: () =>
          request.fingerprintParameters ?? {
            workspaceId,
            worktreeId,
            change: initialChange,
          },
      },
      async () =>
        request.resolveChange
          ? admitPauseChange(await request.resolveChange())
          : (initialChange ?? admitPauseChange(request.change)),
      host.decode,
      (change, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ lists: [workspaceId] }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          async () => {
            await host.checkExpectedRevision(resource, expectedRevision);
            const result: {
              worktree?: Row;
              changed: boolean;
              read?: WorktreeHookPauseListRead;
            } = { changed: false };
            await host.worktrees.edit(workspaceId, (worktrees, read) => {
              result.read = read;
              const index = worktrees.findIndex(
                (worktree) => worktree.uuid === worktreeId,
              );
              const target = worktrees[index];
              if (!target) return worktrees;
              const next = applyPauseChange(target, change);
              result.worktree = next;
              result.changed = next !== target;
              return result.changed
                ? worktrees.map((worktree, position) =>
                    position === index ? next : worktree,
                  )
                : worktrees;
            });
            const { worktree } = result;
            if (!worktree) {
              const authority = result.read?.authority;
              if (authority === 'unreadable' || authority === 'partial') {
                refuse(
                  'worktrees-unavailable',
                  result.read?.unserved
                    ? `${result.read.unserved.message} This worktree's paused hooks weren't changed.`
                    : WORKTREES_UNAVAILABLE_MESSAGE,
                );
              }
              refuse(
                'not-found',
                `Worktree ${worktreeId} not found in project ${workspaceId}`,
              );
            }
            live = worktree;
            return save({
              worktree: host.outcomeRow(worktree),
              pausedHookKeys: normalizePausedHookKeys(
                worktree.pausedHookKeys ?? [],
              ),
              changed: result.changed,
            });
          },
        ),
    );
    return { outcome, live };
  };
}
