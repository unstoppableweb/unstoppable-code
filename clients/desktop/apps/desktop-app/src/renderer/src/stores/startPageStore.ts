import { create } from 'zustand';
import type { ResolvedProjectStartPage } from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';

interface StartPageStoreState {
  resolved: Record<string, ResolvedProjectStartPage | null>;
  refresh: (
    projectId: string,
    worktreeId?: string,
  ) => Promise<ResolvedProjectStartPage | null>;
  invalidateProject: (projectId: string) => void;
  refreshProject: (projectId: string) => Promise<void>;
}

export function startPageCacheKey(
  projectId: string,
  worktreeId?: string,
): string {
  return worktreeId ? `${projectId}:${worktreeId}` : projectId;
}

export const START_PAGE_REFRESH_CONCURRENCY = 4;

type StartPageReply = { readonly seq: number } & (
  | { readonly answered: true; readonly value: ResolvedProjectStartPage | null }
  | { readonly answered: false }
);

const inflight = new Map<string, Promise<StartPageReply>>();
const projectEpochs = new Map<string, number>();
let readSeq = 0;
const lastAnswered = new Map<string, number>();

function worktreeOfKey(key: string, projectId: string): string | undefined {
  return key === projectId ? undefined : key.slice(projectId.length + 1);
}

function belongsToProject(key: string, projectId: string): boolean {
  return key === projectId || key.startsWith(`${projectId}:`);
}

function hasLocalStartPages(projectId: string): boolean {
  return !isWebCoreScope(projectId) && !isPairedComputerId(projectId);
}

export const useStartPageStore = create<StartPageStoreState>((set, get) => {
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
      const epoch = (projectEpochs.get(projectId) ?? 0) + 1;
      projectEpochs.set(projectId, epoch);
      for (const key of Array.from(inflight.keys())) {
        if (belongsToProject(key, projectId)) inflight.delete(key);
      }
      const queue = Array.from(keys);
      const refusals: Array<[key: string, seq: number]> = [];
      const drain = async (): Promise<void> => {
        for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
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
      const unanswered = refusals
        .filter(([key, seq]) => (lastAnswered.get(key) ?? 0) < seq)
        .map(([key]) => key);
      if (unanswered.length === 0) return;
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
