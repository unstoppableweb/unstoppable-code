import type {
  LocalMemoryClient,
  LocalMemoryFile,
  LocalMemoryFileDocument,
  LocalMemoryScope,
  LocalMemoryStatus,
} from '@canopy/app-core/local-memory';
import { MemorySyncErrorResponseSchema } from '@canopy/protocol/memory-sync';
import type { z } from 'zod';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  WEB_MEMORY_API_PATH,
  WebMemoryDocumentSchema,
  WebMemoryFilesResponseSchema,
  WebMemoryScopesResponseSchema,
  WebMemoryStatusSchema,
  type WebMemoryScope,
} from '@/lib/memory-sync/web-explorer-contract';

/*
 * The web host of the shared Memory panel (CAN-5193): the signed-in
 * account's synced memory through `/api/account/memory-sync`. A project
 * scope is addressed by its synced scope ID; the user scope resolves to the
 * account's user scope. The web cannot consolidate or rebuild, so it leaves
 * both out and the panel offers neither. A memory's source chat lives on the
 * computer that saved it, so chat titles are not looked up here. Outside
 * changes are noticed by polling the scope list while the page is visible:
 * a scope added, removed or renamed changes the catalog, and a moved head
 * tells that scope's watchers, as a user scope replaced by a new one tells
 * the user scope's.
 */

export const WEB_MEMORY_WATCH_INTERVAL_MS = 30_000;

const UNREACHABLE = "Couldn't reach memory. Try again.";
/** Shown for a Bot scope, which the web never reads or watches. */
const BOT_MEMORY_ON_ITS_COMPUTER =
  'Bot memory is only on the computer the Bot runs on.';
const CHAT_ON_ANOTHER_COMPUTER =
  'This chat is on the computer that saved this memory.';

type WebMemoryFetch = (path: string, init: RequestInit) => Promise<Response>;

export interface WebLocalMemoryClient extends LocalMemoryClient {
  /** The account's synced scopes, the user scope first. */
  listScopes(): Promise<readonly WebMemoryScope[]>;
  /**
   * Calls `onChange` with the scopes whenever the account's scope catalog
   * changes (a scope added, removed or renamed), including the first list.
   * Watching polls while the page is visible, as `watch` does.
   */
  watchScopes(
    onChange: (scopes: readonly WebMemoryScope[]) => void,
  ): () => void;
}

/** What the catalog shows: each scope, its kind and its name, in order. */
function catalogKey(scopes: readonly WebMemoryScope[]): string {
  return JSON.stringify(
    scopes.map((scope) => [scope.scopeId, scope.kind, scope.label]),
  );
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    return null;
  }
}

async function failure(response: Response): Promise<Error> {
  const parsed = MemorySyncErrorResponseSchema.safeParse(
    await readJson(response),
  );
  return new Error(parsed.success ? parsed.data.error.message : UNREACHABLE);
}

export function createWebLocalMemoryClient(options?: {
  readonly fetchImpl?: WebMemoryFetch;
  readonly intervalMs?: number;
  readonly openWindow?: (url: string) => void;
}): WebLocalMemoryClient {
  const fetchImpl: WebMemoryFetch =
    options?.fetchImpl ?? ((path, init) => fetchBackendUrl(path, init));
  const intervalMs = options?.intervalMs ?? WEB_MEMORY_WATCH_INTERVAL_MS;
  const openWindow =
    options?.openWindow ??
    ((url: string): void => {
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  let userScopeId: string | null = null;
  let catalog: string | null = null;
  const catalogWatchers = new Set<
    (scopes: readonly WebMemoryScope[]) => void
  >();
  const heads = new Map<string, string>();
  const watchers = new Map<string, Set<() => void>>();
  let timer: ReturnType<typeof setInterval> | null = null;

  async function request<Schema extends z.ZodType>(
    path: string,
    init: RequestInit,
    schema: Schema,
  ): Promise<z.output<Schema>> {
    let response: Response;
    try {
      response = await fetchImpl(`${WEB_MEMORY_API_PATH}${path}`, {
        cache: 'no-store',
        ...init,
      });
    } catch {
      throw new Error(UNREACHABLE);
    }
    if (!response.ok) throw await failure(response);
    const parsed = schema.safeParse(await readJson(response));
    if (!parsed.success) throw new Error(UNREACHABLE);
    return parsed.data;
  }

  async function send(path: string, init: RequestInit): Promise<void> {
    let response: Response;
    try {
      response = await fetchImpl(`${WEB_MEMORY_API_PATH}${path}`, {
        cache: 'no-store',
        ...init,
      });
    } catch {
      throw new Error(UNREACHABLE);
    }
    if (!response.ok) throw await failure(response);
  }

  async function listScopes(): Promise<readonly WebMemoryScope[]> {
    const { scopes } = await request(
      '/scopes',
      { method: 'GET' },
      WebMemoryScopesResponseSchema,
    );
    const previousUserScopeId = userScopeId;
    userScopeId =
      scopes.find((scope) => scope.kind === 'user')?.scopeId ?? null;
    const key = catalogKey(scopes);
    if (key !== catalog) {
      catalog = key;
      for (const onChange of [...catalogWatchers]) onChange(scopes);
    }
    // The panel names the user scope `user` whatever its ID, and a recreated
    // scope has no head to compare, so its watchers hear of the new ID here.
    if (
      previousUserScopeId !== null &&
      userScopeId !== null &&
      userScopeId !== previousUserScopeId
    ) {
      notifyWatchers('user');
    }
    return scopes;
  }

  function notifyWatchers(key: string): void {
    for (const listener of [...(watchers.get(key) ?? [])]) listener();
  }

  function scopeIdOf(scope: LocalMemoryScope): string {
    // Bot memory stays on its computer: the web has no Bot scope to serve,
    // and must never read the user scope in its place. Refused before any
    // request is built.
    if (scope.scope === 'bot') throw new Error(BOT_MEMORY_ON_ITS_COMPUTER);
    if (scope.scope === 'workspace') return scope.workspaceId;
    if (userScopeId === null) throw new Error(UNREACHABLE);
    return userScopeId;
  }

  function scopePath(scope: LocalMemoryScope, rest: string): string {
    return `/scopes/${encodeURIComponent(scopeIdOf(scope))}${rest}`;
  }

  async function poll(): Promise<void> {
    if (document.visibilityState !== 'visible') return;
    let scopes: readonly WebMemoryScope[];
    try {
      // Publishes a changed catalog before any head below triggers a
      // refresh, so the refresh never lists a scope that is gone.
      scopes = await listScopes();
    } catch {
      return;
    }
    const live = new Set(scopes.map((scope) => scope.scopeId));
    for (const scopeId of [...heads.keys()]) {
      if (!live.has(scopeId)) heads.delete(scopeId);
    }
    for (const scope of scopes) {
      const before = heads.get(scope.scopeId);
      heads.set(scope.scopeId, scope.head);
      if (before === undefined || before === scope.head) continue;
      notifyWatchers(scope.kind === 'user' ? 'user' : scope.scopeId);
    }
  }

  function onVisible(): void {
    if (document.visibilityState === 'visible') void poll();
  }

  function startWatching(): void {
    if (timer !== null) return;
    timer = setInterval(() => void poll(), intervalMs);
    document.addEventListener('visibilitychange', onVisible);
    void poll();
  }

  function stopWatching(): void {
    if (timer === null || watchers.size > 0 || catalogWatchers.size > 0) return;
    clearInterval(timer);
    timer = null;
    document.removeEventListener('visibilitychange', onVisible);
    heads.clear();
  }

  return {
    listScopes,

    watchScopes(onChange): () => void {
      const listener = (scopes: readonly WebMemoryScope[]): void =>
        onChange(scopes);
      catalogWatchers.add(listener);
      startWatching();
      return (): void => {
        catalogWatchers.delete(listener);
        stopWatching();
      };
    },

    async list(scope): Promise<readonly LocalMemoryFile[]> {
      const { files } = await request(
        scopePath(scope, '/files'),
        { method: 'GET' },
        WebMemoryFilesResponseSchema,
      );
      return files;
    },

    async read(scope, fileKey): Promise<LocalMemoryFileDocument> {
      return request(
        scopePath(scope, `/document?fileKey=${encodeURIComponent(fileKey)}`),
        { method: 'GET' },
        WebMemoryDocumentSchema,
      );
    },

    async updateFile(scope, update): Promise<LocalMemoryFileDocument> {
      return request(
        scopePath(scope, '/document'),
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(update),
        },
        WebMemoryDocumentSchema,
      );
    },

    async deleteFile(scope, target): Promise<void> {
      // The panel sends a delete still waiting for Undo as the page unloads.
      await send(scopePath(scope, '/document'), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(target),
        keepalive: true,
      });
    },

    async status(): Promise<LocalMemoryStatus> {
      return request('/status', { method: 'GET' }, WebMemoryStatusSchema);
    },

    watch(scope, onChange): () => void {
      // No Bot scope is served here (see `scopeIdOf`), so nothing changes.
      if (scope.scope === 'bot') return (): void => undefined;
      const key = scope.scope === 'user' ? 'user' : scope.workspaceId;
      const listeners = watchers.get(key) ?? new Set<() => void>();
      listeners.add(onChange);
      watchers.set(key, listeners);
      startWatching();
      return (): void => {
        listeners.delete(onChange);
        if (listeners.size === 0) watchers.delete(key);
        stopWatching();
      };
    },

    lookupChats: async () => new Map(),
    watchChats: () => (): void => undefined,
    openChat: async () => ({ ok: false, message: CHAT_ON_ANOTHER_COMPUTER }),
    openSettings: (): void => undefined,
    openLink: openWindow,
  };
}
