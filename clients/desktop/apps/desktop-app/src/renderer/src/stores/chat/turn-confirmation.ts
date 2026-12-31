import type {
  ChatGetStateRequest,
  ChatRuntimeState,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import { chatScopeKey } from './revisioned-sync';
import { chatStoreApi } from './store-ref';
import { chatBackendFor } from './backend';
import { runtimeRunsTurn } from './runtime-runs-turn';

export type CanonicalTurnState = 'active' | 'inactive' | 'unknown';

export interface CanonicalTurnConfirmation {
  state: CanonicalTurnState;
  userMessageId?: string;
  revision?: number;
}

export function canonicalTurnStateFor(
  runtime: Pick<ChatRuntimeState, 'status'> | undefined,
): Exclude<CanonicalTurnState, 'unknown'> {
  return runtimeRunsTurn(runtime) ? 'active' : 'inactive';
}

export interface ConfirmCanonicalTurnDeps {
  getState: (request: ChatGetStateRequest) => Promise<ChatStateSnapshot>;
  appliedRevision: (projectId: string, worktreeId: string) => number | null;
  timeoutMs: number;
  cachedRuntime?: (chatId: string) => ChatRuntimeState | undefined;
  refresh?: (projectId: string, worktreeId: string) => void;
}

const defaultDeps = (): ConfirmCanonicalTurnDeps => ({
  getState: (request) => chatBackendFor(request).chat.getState(request),
  appliedRevision: (projectId, worktreeId) =>
    chatStoreApi().getState().chatStateSync[chatScopeKey(projectId, worktreeId)]
      ?.revision ?? null,
  timeoutMs: 5_000,
  cachedRuntime: (chatId) => chatStoreApi().getState().runtimeByChatId[chatId],
  refresh: (projectId, worktreeId) =>
    chatStoreApi().getState().refreshChatScopeRevisioned(projectId, worktreeId),
});

const readsInFlight = new Map<string, Promise<ChatStateSnapshot | null>>();

function readScope(
  projectId: string,
  worktreeId: string,
  deps: ConfirmCanonicalTurnDeps,
): Promise<ChatStateSnapshot | null> {
  const key = chatScopeKey(projectId, worktreeId);
  const pending = readsInFlight.get(key);
  if (pending) return pending;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = Promise.race([
    deps.getState({ projectId, worktreeId }),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), deps.timeoutMs);
    }),
  ])
    .catch(() => null)
    .finally(() => {
      clearTimeout(timer);
      readsInFlight.delete(key);
    });
  readsInFlight.set(key, read);
  return read;
}

export async function confirmCanonicalTurn(
  target: { projectId: string; worktreeId: string; chatId: string },
  deps: ConfirmCanonicalTurnDeps = defaultDeps(),
): Promise<CanonicalTurnConfirmation> {
  const snapshot = await readScope(target.projectId, target.worktreeId, deps);
  if (!snapshot) return { state: 'unknown' };
  const applied = deps.appliedRevision(target.projectId, target.worktreeId);
  if (applied !== null && snapshot.revision < applied) {
    return { state: 'unknown' };
  }
  const runtime = snapshot.runtimeByChatId[target.chatId];
  const state = canonicalTurnStateFor(runtime);
  if (
    applied !== null &&
    snapshot.revision > applied &&
    deps.cachedRuntime &&
    canonicalTurnStateFor(deps.cachedRuntime(target.chatId)) !== state
  ) {
    deps.refresh?.(target.projectId, target.worktreeId);
  }
  return {
    state,
    revision: snapshot.revision,
    ...(state === 'active' && runtime?.activeTurn
      ? { userMessageId: runtime.activeTurn.userMessageId }
      : {}),
  };
}
