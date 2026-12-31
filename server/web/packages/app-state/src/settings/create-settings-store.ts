import { create } from 'zustand';
import type {
  AccountOrganizationSettingsClient,
  SettingsSelectionStorage,
} from '@canopy/app-core/settings';
import {
  SettingsOperationError,
  settingsBootstrapHasOrganization,
  settingsRouteToPath,
  type OrganizationDetail,
  type SettingsBootstrap,
  type SettingsErrorPayload,
  type SettingsPageData,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import {
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from '../client-store-lifecycle';

export type SettingsLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface SettingsBootstrapEntry {
  readonly status: SettingsLoadStatus;
  readonly data: SettingsBootstrap | null;
  readonly error: SettingsErrorPayload | null;
}

export interface SettingsPageEntry {
  readonly status: SettingsLoadStatus;
  readonly data: SettingsPageData | null;
  readonly error: SettingsErrorPayload | null;
  readonly revision: number;
}

export interface SettingsStoreState {
  readonly accountId: string | null;
  readonly bootstraps: Readonly<Record<string, SettingsBootstrapEntry>>;
  readonly pages: Readonly<Record<string, SettingsPageEntry>>;
  readonly selectedOrganizationId: string | null;
  readonly organizationDetails: Readonly<Record<string, OrganizationDetail>>;
  readonly refreshGeneration: number;
  loadBootstrap(
    organizationId?: string | null,
    options?: { force?: boolean },
  ): Promise<void>;
  loadPage(route: SettingsRoute, options?: { force?: boolean }): Promise<void>;
  prefetch(route: SettingsRoute): Promise<void>;
  hydratePage(route: SettingsRoute, data: SettingsPageData): void;
  refresh(route?: SettingsRoute): Promise<void>;
  evict(route: SettingsRoute): void;
  dropPrefetches(): void;
  rememberOrganizationDetail(
    organizationId: string,
    detail: OrganizationDetail,
  ): void;
  selectOrganization(organizationId: string | null): void;
  restoreOrganization(bootstrap: SettingsBootstrap): string | null;
}

export type SettingsStore = ClientStore<SettingsStoreState>;

export interface CreateSettingsStoreOptions {
  readonly accountId: string | null;
  readonly storage?: SettingsSelectionStorage;
  readonly initialBootstraps?: Readonly<Record<string, SettingsBootstrap>>;
  readonly initialPages?: Readonly<Record<string, SettingsPageData>>;
  readonly initialRoute?: SettingsRoute | null;
}

const IDLE_BOOTSTRAP: SettingsBootstrapEntry = {
  status: 'idle',
  data: null,
  error: null,
};

export function settingsRouteKey(route: SettingsRoute): string {
  return settingsRouteToPath(route);
}

function bootstrapKey(organizationId: string | null | undefined): string {
  return organizationId ?? '';
}

function seededBootstraps(
  bootstraps: Readonly<Record<string, SettingsBootstrap>> | undefined,
): Readonly<Record<string, SettingsBootstrapEntry>> {
  if (bootstraps === undefined) return {};
  const entries: Record<string, SettingsBootstrapEntry> = {};
  for (const [key, data] of Object.entries(bootstraps))
    entries[key] = { status: 'idle', data, error: null };
  return entries;
}

function seededPages(
  pages: Readonly<Record<string, SettingsPageData>> | undefined,
): Readonly<Record<string, SettingsPageEntry>> {
  if (pages === undefined) return {};
  const entries: Record<string, SettingsPageEntry> = {};
  for (const [key, data] of Object.entries(pages))
    entries[key] = { status: 'idle', data, error: null, revision: 0 };
  return entries;
}

function organizationDetailOf(
  page: SettingsPageData,
): OrganizationDetail | null {
  switch (page.kind) {
    case 'organization.feed':
    case 'organization.feedItem':
    case 'organization.statistics':
    case 'organization.digests':
    case 'organization.members':
    case 'organization.groups':
    case 'organization.projects':
    case 'organization.settings':
      return page.data.detail;
    case 'organization.memory.facts':
    case 'organization.memory.graph':
    case 'organization.memory.ops':
    case 'organization.memory.fact':
      return page.data.team?.detail ?? null;
    case 'organization.transcripts':
    case 'organization.transcripts.session':
      return page.data.team.detail;
    case 'organization.list':
    case 'organization.digest':
    case 'organization.member':
    case 'organization.memberDigest':
    case 'organization.invoice':
    case 'account.account':
    case 'account.profile':
    case 'account.digests':
    case 'account.digest':
    case 'account.notifications':
    case 'account.integrations':
    case 'account.git':
    case 'account.model-providers':
    case 'account.cloud-chats':
    case 'account.ai-gateway':
    case 'account.plugins':
    case 'account.mcp':
    case 'account.delegation':
    case 'account.security':
    case 'account.billing':
    case 'account.invoice':
    case 'account.labs':
    case 'account.appearance':
      return null;
  }
}

function withOrganizationDetail(
  details: Readonly<Record<string, OrganizationDetail>>,
  page: SettingsPageData,
): Readonly<Record<string, OrganizationDetail>> {
  const detail = organizationDetailOf(page);
  if (detail === null || details[detail.id] === detail) return details;
  return { ...details, [detail.id]: detail };
}

export function settingsErrorPayloadFrom(error: unknown): SettingsErrorPayload {
  if (error instanceof SettingsOperationError) return error.toPayload();
  return { code: 'failed' };
}

export function createSettingsStore(
  client: AccountOrganizationSettingsClient,
  options: CreateSettingsStoreOptions,
): SettingsStore {
  const { accountId, storage, initialBootstraps, initialPages, initialRoute } =
    options;
  const initialOrganizationId =
    accountId !== null && initialRoute?.scope === 'organization'
      ? initialRoute.organizationId
      : null;
  if (initialOrganizationId !== null && accountId !== null)
    storage?.writeOrganizationId(accountId, initialOrganizationId);
  let disposed = false;
  const bootstrapTokens = new Map<string, number>();
  const pageTokens = new Map<string, number>();
  const pageRoutes = new Map<string, SettingsRoute>();
  const prefetches = new Map<string, Promise<SettingsPageData>>();
  const prefetchTokens = new Map<string, number>();
  const prefetchedOnly = new Set<string>();
  let nextToken = 0;

  const store = create<SettingsStoreState>()((set, get) => {
    const loadBootstrap = async (
      organizationId?: string | null,
      loadOptions: { force?: boolean } = {},
    ): Promise<void> => {
      if (disposed) return;
      const key = bootstrapKey(organizationId);
      const current = get().bootstraps[key];
      if (
        !loadOptions.force &&
        current !== undefined &&
        (current.status === 'loading' || current.status === 'ready')
      )
        return;
      const token = ++nextToken;
      bootstrapTokens.set(key, token);
      set((state) => ({
        bootstraps: {
          ...state.bootstraps,
          [key]: {
            status: 'loading',
            data: state.bootstraps[key]?.data ?? null,
            error: null,
          },
        },
      }));
      try {
        const data = await client.read(
          'settings.bootstrap',
          organizationId ? { organizationId } : {},
        );
        if (disposed || bootstrapTokens.get(key) !== token) return;
        set((state) => ({
          bootstraps: {
            ...state.bootstraps,
            [key]: { status: 'ready', data, error: null },
          },
        }));
      } catch (error) {
        if (disposed || bootstrapTokens.get(key) !== token) return;
        set((state) => ({
          bootstraps: {
            ...state.bootstraps,
            [key]: {
              status: 'error',
              data: state.bootstraps[key]?.data ?? null,
              error: settingsErrorPayloadFrom(error),
            },
          },
        }));
      }
    };

    const applyPage = (key: string, data: SettingsPageData): void => {
      set((state) => ({
        pages: {
          ...state.pages,
          [key]: {
            status: 'ready',
            data,
            error: null,
            revision: (state.pages[key]?.revision ?? 0) + 1,
          },
        },
        organizationDetails: withOrganizationDetail(
          state.organizationDetails,
          data,
        ),
      }));
    };

    const loadPage = async (
      route: SettingsRoute,
      loadOptions: { force?: boolean } = {},
    ): Promise<void> => {
      if (disposed) return;
      const key = settingsRouteKey(route);
      pageRoutes.set(key, route);
      prefetchedOnly.delete(key);
      const current = get().pages[key];
      if (
        !loadOptions.force &&
        current !== undefined &&
        (current.status === 'loading' || current.status === 'ready')
      )
        return;
      const token = ++nextToken;
      pageTokens.set(key, token);
      set((state) => {
        const previous = state.pages[key];
        return {
          pages: {
            ...state.pages,
            [key]: {
              status: 'loading',
              data: previous?.data ?? null,
              error: null,
              revision: previous?.revision ?? 0,
            },
          },
        };
      });
      try {
        const pending = loadOptions.force ? undefined : prefetches.get(key);
        const data =
          pending === undefined
            ? await client.read('settings.pageData', { route })
            : await pending.catch(() =>
                client.read('settings.pageData', { route }),
              );
        if (disposed || pageTokens.get(key) !== token) return;
        applyPage(key, data);
      } catch (error) {
        if (disposed || pageTokens.get(key) !== token) return;
        const payload = settingsErrorPayloadFrom(error);
        set((state) => {
          const previous = state.pages[key];
          const keepData =
            payload.code !== 'forbidden' &&
            payload.code !== 'not_found' &&
            payload.code !== 'expired' &&
            payload.code !== 'unauthenticated';
          return {
            pages: {
              ...state.pages,
              [key]: {
                status: 'error',
                data: keepData ? (previous?.data ?? null) : null,
                error: payload,
                revision: previous?.revision ?? 0,
              },
            },
          };
        });
      }
    };

    return {
      accountId,
      bootstraps: accountId === null ? {} : seededBootstraps(initialBootstraps),
      pages: accountId === null ? {} : seededPages(initialPages),
      selectedOrganizationId: initialOrganizationId,
      organizationDetails: {},
      refreshGeneration: 0,
      loadBootstrap,
      loadPage,
      async prefetch(route): Promise<void> {
        if (disposed) return;
        const key = settingsRouteKey(route);
        const current = get().pages[key];
        if (
          prefetches.has(key) ||
          (current !== undefined &&
            (current.data !== null || current.status === 'loading'))
        )
          return;
        const token = ++nextToken;
        pageTokens.set(key, token);
        const request = client.read('settings.pageData', { route });
        prefetches.set(key, request);
        prefetchTokens.set(key, token);
        try {
          const data = await request;
          if (disposed || pageTokens.get(key) !== token) return;
          pageRoutes.set(key, route);
          applyPage(key, data);
          prefetchedOnly.add(key);
        } catch {
        } finally {
          if (prefetches.get(key) === request) {
            prefetches.delete(key);
            prefetchTokens.delete(key);
          }
        }
      },
      hydratePage(route, data): void {
        if (disposed) return;
        const key = settingsRouteKey(route);
        pageRoutes.set(key, route);
        pageTokens.set(key, ++nextToken);
        prefetchedOnly.delete(key);
        applyPage(key, data);
      },
      async refresh(route): Promise<void> {
        if (disposed) return;
        get().dropPrefetches();
        set((state) => ({
          refreshGeneration: state.refreshGeneration + 1,
        }));
        const bootstrapKeys = Object.entries(get().bootstraps).flatMap(
          ([key, entry]) => (entry.status === 'idle' ? [] : [key]),
        );
        const routes =
          route !== undefined
            ? [route]
            : Object.keys(get().pages).flatMap((key) => {
                const cached = pageRoutes.get(key);
                return cached === undefined ? [] : [cached];
              });
        await Promise.all([
          ...bootstrapKeys.map((key) =>
            loadBootstrap(key === '' ? null : key, { force: true }),
          ),
          ...routes.map((cached) => loadPage(cached, { force: true })),
        ]);
      },
      evict(route): void {
        const key = settingsRouteKey(route);
        pageTokens.delete(key);
        prefetches.delete(key);
        prefetchTokens.delete(key);
        prefetchedOnly.delete(key);
        set((state) => {
          if (!(key in state.pages)) return state;
          const pages = { ...state.pages };
          delete pages[key];
          return { pages };
        });
      },
      dropPrefetches(): void {
        prefetchTokens.forEach((token, key) => {
          if (pageTokens.get(key) === token) pageTokens.delete(key);
        });
        prefetches.clear();
        prefetchTokens.clear();
        if (prefetchedOnly.size === 0) return;
        const dropped = Array.from(prefetchedOnly);
        prefetchedOnly.clear();
        for (const key of dropped) pageTokens.delete(key);
        set((state) => {
          const pages = { ...state.pages };
          for (const key of dropped) delete pages[key];
          return { pages };
        });
      },
      rememberOrganizationDetail(organizationId, detail): void {
        if (disposed || get().organizationDetails[organizationId] === detail)
          return;
        set((state) => {
          const pages = { ...state.pages };
          for (const [key, page] of Object.entries(pages)) {
            if (
              page.data?.kind !== 'organization.members' ||
              page.data.data.detail.id !== organizationId
            )
              continue;
            pageTokens.set(key, ++nextToken);
            pages[key] = {
              ...page,
              status: 'ready',
              error: null,
              data: { ...page.data, data: { ...page.data.data, detail } },
              revision: page.revision + 1,
            };
          }
          return {
            pages,
            organizationDetails: {
              ...state.organizationDetails,
              [organizationId]: detail,
            },
          };
        });
      },
      selectOrganization(organizationId): void {
        if (disposed) return;
        set({ selectedOrganizationId: organizationId });
        if (accountId !== null)
          storage?.writeOrganizationId(accountId, organizationId);
      },
      restoreOrganization(bootstrap): string | null {
        if (accountId === null || storage === undefined) return null;
        const persisted = storage.readOrganizationId(accountId);
        if (persisted === null) return null;
        if (settingsBootstrapHasOrganization(bootstrap, persisted))
          return persisted;
        storage.writeOrganizationId(accountId, null);
        return null;
      },
    };
  });

  return Object.assign(store, {
    [CLIENT_STORE_DISPOSE]: (): void => {
      disposed = true;
      bootstrapTokens.clear();
      pageTokens.clear();
      pageRoutes.clear();
      prefetches.clear();
      prefetchTokens.clear();
      prefetchedOnly.clear();
    },
  });
}

export function selectSettingsPageAwaitsRead(
  state: SettingsStoreState,
  route: SettingsRoute,
): boolean {
  const entry = state.pages[settingsRouteKey(route)];
  return entry !== undefined && entry.data !== null && entry.revision === 0;
}

export function selectSettingsBootstrap(
  state: SettingsStoreState,
  organizationId: string | null | undefined,
): SettingsBootstrapEntry {
  return state.bootstraps[bootstrapKey(organizationId)] ?? IDLE_BOOTSTRAP;
}
