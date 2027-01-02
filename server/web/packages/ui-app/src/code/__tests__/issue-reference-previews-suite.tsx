import { act, useCallback, type JSX, type ReactNode } from 'react';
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
  type IssuePreviewSource,
} from '@canopy/app-state';
import {
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  AUTOMATIC_ISSUE_TRACKER_CHOICE,
  findIssueKeys,
  findIssueLink,
  LINEAR_ISSUE_KEY_TOKEN,
  resolveIssueReference,
  referenceEnrichmentModeOf,
  type IssueTrackerChoice,
  type IssueKeyClaimant,
  type IssueKeyPrefixesResult,
  type IssuePreviewResult,
  type IssueReferenceRequest,
  type LinearIssuePreview,
} from '@canopy/protocol/reference-previews';
import {
  createStoreIssueTracker,
  issueTrackerRegistry,
  LINEAR_REFERENCE_TRACKER,
  IssueReferenceRegistryProvider,
  resolveIssueKeys,
  useIssueReferenceRegistry,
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

    it('applies a saved setting from before other trackers to all of them', () => {
      const older = { linear: 'off', github: 'hover' } as const;
      expect(referenceEnrichmentModeOf(older, 'tasks')).toBe('off');
      expect(
        referenceEnrichmentModeOf(
          { ...older, issueTrackers: { tasks: 'replace' } },
          'tasks',
        ),
      ).toBe('replace');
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

    const LINEAR_TEAMS = {
      status: 'ok',
      scope: SCOPE,
      keys: ['CAN'],
      fetchedAt: NOW,
    };
    it('reads nothing from a tracker whose previews are off', async () => {
      const store = render(<p />);
      const load = async (): Promise<unknown> => {
        let loaded: unknown;
        await act(async () => {
          loaded = await store
            .getState()
            .loadIssue('tasks', { identifier: 'OPS_42' });
        });
        return loaded;
      };
      const modes = { linear: 'replace', github: 'hover' } as const;
      setReferenceEnrichmentModes({
        ...modes,
        issueTrackers: { tasks: 'off' },
      });
      expect(await load()).toBeNull();
      expect(server.reads).toEqual([]);
      setReferenceEnrichmentModes({
        ...modes,
        issueTrackers: { tasks: 'replace' },
      });
      expect(await load()).toEqual(TASKS_PREVIEW);
    });

    it('stops holding Linear keys for a tracker whose catalog read never answers', async () => {
      render(
        <KeyResolutions keys={['CAN-1432', 'OPS_42']} projectId="project-1" />,
        {
          'referencePreview.linearTeams': {
            status: 'ok',
            scope: SCOPE,
            keys: ['CAN'],
            fetchedAt: NOW,
          },
        },
      );
      const shown = (): string | null | undefined =>
        container.querySelector('[data-testid="key-resolutions"]')?.textContent;
      await settle();
      expect(shown()).toBe('holding');
      await settle(LINEAR_PREVIEW_CACHE_LIMITS.catalogReadMs);
      expect(shown()).toBe(
        JSON.stringify([
          ['CAN-1432', { kind: 'provider', providerId: 'linear' }],
        ]),
      );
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
