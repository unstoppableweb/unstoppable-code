import { create } from 'zustand';
import type { ResolvedProjectStartPage } from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';

/**
 * Renderer cache of each project's resolved start page, keyed by
 * `projectId` or `projectId:worktreeId` (a worktree's `canopy.json` can
 * differ from the reference repo). Main owns resolution; this only lets
 * synchronous surfaces such as menus and tab glyphs read the last answer.
 */
interface StartPageStoreState {
  resolved: Record<string, ResolvedProjectStartPage | null>;
  refresh: (
    projectId: string,
    worktreeId?: string,
  ) => Promise<ResolvedProjectStartPage | null>;
  /** Drop every cached entry for a project after a write. */
  invalidateProject: (projectId: string) => void;
  /**
   * Re-resolve every cached entry for a project after a write, a few at a
   * time. Rejects when any entry could not be re-read; that entry is dropped,
   * never kept as the answer from before the write.
   */
  refreshProject: (projectId: string) => Promise<void>;
}

export function startPageCacheKey(
  projectId: string,
  worktreeId?: string,
): string {
  return worktreeId ? `${projectId}:${worktreeId}` : projectId;
}

/** How many of a project's cached start pages one refresh re-reads at once. */
export const START_PAGE_REFRESH_CONCURRENCY = 4;

/**
 * A read's outcome: an answer (null included), or a refused read, with the
 * read's sequence number (callers sharing one read share it).
 */
type StartPageReply = { readonly seq: number } & (
  | { readonly answered: true; readonly value: ResolvedProjectStartPage | null }
  | { readonly answered: false }
);

const inflight = new Map<string, Promise<StartPageReply>>();
const projectEpochs = new Map<string, number>();
/** Increases with every read started, so replies are ordered per key. */
let readSeq = 0;
/** Each key's newest answered read, whether or not its epoch let it cache. */
const lastAnswered = new Map<string, number>();

function worktreeOfKey(key: string, projectId: string): string | undefined {
  return key === projectId ? undefined : key.slice(projectId.length + 1);
}

function belongsToProject(key: string, projectId: string): boolean {
  return key === projectId || key.startsWith(`${projectId}:`);
}

/** Start pages come from a local project's configuration; main holds none
 * for a web core project and must never be asked (CAN-6175 D1). */
function hasLocalStartPages(projectId: string): boolean {
  return !isWebCoreScope(projectId) && !isPairedComputerId(projectId);
}

export const useStartPageStore = create<StartPageStoreState>((set, get) => {
  /** One shared read per key; an answer from a current epoch is cached. */
  const read = (
    projectId: string,
    worktreeId?: string,
  ): Promise<StartPageReply> => {
    const key = startPageCacheKey(projectId, worktreeId);
    const pending = inflight.get(key);
    if (pending) return pending;
    const epoch = projectEpochs.get(projectId) ?? 0;
    const seq = (readSeq += 1);
    const request = window.api
      .resolveProjectStartPage(
        worktreeId ? { projectId, worktreeId } : { projectId },
      )
      .then(
        (value): StartPageReply => ({ seq, answered: true, value }),
        (): StartPageReply => ({ seq, answered: false }),
      )
      .then((reply) => {
        if (!reply.answered) return reply;
        const { value } = reply;
        lastAnswered.set(key, Math.max(lastAnswered.get(key) ?? 0, seq));
        if ((projectEpochs.get(projectId) ?? 0) === epoch) {
          set((state) =>
            // Every worktree switch asks again. The same answer keeps the
            // cached object, so the panel grid reading it is not rendered
            // again for nothing.
            key in state.resolved &&
            JSON.stringify(state.resolved[key]) === JSON.stringify(value)
              ? state
              : { resolved: { ...state.resolved, [key]: value } },
          );
        }
        return reply;
      });
    inflight.set(key, request);
    const removeCompletedRequest = (): void => {
      if (inflight.get(key) === request) {
        inflight.delete(key);
      }
    };
    void request.then(removeCompletedRequest, removeCompletedRequest);
    return request;
  };

  return {
    resolved: {},
    refresh: (
      projectId,
      worktreeId,
    ): Promise<ResolvedProjectStartPage | null> => {
      if (!hasLocalStartPages(projectId)) return Promise.resolve(null);
      const key = startPageCacheKey(projectId, worktreeId);
      // A refused read (the background service reconnecting, say) is not an
      // answer: keep the last resolved page rather than clearing it.
      return read(projectId, worktreeId).then((reply) =>
        reply.answered ? reply.value : (get().resolved[key] ?? null),
      );
    },
    invalidateProject: (projectId): void => {
      projectEpochs.set(projectId, (projectEpochs.get(projectId) ?? 0) + 1);
      for (const key of Array.from(inflight.keys())) {
        if (belongsToProject(key, projectId)) inflight.delete(key);
      }
      set((state) => {
        const resolved: Record<string, ResolvedProjectStartPage | null> = {};
        for (const [key, value] of Object.entries(state.resolved)) {
          if (!belongsToProject(key, projectId)) {
            resolved[key] = value;
          }
        }
        return { resolved };
      });
    },
    refreshProject: async (projectId): Promise<void> => {
      if (!hasLocalStartPages(projectId)) return;
      const keys = new Set<string>(
        [...Object.keys(get().resolved), ...Array.from(inflight.keys())].filter(
          (key) => belongsToProject(key, projectId),
        ),
      );
      if (keys.size === 0) keys.add(projectId);
      // Fence replies to earlier reads and ask again, keeping the last answers
      // visible while they are re-read: a successful reply (null included)
      // replaces each one, so overlapping refreshes never empty the cache.
      const epoch = (projectEpochs.get(projectId) ?? 0) + 1;
      projectEpochs.set(projectId, epoch);
      for (const key of Array.from(inflight.keys())) {
        if (belongsToProject(key, projectId)) inflight.delete(key);
      }
      // A project can cache a page per worktree: re-read a few at a time so a
      // refresh never floods the window's connection to the background service.
      const queue = Array.from(keys);
      const refusals: Array<[key: string, seq: number]> = [];
      const drain = async (): Promise<void> => {
        for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
          // A newer refresh owns the rest of the project's pages.
          if ((projectEpochs.get(projectId) ?? 0) !== epoch) return;
          const reply = await read(projectId, worktreeOfKey(key, projectId));
          if (!reply.answered) refusals.push([key, reply.seq]);
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(START_PAGE_REFRESH_CONCURRENCY, queue.length) },
          drain,
        ),
      );
      // A refused key a newer read answered (it started later) is not
      // reported or dropped; judged per key once every read has settled.
      const unanswered = refusals
        .filter(([key, seq]) => (lastAnswered.get(key) ?? 0) < seq)
        .map(([key]) => key);
      if (unanswered.length === 0) return;
      // A page that could not be re-read is not the written one: drop it, so
      // nothing shows the page from before the write as current.
      if ((projectEpochs.get(projectId) ?? 0) === epoch)
        set((state) => {
          const resolved = { ...state.resolved };
          for (const key of unanswered) Reflect.deleteProperty(resolved, key);
          return { resolved };
        });
      throw new Error(
        `${unanswered.length} start page(s) could not be refreshed. Try again in a moment.`,
      );
    },
  };
});

/** Selector helper: the cached resolved value, or undefined when unknown. */
export function selectResolvedStartPage(
  state: Pick<StartPageStoreState, 'resolved'>,
  projectId: string,
  worktreeId?: string,
): ResolvedProjectStartPage | null | undefined {
  return state.resolved[startPageCacheKey(projectId, worktreeId)];
}
