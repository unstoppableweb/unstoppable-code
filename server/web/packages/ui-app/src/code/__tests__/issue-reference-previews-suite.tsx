import {
  act,
  Profiler,
  useCallback,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  CanopyClient,
  CommandMap,
  CommandName,
  QueryMap,
  QueryName,
} from '@canopy/app-core';
import {
  CanopyClientProvider,
  CLIENT_STORE_DISPOSE,
  createLinearPreviewStore,
  issueTitleSlot,
  LINEAR_PREVIEW_CACHE_LIMITS,
  setReferenceEnrichmentModes,
  useLinearPreviewStore,
  type IssuePreviewSource,
  type LinearPreviewStoreState,
} from '@canopy/app-state';
import {
  createJiraIssueTracker,
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  AUTOMATIC_ISSUE_TRACKER_CHOICE,
  findIssueKeys,
  findIssueLink,
  JIRA_ISSUE_KEY_TOKEN,
  LINEAR_ISSUE_KEY_TOKEN,
  referenceEnrichmentModeOf,
  resolveIssueReference,
  type IssueTrackerChoice,
  type IssueKeyClaimant,
  type IssueKeyPrefixesResult,
  type IssuePreviewResult,
  type IssueReferenceRequest,
  type LinearIssuePreview,
  type ReferenceEnrichmentModes,
} from '@canopy/protocol/reference-previews';
import {
  createStoreIssueTracker,
  issueTrackerRegistry,
  LINEAR_REFERENCE_TRACKER,
  IssueReferenceRegistryProvider,
  resolveIssueKeys,
  useIssueReferenceRegistry,
  type IssuePreviewView,
  type IssueReferenceRegistry,
  type IssueReferenceTracker,
} from '../issue-reference-trackers';
import {
  AmbiguousIssueReference,
  IssueReferencePreview,
} from '../IssueReferencePreview';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const SCOPE = 'workspace-acme';

const PREVIEW: LinearIssuePreview = {
  identifier: 'CAN-1432',
  title: 'Show a preview card when hovering an issue key',
  url: 'https://linear.app/acme/issue/CAN-1432',
  description: null,
  status: 'In Progress',
  statusType: 'started',
  assignee: 'Rowan Diaz',
  assigneeAvatarUrl: null,
  project: null,
  updatedAt: '2026-12-24T09:00:00.000Z',
};

function claimant(
  id: string,
  keyPrefixes: readonly string[],
): IssueKeyClaimant {
  return {
    id,
    isIssueIdentifier: (key) => /^[A-Z][A-Z0-9]*-\d+$/.test(key),
    keyPrefixOf: (key) => key.slice(0, key.lastIndexOf('-')),
    keyPrefixes: new Set(keyPrefixes),
  };
}

interface Reads {
  readonly queries: string[];
  readonly loads: string[];
  readonly watches: string[];
}

function fixtureClient(
  reads: Reads,
  answers: Readonly<Record<string, unknown>> = {},
): CanopyClient {
  function command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']>;
  function command(name: CommandName): Promise<unknown> {
    return Promise.reject(new Error(`No command ${name}`));
  }
  function query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']>;
  function query(name: QueryName): Promise<unknown> {
    reads.queries.push(name);
    if (name === 'referencePreview.linearScope') {
      return Promise.resolve({ scope: SCOPE });
    }
    if (name in answers) return Promise.resolve(answers[name]);
    return new Promise<never>(() => undefined);
  }
  return {
    capabilities: {
      localExecution: true,
      terminalPty: true,
      fileSystemAccess: 'read-write',
      voice: false,
      settingsScope: 'full',
      pipelines: 'execute',
      routing: 'in-memory',
      overviewNotifications: false,
      referencePreviews: true,
    },
    command,
    query,
    subscribe: () => () => undefined,
  };
}

function testTracker(id: string, reads: Reads): IssueReferenceTracker {
  return {
    id,
    label: `Tracker ${id}`,
    Icon: () => <svg data-testid={`${id}-icon`} />,
    keyToken: /[A-Z]+-\d+/,
    isIssueIdentifier: (key) => /^[A-Z]+-\d+$/.test(key),
    keyPrefixOf: (key) => key.slice(0, key.lastIndexOf('-')),
    parseLink: () => null,
    freshMs: 60_000,
    titleSlot: issueTitleSlot,
    previewKey: (request) => `${id}/${request.identifier}`,
    useSelectView: (_request, select) => select(undefined),
    useLoad: () =>
      useCallback((request) => {
        reads.loads.push(`${id}:${request.identifier}`);
        return Promise.resolve(null);
      }, []),
    useWatch: () =>
      useCallback((request) => {
        reads.watches.push(`${id}:${request.identifier}`);
        return () => undefined;
      }, []),
    useEpoch: () => 0,
    useCatalog: () => IDLE_CATALOG,
  };
}

const IDLE_CATALOG = { keys: null, connected: false, pending: false };

const TASKS_SITE = 'tasks.example.com';
const TASKS_KEY = /^[A-Z]{2,8}[-_]\d{1,9}$/;

const TASKS_PREVIEW: LinearIssuePreview = {
  identifier: 'OPS_42',
  title: 'Rotate the deploy keys before the audit',
  url: 'https://tasks.example.com/browse/OPS_42',
  description: null,
  status: 'To Do',
  statusType: 'unstarted',
  assignee: 'Sam Okafor',
  assigneeAvatarUrl: null,
  project: null,
  updatedAt: '2026-12-24T08:00:00.000Z',
};

const TASKS_DESCRIPTOR: IssueTrackerProviderDescriptor = {
  id: 'tasks',
  label: 'Tasks',
  isIssueIdentifier: (value) => TASKS_KEY.test(value),
  keyPrefixOf: (identifier) =>
    TASKS_KEY.test(identifier) ? identifier.split(/[-_]/)[0] : null,
  parseLink: (url) => {
    const match =
      /^https:\/\/tasks\.example\.com\/browse\/([A-Za-z]{2,8}_\d{1,9})$/.exec(
        url,
      );
    return match
      ? { identifier: match[1].toUpperCase(), site: TASKS_SITE }
      : null;
  },
};

interface TasksServer {
  readonly reads: string[];
  readonly catalogReads: (string | null)[];
  readonly catalogs: Map<
    string | null,
    (result: IssueKeyPrefixesResult) => void
  >;
}

function tasksSource(server: TasksServer): IssuePreviewSource {
  return {
    id: 'tasks',
    freshMs: 60_000,
    perProject: true,
    isPreviewUrl: (url) => url.startsWith(`https://${TASKS_SITE}/`),
    isKeyPrefix: (value) => /^[A-Z]{2,8}$/.test(value),
    readScope: () => Promise.resolve({ scope: 'tasks-acme' }),
    read: (request: IssueReferenceRequest): Promise<IssuePreviewResult> => {
      server.reads.push(request.identifier);
      return Promise.resolve(
        request.identifier === TASKS_PREVIEW.identifier
          ? { status: 'ok', scope: 'tasks-acme', preview: TASKS_PREVIEW }
          : { status: 'unavailable', scope: 'tasks-acme' },
      );
    },
    listKeyPrefixes: (projectId) => {
      server.catalogReads.push(projectId);
      return new Promise((resolve) => server.catalogs.set(projectId, resolve));
    },
  };
}

function tasksTracker(
  store: ReturnType<typeof createLinearPreviewStore>,
): IssueReferenceTracker {
  return createStoreIssueTracker({
    descriptor: TASKS_DESCRIPTOR,
    keyToken: /[A-Za-z]{2,8}_\d{1,9}/,
    Icon: () => <svg data-testid="tasks-icon" />,
    freshMs: 60_000,
    perProject: true,
    useStore: store,
  });
}

function storeTrackers(
  store: ReturnType<typeof createLinearPreviewStore>,
): readonly IssueReferenceTracker[] {
  return [
    createStoreIssueTracker({
      descriptor: LINEAR_ISSUE_TRACKER,
      keyToken: LINEAR_ISSUE_KEY_TOKEN,
      Icon: LINEAR_REFERENCE_TRACKER.Icon,
      freshMs: LINEAR_REFERENCE_TRACKER.freshMs,
      perProject: false,
      useStore: store,
    }),
    tasksTracker(store),
  ];
}

function StoreActions({
  onLoadIssue,
}: {
  onLoadIssue: (load: LinearPreviewStoreState['loadIssue']) => void;
}): null {
  onLoadIssue(useLinearPreviewStore((state) => state.loadIssue));
  return null;
}

const COMPOUND_REQUEST: IssueReferenceRequest = { identifier: 'CAN-1432' };

function CompoundSelection(): JSX.Element {
  const { title, status } = LINEAR_REFERENCE_TRACKER.useSelectView(
    COMPOUND_REQUEST,
    (view) => ({
      title: view?.status === 'ready' ? view.preview.title : null,
      status: view?.status ?? 'none',
    }),
  );
  return (
    <output data-testid="compound-selection">
      {status}: {title}
    </output>
  );
}

function seedLinearPreview(checkedAt: number): void {
  localStorage.setItem(
    'canopy.referencePreviews.v1',
    JSON.stringify({
      scope: SCOPE,
      entries: [
        {
          scope: SCOPE,
          key: '*/CAN-1432',
          checkedAt,
          usedAt: checkedAt,
          preview: PREVIEW,
        },
      ],
    }),
  );
}

function KeyResolutions({
  keys,
  projectId,
}: {
  keys: readonly string[];
  projectId: string | null;
}): JSX.Element {
  const registry = useIssueReferenceRegistry();
  const catalogs = registry.useCatalogs(() => true, projectId);
  const resolved = resolveIssueKeys(
    keys,
    registry.trackers,
    catalogs,
    registry.useChoice(projectId),
  );
  return (
    <output data-testid="key-resolutions">
      {resolved === null ? 'holding' : JSON.stringify([...resolved])}
    </output>
  );
}

export function registerIssueReferencePreviewsSuite(): void {
  describe('Provider-neutral issue references (CAN-11059)', () => {
    let container: HTMLDivElement;
    let root: Root;
    let reads: Reads;

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['queueMicrotask'] });
      localStorage.clear();
      reads = { queries: [], loads: [], watches: [] };
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      document.body.innerHTML = '';
      localStorage.clear();
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    function render(
      node: ReactNode,
      registry?: IssueReferenceRegistry,
      answers?: Readonly<Record<string, unknown>>,
    ): void {
      const client = fixtureClient(reads, answers);
      act(() => {
        root.render(
          <CanopyClientProvider client={client}>
            {registry ? (
              <IssueReferenceRegistryProvider registry={registry}>
                {node}
              </IssueReferenceRegistryProvider>
            ) : (
              node
            )}
          </CanopyClientProvider>,
        );
      });
    }

    function hover(element: Element | null | undefined): void {
      act(() => {
        element?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
    }

    async function settle(ms = 500): Promise<void> {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    }

    it('resolves a reference by link, then project tracker, then organization default, then the only claimant', () => {
      const alpha = claimant('alpha', ['CAN', 'OPS']);
      const beta = claimant('beta', ['CAN', 'BET']);
      const providers = [alpha, beta];
      const resolve = (
        candidate: Parameters<typeof resolveIssueReference>[0],
        choice = AUTOMATIC_ISSUE_TRACKER_CHOICE,
      ): ReturnType<typeof resolveIssueReference> =>
        resolveIssueReference(candidate, providers, choice);

      expect(
        resolve(
          { kind: 'link', providerId: 'beta' },
          { project: 'alpha', organization: 'alpha' },
        ),
      ).toEqual({ kind: 'provider', providerId: 'beta' });
      expect(resolve({ kind: 'link', providerId: 'gamma' })).toBeNull();

      expect(
        resolve(
          { kind: 'key', key: 'CAN-1' },
          { project: 'beta', organization: 'alpha' },
        ),
      ).toEqual({ kind: 'provider', providerId: 'beta' });
      expect(
        resolve(
          { kind: 'key', key: 'CAN-1' },
          { project: null, organization: 'alpha' },
        ),
      ).toEqual({ kind: 'provider', providerId: 'alpha' });
      expect(
        resolve(
          { kind: 'key', key: 'OPS-1' },
          { project: 'beta', organization: 'alpha' },
        ),
      ).toBeNull();

      expect(resolve({ kind: 'key', key: 'OPS-1' })).toEqual({
        kind: 'provider',
        providerId: 'alpha',
      });
      expect(resolve({ kind: 'key', key: 'BET-1' })).toEqual({
        kind: 'provider',
        providerId: 'beta',
      });
      expect(resolve({ kind: 'key', key: 'ZZZ-1' })).toBeNull();
      expect(resolve({ kind: 'key', key: 'CAN-1' })).toEqual({
        kind: 'ambiguous',
        providerIds: ['alpha', 'beta'],
      });
    });

    it('shows a key two trackers claim as a neutral chip and reads nothing until one is picked', async () => {
      const alpha = testTracker('alpha', reads);
      const beta = testTracker('beta', reads);
      render(
        <p>
          See{' '}
          <AmbiguousIssueReference
            providerIds={['alpha', 'beta']}
            identifier="CAN-1432"
          >
            CAN-1432
          </AmbiguousIssueReference>
        </p>,
        issueTrackerRegistry([alpha, beta]),
      );
      await settle();

      const chip = container.querySelector<HTMLElement>(
        '[data-testid="issue-reference-ambiguous"]',
      );
      expect(chip?.textContent).toBe('CAN-1432');
      expect(chip?.querySelector('svg')).toBeNull();
      expect(chip?.tabIndex).toBe(0);
      expect(chip?.getAttribute('aria-description')).toBe(
        'More than one issue tracker has this key',
      );
      expect(reads).toEqual({ queries: [], loads: [], watches: [] });

      hover(chip);
      await settle();
      const list = document.querySelector(
        '[data-testid="issue-reference-trackers"]',
      );
      expect(
        [...(list?.querySelectorAll('button') ?? [])].map(
          (button) => button.textContent,
        ),
      ).toEqual(['Tracker alpha', 'Tracker beta']);
      expect(reads).toEqual({ queries: [], loads: [], watches: [] });

      const pick = [...(list?.querySelectorAll('button') ?? [])].find(
        (button) => button.textContent === 'Tracker beta',
      );
      act(() => pick?.click());
      await settle();
      expect(reads.loads).toEqual(['beta:CAN-1432']);
      expect(reads.watches).toEqual([]);
      expect(reads.queries).toEqual([]);
      expect(
        document.querySelector('[data-testid="beta-issue-preview-skeleton"]'),
      ).not.toBeNull();

      act(() => {
        chip?.dispatchEvent(
          new MouseEvent('mouseout', {
            bubbles: true,
            relatedTarget: document.body,
          }),
        );
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2000);
      });
      expect(
        document.querySelector('[data-testid="beta-issue-preview-skeleton"]'),
      ).toBeNull();
      hover(chip);
      await settle();
      expect(
        document.querySelector('[data-testid="issue-reference-trackers"]'),
      ).not.toBeNull();
      expect(reads.loads).toEqual(['beta:CAN-1432']);
    });

    it('opens the tracker list from the keyboard and moves focus into it', async () => {
      const errors = jest.spyOn(console, 'error');
      const alpha = testTracker('alpha', reads);
      const beta = testTracker('beta', reads);
      render(
        <p>
          <AmbiguousIssueReference
            providerIds={['alpha', 'beta']}
            identifier="CAN-1432"
          >
            CAN-1432
          </AmbiguousIssueReference>
        </p>,
        issueTrackerRegistry([alpha, beta]),
      );
      await settle();

      const chip = container.querySelector<HTMLElement>(
        '[data-testid="issue-reference-ambiguous"]',
      );
      act(() => chip?.focus());
      act(() => {
        chip?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      await settle();

      const focused = document.activeElement;
      expect(focused?.textContent).toBe('Tracker alpha');
      expect(
        document
          .querySelector('[data-testid="issue-reference-trackers"]')
          ?.contains(focused ?? null),
      ).toBe(true);
      expect(reads).toEqual({ queries: [], loads: [], watches: [] });
      expect(errors).not.toHaveBeenCalled();
    });

    it('does not re-render a chip when only its cached view refreshes', () => {
      let view: Extract<IssuePreviewView, { status: 'ready' }> = {
        status: 'ready',
        preview: PREVIEW,
        checkedAt: NOW,
        refreshing: false,
      };
      const listeners = new Set<() => void>();
      const subscribe = (listener: () => void): (() => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };
      const setView = (next: typeof view): void => {
        view = next;
        listeners.forEach((listener) => listener());
      };
      const tracker: IssueReferenceTracker = {
        ...testTracker('alpha', reads),
        useSelectView: (_request, select) =>
          useSyncExternalStore(subscribe, () => select(view)),
      };
      let commits = 0;
      render(
        <Profiler id="chip" onRender={() => (commits += 1)}>
          <IssueReferencePreview providerId="alpha" identifier="CAN-1432">
            CAN-1432
          </IssueReferencePreview>
        </Profiler>,
        issueTrackerRegistry([tracker]),
      );
      expect(container.textContent).toContain(PREVIEW.title);

      commits = 0;
      act(() => setView({ ...view, refreshing: true }));
      act(() => setView({ ...view, refreshing: false, checkedAt: NOW + 1 }));
      expect(commits).toBe(0);

      act(() =>
        setView({ ...view, preview: { ...PREVIEW, title: 'Renamed issue' } }),
      );
      expect(container.textContent).toContain('Renamed issue');
    });

    it('does not re-render a Linear chip when the store refreshes an unchanged issue (CAN-11105)', async () => {
      const { freshMs } = LINEAR_PREVIEW_CACHE_LIMITS;
      seedLinearPreview(NOW - freshMs - 1);
      let answer: (preview: LinearIssuePreview) => void = () => undefined;
      const answers = {
        get 'referencePreview.linearIssue'(): Promise<IssuePreviewResult> {
          return new Promise((resolve) => {
            answer = (preview): void =>
              resolve({ status: 'ok', scope: SCOPE, preview });
          });
        },
      };
      let load: LinearPreviewStoreState['loadIssue'] = () =>
        Promise.resolve(null);
      let commits = 0;
      render(
        <>
          <StoreActions onLoadIssue={(next) => (load = next)} />
          <Profiler id="chip" onRender={() => (commits += 1)}>
            <IssueReferencePreview providerId="linear" identifier="CAN-1432">
              CAN-1432
            </IssueReferencePreview>
          </Profiler>
        </>,
        undefined,
        answers,
      );
      await settle();
      expect(container.textContent).toContain(PREVIEW.title);

      const refresh = async (preview: LinearIssuePreview): Promise<void> => {
        reads.queries.length = 0;
        let refreshed: unknown;
        await act(async () => {
          void load('linear', COMPOUND_REQUEST).then((result) => {
            refreshed = result;
          });
          await jest.advanceTimersByTimeAsync(500);
        });
        expect(reads.queries).toContain('referencePreview.linearIssue');
        await act(async () => {
          answer(preview);
          await jest.advanceTimersByTimeAsync(500);
        });
        expect(refreshed).toEqual(preview);
      };

      commits = 0;
      await refresh({ ...PREVIEW });
      expect(commits).toBe(0);

      await settle(freshMs + 1);
      await refresh({ ...PREVIEW, title: 'Renamed issue' });
      expect(container.textContent).toContain('Renamed issue');
    });

    it('accepts a selector that builds a new object from the Linear store (CAN-11105)', async () => {
      seedLinearPreview(NOW - 60_000);
      render(<CompoundSelection />);
      await settle();
      expect(
        container.querySelector('[data-testid="compound-selection"]')
          ?.textContent,
      ).toBe(`ready: ${PREVIEW.title}`);
    });

    it('still shows a Linear preview cached before the upgrade', async () => {
      seedLinearPreview(NOW - 60_000);
      render(
        <p>
          Started on{' '}
          <IssueReferencePreview providerId="linear" identifier="CAN-1432">
            CAN-1432
          </IssueReferencePreview>
        </p>,
      );
      await settle();

      expect(LINEAR_REFERENCE_TRACKER.id).toBe('linear');
      const chip = container.querySelector<HTMLElement>(
        '[data-testid="linear-reference"]',
      );
      expect(
        container.querySelector('[data-testid="linear-reference-title"]')
          ?.textContent,
      ).toBe(PREVIEW.title);
      expect(reads.queries).not.toContain('referencePreview.linearIssue');

      hover(chip);
      await settle();
      const card = document.querySelector(
        '[data-testid="linear-issue-preview-card"]',
      );
      expect(card?.textContent).toContain(PREVIEW.title);
      expect(card?.textContent).toContain('In Progress');
      expect(card?.textContent).toContain('Rowan Diaz');
    });

    it('shows a Jira issue with its logo, title and card once Jira is one of the trackers (CAN-11062)', async () => {
      const preview: LinearIssuePreview = {
        ...PREVIEW,
        identifier: 'OPS-7',
        title: 'Rotate the deploy keys',
        url: 'https://acme.atlassian.net/browse/OPS-7',
      };
      const jira = createStoreIssueTracker({
        descriptor: createJiraIssueTracker([
          { site: 'acme.atlassian.net', linkHost: 'issues.acme.example' },
        ]),
        keyToken: JIRA_ISSUE_KEY_TOKEN,
        Icon: () => <svg data-testid="jira-icon" />,
        freshMs: LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
        perProject: true,
        useStore: useLinearPreviewStore,
      });
      const link = jira.parseLink('https://issues.acme.example/browse/OPS-7');
      expect(link).toEqual({
        identifier: 'OPS-7',
        site: 'acme.atlassian.net',
      });
      render(
        <IssueReferencePreview
          providerId="jira"
          identifier="OPS-7"
          site={link?.site}
        >
          OPS-7
        </IssueReferencePreview>,
        issueTrackerRegistry([LINEAR_REFERENCE_TRACKER, jira]),
        {
          'referencePreview.issue': { status: 'ok', scope: 'acme', preview },
          'referencePreview.issueKeys': {
            status: 'ok',
            scope: 'acme',
            keys: ['OPS'],
            fetchedAt: NOW,
          },
        },
      );
      await settle();
      const chip = container.querySelector('[data-testid="jira-reference"]');
      expect(chip?.querySelector('[data-testid="jira-icon"]')).not.toBeNull();
      hover(chip);
      await settle();
      expect(chip?.textContent).toContain(preview.title);
      expect(
        document.querySelector('[data-testid="jira-issue-preview-card"]')
          ?.textContent,
      ).toContain('Rowan Diaz');
      expect(reads.queries).not.toContain('referencePreview.linearIssue');
    });
  });

  describe('Issue references for a second tracker (CAN-11103)', () => {
    let container: HTMLDivElement;
    let root: Root;
    let reads: Reads;
    let server: TasksServer;
    let stores: ReturnType<typeof createLinearPreviewStore>[];

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['queueMicrotask'] });
      localStorage.clear();
      reads = { queries: [], loads: [], watches: [] };
      stores = [];
      server = { reads: [], catalogReads: [], catalogs: new Map() };
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      stores.forEach((store) => store[CLIENT_STORE_DISPOSE]?.());
      container.remove();
      document.body.innerHTML = '';
      localStorage.clear();
      setReferenceEnrichmentModes({ linear: 'replace', github: 'replace' });
      jest.useRealTimers();
    });

    function storeFor(
      client: CanopyClient,
      sources: readonly IssuePreviewSource[] = [tasksSource(server)],
    ): ReturnType<typeof createLinearPreviewStore> {
      const store = createLinearPreviewStore(
        client,
        { now: () => Date.now(), storage: () => localStorage },
        { issueSources: sources },
      );
      stores.push(store);
      return store;
    }

    function render(
      node: ReactNode,
      answers: Readonly<Record<string, unknown>> = {},
      sources?: readonly IssuePreviewSource[],
    ): ReturnType<typeof createLinearPreviewStore> {
      const client = fixtureClient(reads, answers);
      const store = storeFor(client, sources);
      act(() => {
        root.render(
          <CanopyClientProvider client={client}>
            <IssueReferenceRegistryProvider
              registry={issueTrackerRegistry(storeTrackers(store))}
            >
              {node}
            </IssueReferenceRegistryProvider>
          </CanopyClientProvider>,
        );
      });
      return store;
    }

    async function settle(ms = 500): Promise<void> {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    }

    it("finds a registered tracker's own key and link shapes next to Linear's", () => {
      const trackers = [
        LINEAR_REFERENCE_TRACKER,
        tasksTracker(storeFor(fixtureClient(reads))),
      ];
      const text =
        'Ship CAN-1432 with OPS_42, not ops/OPS_43 or OPS_44.md or a.CAN-9';

      expect(findIssueKeys(text, trackers)).toEqual([
        { start: 5, end: 13, identifier: 'CAN-1432' },
        { start: 19, end: 25, identifier: 'OPS_42' },
      ]);
      expect(findIssueKeys(text, [LINEAR_REFERENCE_TRACKER])).toEqual([
        { start: 5, end: 13, identifier: 'CAN-1432' },
      ]);
      expect(
        findIssueLink('https://tasks.example.com/browse/ops_42', trackers),
      ).toEqual({
        providerId: 'tasks',
        identifier: 'OPS_42',
        site: TASKS_SITE,
      });
      expect(
        findIssueLink(
          'https://linear.app/acme/issue/CAN-1432/rotate',
          trackers,
        ),
      ).toEqual({ providerId: 'linear', identifier: 'CAN-1432', site: 'acme' });
      expect(
        findIssueLink('https://www.linear.app/acme/issue/CAN-1432', trackers),
      ).toEqual({ providerId: 'linear', identifier: 'CAN-1432', site: 'acme' });
      for (const href of [
        'https://tasks.example.com/browse/OPS_42)',
        'https://user@tasks.example.com/browse/OPS_42',
        'https://tasks.example.com:8443/browse/OPS_42',
        'https://linear.app.evil.test/acme/issue/CAN-1432',
        'ftp://linear.app/acme/issue/CAN-1432',
      ]) {
        expect(findIssueLink(href, trackers)).toBeNull();
      }
    });

    it("reads, caches and shows a second tracker's preview, then shows it again after a restart without a read", async () => {
      seedLinearPreview(NOW - 60_000);
      render(
        <p>
          <IssueReferencePreview providerId="tasks" identifier="OPS_42">
            OPS_42
          </IssueReferencePreview>{' '}
          <IssueReferencePreview providerId="linear" identifier="CAN-1432">
            CAN-1432
          </IssueReferencePreview>
        </p>,
      );
      await settle();
      expect(
        container.querySelector('[data-testid="linear-reference-title"]')
          ?.textContent,
      ).toBe(PREVIEW.title);

      const chip = container.querySelector<HTMLElement>(
        '[data-testid="tasks-reference"]',
      );
      act(() => {
        chip?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      await settle();
      const card = document.querySelector(
        '[data-testid="tasks-issue-preview-card"]',
      );
      expect(card?.textContent).toContain(TASKS_PREVIEW.title);
      expect(card?.textContent).toContain('Sam Okafor');
      expect(server.reads).toEqual(['OPS_42']);
      expect(reads.queries).not.toContain('referencePreview.linearIssue');

      await settle(5_000);
      const saved: unknown = JSON.parse(
        localStorage.getItem('canopy.referencePreviews.v1') ?? '{}',
      );
      expect(saved).toMatchObject({
        scope: SCOPE,
        issueScopes: { tasks: 'tasks-acme' },
      });
      const entries: unknown = Reflect.get(Object(saved), 'entries');
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider: 'linear',
            key: '*/CAN-1432',
          }),
          expect.objectContaining({
            provider: 'tasks',
            key: 'tasks:*/OPS_42',
            scope: 'tasks-acme',
          }),
        ]),
      );

      act(() => root.unmount());
      root = createRoot(container);
      server.reads.length = 0;
      render(
        <p>
          <IssueReferencePreview providerId="tasks" identifier="OPS_42">
            OPS_42
          </IssueReferencePreview>
        </p>,
      );
      await settle();
      expect(
        container.querySelector('[data-testid="tasks-reference-title"]')
          ?.textContent,
      ).toBe(TASKS_PREVIEW.title);
      expect(server.reads).toEqual([]);
    });

    it("follows each tracker's own enrichment mode, with Linear's setting kept as its alias", async () => {
      const modes: ReferenceEnrichmentModes = {
        linear: 'replace',
        github: 'hover',
        issueTrackers: { tasks: 'off' },
        otherIssueTrackers: 'hover',
      };
      expect(referenceEnrichmentModeOf(modes, 'linear')).toBe('replace');
      expect(referenceEnrichmentModeOf(modes, 'tasks')).toBe('off');
      expect(referenceEnrichmentModeOf(modes, 'jira')).toBe('hover');
      expect(
        referenceEnrichmentModeOf({ linear: 'off', github: 'hover' }, 'tasks'),
      ).toBe('off');

      const store = render(<p />, {
        'referencePreview.linearIssue': {
          status: 'ok',
          scope: SCOPE,
          preview: PREVIEW,
        },
      });
      setReferenceEnrichmentModes(modes);
      let tasks: unknown = 'unread';
      let linear: unknown = 'unread';
      await act(async () => {
        tasks = await store
          .getState()
          .loadIssue('tasks', { identifier: 'OPS_42' });
        linear = await store
          .getState()
          .loadIssue('linear', { identifier: 'CAN-1432' });
      });
      expect(tasks).toBeNull();
      expect(server.reads).toEqual([]);
      expect(linear).toEqual(PREVIEW);
      expect(reads.queries).toContain('referencePreview.linearIssue');

      setReferenceEnrichmentModes({
        ...modes,
        issueTrackers: { tasks: 'replace' },
      });
      await act(async () => {
        tasks = await store
          .getState()
          .loadIssue('tasks', { identifier: 'OPS_42' });
      });
      expect(tasks).toEqual(TASKS_PREVIEW);
      expect(server.reads).toEqual(['OPS_42']);
    });

    const LINEAR_TEAMS = {
      status: 'ok',
      scope: SCOPE,
      keys: ['CAN'],
      fetchedAt: NOW,
    };
    const LINEAR_ONLY = JSON.stringify([
      ['CAN-1432', { kind: 'provider', providerId: 'linear' }],
    ]);

    function resolutions(): string | null | undefined {
      return container.querySelector('[data-testid="key-resolutions"]')
        ?.textContent;
    }

    function savedCache(): Record<string, unknown> {
      const saved: unknown = JSON.parse(
        localStorage.getItem('canopy.referencePreviews.v1') ?? '{}',
      );
      return typeof saved === 'object' && saved !== null
        ? Object.fromEntries(Object.entries(saved))
        : {};
    }

    it("keeps chips steady while an excluded tracker's catalog refreshes (CAN-11135)", async () => {
      render(
        <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-1" />,
        { 'referencePreview.linearTeams': LINEAR_TEAMS },
      );
      await settle();
      act(() => {
        server.catalogs.get('project-1')?.({ status: 'excluded' });
      });
      await settle();
      expect(resolutions()).toBe(LINEAR_ONLY);

      await settle(60_000);
      expect(server.catalogReads).toEqual(['project-1', 'project-1']);
      expect(resolutions()).toBe(LINEAR_ONLY);

      act(() => {
        server.catalogs.get('project-1')?.({ status: 'excluded' });
      });
      await settle();
      expect(resolutions()).toBe(LINEAR_ONLY);
    });

    it('keeps chips steady while a failing tracker retries its catalog (CAN-11135)', async () => {
      render(
        <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-1" />,
        { 'referencePreview.linearTeams': LINEAR_TEAMS },
      );
      await settle();
      act(() => {
        server.catalogs.get('project-1')?.({
          status: 'failed',
          scope: 'tasks-acme',
        });
      });
      await settle();
      expect(resolutions()).toBe(LINEAR_ONLY);

      await settle(LINEAR_PREVIEW_CACHE_LIMITS.negativeMs);
      expect(server.catalogReads).toEqual(['project-1', 'project-1']);
      expect(resolutions()).toBe(LINEAR_ONLY);

      act(() => {
        server.catalogs.get('project-1')?.({
          status: 'ok',
          scope: 'tasks-acme',
          keys: ['OPS'],
          fetchedAt: Date.now(),
        });
      });
      await settle();
      expect(JSON.parse(resolutions() ?? 'null')).toEqual([
        ['CAN-1432', { kind: 'provider', providerId: 'linear' }],
        ['OPS_42', { kind: 'provider', providerId: 'tasks' }],
      ]);
    });

    it('stops holding chips for a tracker whose catalog read never answers (CAN-11135)', async () => {
      render(
        <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-1" />,
        { 'referencePreview.linearTeams': LINEAR_TEAMS },
      );
      await settle();
      expect(resolutions()).toBe('holding');

      await settle(LINEAR_PREVIEW_CACHE_LIMITS.catalogReadMs);
      expect(resolutions()).toBe(LINEAR_ONLY);
      expect(server.catalogReads).toEqual(['project-1']);

      act(() => {
        server.catalogs.get('project-1')?.({
          status: 'ok',
          scope: 'tasks-acme',
          keys: ['OPS'],
          fetchedAt: Date.now(),
        });
      });
      await settle();
      expect(JSON.parse(resolutions() ?? 'null')).toEqual([
        ['CAN-1432', { kind: 'provider', providerId: 'linear' }],
        ['OPS_42', { kind: 'provider', providerId: 'tasks' }],
      ]);
    });

    it('keeps one catalog read open for a tracker that never answers, and uses its late answer (CAN-11062)', async () => {
      render(
        <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-1" />,
        { 'referencePreview.linearTeams': LINEAR_TEAMS },
        [
          {
            ...tasksSource(server),
            freshMs: LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
          },
        ],
      );
      const { catalogReadMs, negativeMs } = LINEAR_PREVIEW_CACHE_LIMITS;
      await settle(catalogReadMs);
      expect(server.catalogReads).toEqual(['project-1']);
      await settle(negativeMs + catalogReadMs);
      expect(resolutions()).toBe(LINEAR_ONLY);
      await settle(negativeMs / 2);
      expect(server.catalogReads).toEqual(['project-1']);

      act(() => {
        server.catalogs.get('project-1')?.({
          status: 'ok',
          scope: 'tasks-acme',
          keys: ['OPS'],
          fetchedAt: Date.now(),
        });
      });
      await settle();
      expect(JSON.parse(resolutions() ?? 'null')).toEqual([
        ['CAN-1432', { kind: 'provider', providerId: 'linear' }],
        ['OPS_42', { kind: 'provider', providerId: 'tasks' }],
      ]);
    });

    it('refuses a tracker whose key pattern carries regex flags or anchors (CAN-11135)', () => {
      const shaped = (keyToken: RegExp): IssueReferenceTracker => ({
        ...testTracker('alpha', reads),
        keyToken,
      });
      for (const keyToken of [
        /[A-Z]+-\d+/i,
        /[A-Z]+-\d+/g,
        /^[A-Z]+-\d+/,
        /[A-Z]+-\d+$/,
        /\b[A-Z]+-\d+/,
        /([A-Z])\1-\d+/,
        /(?<letter>[A-Z])\k<letter>-\d+/,
      ]) {
        expect(() => issueTrackerRegistry([shaped(keyToken)])).toThrow(
          'Invalid issue key pattern for tracker: alpha',
        );
      }
      expect(
        issueTrackerRegistry([
          LINEAR_REFERENCE_TRACKER,
          shaped(/[^a-z$]{2,8}\$\^-\d+/),
        ]).trackers,
      ).toHaveLength(2);
    });

    it("keeps a tracker's cached previews and catalogs while it isn't registered (CAN-11135)", async () => {
      const ticketsPreview = {
        ...TASKS_PREVIEW,
        identifier: 'TIX-7',
        url: 'https://tickets.example.com/TIX-7',
      };
      const ticketsEntry = {
        provider: 'tickets',
        scope: 'tickets-acme',
        key: 'tickets:*/TIX-7',
        checkedAt: NOW - 60_000,
        usedAt: NOW - 60_000,
        preview: ticketsPreview,
      };
      const ticketsCatalog = {
        scope: 'tickets-acme',
        keys: ['TIX'],
        checkedAt: NOW - 60_000,
      };
      localStorage.setItem(
        'canopy.referencePreviews.v1',
        JSON.stringify({
          scope: SCOPE,
          issueScopes: { tickets: 'tickets-acme' },
          entries: [ticketsEntry],
          issueCatalogs: {
            'tickets\u0000project-1': ticketsCatalog,
            'tickets\u0000project-2': {
              ...ticketsCatalog,
              checkedAt: NOW - LINEAR_PREVIEW_CACHE_LIMITS.retentionMs - 1,
            },
          },
        }),
      );
      const store = render(<p />, {
        'referencePreview.linearIssue': {
          status: 'ok',
          scope: SCOPE,
          preview: PREVIEW,
        },
      });
      await act(async () => {
        await store.getState().loadIssue('linear', { identifier: 'CAN-1432' });
      });
      await settle(5_000);
      const saved = savedCache();
      expect(saved.issueScopes).toEqual({ tickets: 'tickets-acme' });
      expect(saved.issueCatalogs).toEqual({
        'tickets\u0000project-1': ticketsCatalog,
      });
      expect(saved.entries).toEqual(
        expect.arrayContaining([
          ticketsEntry,
          expect.objectContaining({ key: '*/CAN-1432' }),
        ]),
      );

      const tickets: IssuePreviewSource = {
        ...tasksSource(server),
        id: 'tickets',
        isPreviewUrl: (url) => url.startsWith('https://tickets.example.com/'),
      };
      const restarted = storeFor(fixtureClient(reads), [tickets]);
      expect(
        restarted.getState().issueViews.tickets?.['tickets:*/TIX-7'],
      ).toMatchObject({ status: 'ready', preview: ticketsPreview });
    });

    it("saves Linear previews however large the other trackers' catalogs are (CAN-11135)", async () => {
      const keys = Array.from({ length: 5000 }, (_, index) =>
        Array.from(
          index.toString(26).padStart(7, '0'),
          (digit) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[parseInt(digit, 26)],
        ).join(''),
      );
      const issueCatalogs = Object.fromEntries(
        Array.from({ length: 64 }, (_, index) => [
          `tasks\u0000project-${index}`,
          { scope: 'tasks-acme', keys, checkedAt: NOW - index },
        ]),
      );
      localStorage.setItem(
        'canopy.referencePreviews.v1',
        JSON.stringify({
          scope: SCOPE,
          issueScopes: { tasks: 'tasks-acme' },
          entries: [],
          issueCatalogs,
        }),
      );
      const store = render(<p />, {
        'referencePreview.linearIssue': {
          status: 'ok',
          scope: SCOPE,
          preview: PREVIEW,
        },
      });
      await act(async () => {
        await store.getState().loadIssue('linear', { identifier: 'CAN-1432' });
      });
      await settle(5_000);
      const raw = localStorage.getItem('canopy.referencePreviews.v1') ?? '';
      expect(raw.length).toBeLessThanOrEqual(
        LINEAR_PREVIEW_CACHE_LIMITS.maxSerializedChars,
      );
      const saved = savedCache();
      expect(saved.entries).toEqual([
        expect.objectContaining({ provider: 'linear', key: '*/CAN-1432' }),
      ]);
      const catalogs: unknown = saved.issueCatalogs;
      const kept =
        typeof catalogs === 'object' && catalogs !== null
          ? Object.keys(catalogs)
          : [];
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(64);
      expect(kept[0]).toBe('tasks\u0000project-0');
    });

    it('refreshes only the catalogs on screen when the connection comes back (CAN-11135)', async () => {
      localStorage.setItem(
        'canopy.referencePreviews.v1',
        JSON.stringify({
          scope: SCOPE,
          issueScopes: { tasks: 'tasks-old' },
          entries: [],
        }),
      );
      let confirmScope: (scope: { scope: string }) => void = () => undefined;
      const tasks: IssuePreviewSource = {
        ...tasksSource(server),
        readScope: () =>
          new Promise((resolve) => {
            confirmScope = resolve;
          }),
      };
      const client = fixtureClient(reads, {
        'referencePreview.linearTeams': LINEAR_TEAMS,
      });
      const store = storeFor(client, [tasks]);
      const show = (projectId: string): void =>
        act(() => {
          root.render(
            <CanopyClientProvider client={client}>
              <IssueReferenceRegistryProvider
                registry={issueTrackerRegistry(storeTrackers(store))}
              >
                <KeyResolutions keys={['OPS_42']} projectId={projectId} />
              </IssueReferenceRegistryProvider>
            </CanopyClientProvider>,
          );
        });
      show('project-2');
      await settle();
      show('project-1');
      await settle();
      expect(server.catalogReads).toEqual(['project-2', 'project-1']);

      await act(async () => {
        confirmScope({ scope: 'tasks-acme' });
        await jest.advanceTimersByTimeAsync(500);
      });
      expect(server.catalogReads).toEqual([
        'project-2',
        'project-1',
        'project-1',
      ]);
    });

    it("holds keys until every tracker's catalog loads, reads a catalog per project, and never lets an excluded tracker claim a key", async () => {
      const linearTeams = {
        status: 'ok',
        scope: SCOPE,
        keys: ['CAN'],
        fetchedAt: NOW,
      };
      render(
        <>
          <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-1" />
        </>,
        { 'referencePreview.linearTeams': linearTeams },
      );
      await settle();
      const output = (): string | null | undefined =>
        container.querySelector('[data-testid="key-resolutions"]')?.textContent;
      expect(reads.queries).toContain('referencePreview.linearTeams');
      expect(server.catalogReads).toEqual(['project-1']);
      expect(output()).toBe('holding');

      act(() => {
        server.catalogs.get('project-1')?.({
          status: 'ok',
          scope: 'tasks-acme',
          keys: ['CAN', 'OPS'],
          fetchedAt: NOW,
        });
      });
      await settle();
      expect(JSON.parse(output() ?? 'null')).toEqual([
        ['CAN-1432', { kind: 'ambiguous', providerIds: ['linear', 'tasks'] }],
        ['OPS_42', { kind: 'provider', providerId: 'tasks' }],
      ]);

      act(() => root.unmount());
      root = createRoot(container);
      render(
        <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-2" />,
        { 'referencePreview.linearTeams': linearTeams },
      );
      await settle();
      expect(server.catalogReads).toEqual(['project-1', 'project-2']);
      expect(output()).toBe('holding');
      act(() => {
        server.catalogs.get('project-2')?.({ status: 'excluded' });
      });
      await settle();
      expect(JSON.parse(output() ?? 'null')).toEqual([
        ['CAN-1432', { kind: 'provider', providerId: 'linear' }],
      ]);
    });

    it('resolves a key with the project’s tracker, and leaves one it doesn’t claim as plain text (CAN-11066)', async () => {
      const client = fixtureClient(reads, {
        'referencePreview.linearTeams': LINEAR_TEAMS,
      });
      const store = storeFor(client);
      const choices: Readonly<Record<string, IssueTrackerChoice | null>> = {
        unreadable: null,
        'uses-tasks': { project: 'tasks', organization: 'linear' },
        'uses-linear': { project: 'linear', organization: null },
      };
      const registry = issueTrackerRegistry(storeTrackers(store), (projectId) =>
        projectId !== null && projectId in choices
          ? choices[projectId]
          : AUTOMATIC_ISSUE_TRACKER_CHOICE,
      );
      const resolve = async (projectId: string): Promise<string | null> => {
        act(() => root.unmount());
        root = createRoot(container);
        act(() => {
          root.render(
            <CanopyClientProvider client={client}>
              <IssueReferenceRegistryProvider registry={registry}>
                <KeyResolutions
                  keys={['CAN-1432', 'OPS_42']}
                  projectId={projectId}
                />
              </IssueReferenceRegistryProvider>
            </CanopyClientProvider>,
          );
        });
        await settle();
        act(() => {
          server.catalogs.get(projectId)?.({
            status: 'ok',
            scope: 'tasks-acme',
            keys: ['CAN', 'OPS'],
            fetchedAt: NOW,
          });
        });
        await settle();
        return (
          container.querySelector('[data-testid="key-resolutions"]')
            ?.textContent ?? null
        );
      };
      const tasks = { kind: 'provider', providerId: 'tasks' };
      const linear = { kind: 'provider', providerId: 'linear' };
      const shown = (resolutions: readonly unknown[]): string =>
        JSON.stringify(resolutions);
      await expect(resolve('uses-tasks')).resolves.toBe(
        shown([
          ['CAN-1432', tasks],
          ['OPS_42', tasks],
        ]),
      );
      await expect(resolve('uses-linear')).resolves.toBe(
        shown([['CAN-1432', linear]]),
      );
      await expect(resolve('no-choice')).resolves.toBe(
        shown([
          ['CAN-1432', { kind: 'ambiguous', providerIds: ['linear', 'tasks'] }],
          ['OPS_42', tasks],
        ]),
      );
      await expect(resolve('unreadable')).resolves.toBe('holding');
    });
  });
}
