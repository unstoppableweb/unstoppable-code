import { act, useSyncExternalStore, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerIssueSummary,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import { SettingsOperationError } from '@canopy/protocol/settings';
import type {
  CoworkSidebarItem,
  SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import * as availability from '@/hooks/useIssueTrackerAvailability';
import * as linearStatus from '@/hooks/useLinearStatus';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import * as issueTrackers from '@/lib/issueTrackers';
import {
  desktopIssueReferenceRegistry,
  useDesktopIssueReferenceRegistry,
} from '@/lib/desktopIssueReferenceRegistry';
import { notifyIssueTrackerSitesChanged } from '@/lib/integrationConnectionEvents';
import { useJiraSitesStore } from '@/lib/offeredIssueTrackers';
import { useProjectIssueTracker } from '@/lib/projectIssueTracker';
import { HomeBranchPicker } from '@/components/home/HomeBranchPicker';
import { HomeIssueProjectSuggestion } from '@/components/home/HomeIssueProjectSuggestion';
import { HomeLinkTarget } from '@/components/home/HomeLinkTargetChip';
import {
  describeHomeLinkPlan,
  resolveHomeLink,
  selectHomeLink,
  type HomeLinkResolution,
} from '@/components/home/homeLinkTarget';
import { useHomeLinkTargetSync } from '@/components/home/homeLinkTargetSync';
import { ProjectIssueTrackerSetting } from '@/components/settings/issue-tracker/ProjectIssueTrackerSetting';
import {
  useProjectIssueTrackerDraft,
  type ProjectIssueTrackerDraft,
} from '@/components/settings/issue-tracker/useProjectIssueTrackerDraft';
import { IssueAttachPicker } from '@/components/shared/issue-trackers/IssueAttachPicker';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import {
  loadOrganizationIssueTrackers,
  useOrganizationIssueTrackerStore,
  withOrganizationIssueTrackerRefresh,
} from '@/stores/organizationIssueTrackerStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { CreateTaskModal } from '../CreateTaskModal';

const OTHER_TRACKER: IssueTrackerProviderDescriptor = {
  id: 'other',
  label: 'Other',
  ticketNoun: 'issue',
};

const PROJECT: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: 'project-11147',
  name: 'Shop',
  repoPath: '/repos/shop',
  color: 'blue',
  worktrees: [],
  collapsed: false,
  order: 0,
};

function issue(providerId: string): IssueTrackerIssueSummary {
  return {
    providerId,
    id: `${providerId}-issue`,
    identifier: 'ABC-12',
    title: `Fix the picker in ${providerId}`,
    description: null,
    url: `https://${providerId}.example/ABC-12`,
    branchName: 'abc-12-fix-the-picker',
  };
}

export function registerCreateTaskIssueSearchSuite(): void {
  it('Create Task searches again when another tracker connects, and only then (CAN-11147)', async () => {
    jest.useFakeTimers();
    const api = Object.getOwnPropertyDescriptor(window, 'api');
    const projects = useProjectsStore.getState().projects;
    let connected: readonly IssueTrackerProviderDescriptor[] = [
      LINEAR_ISSUE_TRACKER,
    ];
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    };
    const connect = async (
      next: readonly IssueTrackerProviderDescriptor[],
    ): Promise<void> => {
      await act(async () => {
        connected = next;
        for (const listener of listeners) listener();
        await Promise.resolve();
      });
    };
    const hook = jest
      .spyOn(availability, 'useIssueTrackerAvailability')
      .mockImplementation(() => {
        const current = useSyncExternalStore(subscribe, () => connected);
        return {
          providers: [],
          connected: current,
          openable: current,
          available: current.length > 0,
          loaded: true,
          needsConnection: null,
        };
      });
    const searchIssueTrackerIssues = jest.fn(() =>
      Promise.resolve({
        issues: connected.map((tracker) => issue(tracker.id)),
        failures: [],
      }),
    );
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        homeListBranchTargets: () =>
          Promise.resolve({ supported: true, branches: [] }),
        searchIssueTrackerIssues,
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const settle = async (): Promise<void> => {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
    };
    const find = <T extends HTMLElement>(testId: string): T => {
      const element = document.querySelector<T>(`[data-testid="${testId}"]`);
      if (!element) throw new Error(`${testId} is not on screen`);
      return element;
    };
    try {
      act(() => useProjectsStore.setState({ projects: [PROJECT] }));
      await act(async () => {
        root.render(
          <CreateTaskModal
            initialWorkspaceId={PROJECT.id}
            onClose={jest.fn()}
            onChooseChat={jest.fn()}
            onChoosePlan={jest.fn()}
            onChoosePipeline={jest.fn()}
          />,
        );
        await Promise.resolve();
      });
      act(() => find('create-task-mode-linear').click());
      const field = find<HTMLInputElement>('create-task-linear-search');
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(field, 'picker');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await settle();
      find('create-task-linear-result-linear-issue');
      expect(searchIssueTrackerIssues).toHaveBeenCalledTimes(1);

      await connect([LINEAR_ISSUE_TRACKER]);
      find('create-task-linear-result-linear-issue');
      await settle();
      expect(searchIssueTrackerIssues).toHaveBeenCalledTimes(1);

      await connect([LINEAR_ISSUE_TRACKER, OTHER_TRACKER]);
      await settle();
      find('create-task-issue-result-linear-issue');
      find('create-task-issue-result-other-issue');
    } finally {
      act(() => root.unmount());
      container.remove();
      act(() => useProjectsStore.setState({ projects }));
      hook.mockRestore();
      jest.useRealTimers();
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    }
  });
  describe('a project’s own issue tracker (CAN-11066)', () => {
    const DOCS: SingleRepoSidebarItem = {
      ...PROJECT,
      id: 'project-docs',
      name: 'Docs',
      repoPath: '/repos/docs',
    };
    const before = {
      projects: useProjectsStore.getState(),
      home: useHomeComposerStore.getState(),
      flags: useFeatureFlagsStore.getState(),
    };
    const updateWorkspaceMetadata = jest.fn<Promise<unknown>, [unknown]>();
    const searchIssueTrackerIssues = jest.fn<Promise<unknown>, [unknown]>();
    let api: PropertyDescriptor | undefined;
    let container: HTMLElement;
    let root: Root;
    let linearConnected: boolean;

    const query = <T extends HTMLElement>(testId: string): T | null =>
      document.querySelector<T>(`[data-testid="${testId}"]`);
    const find = <T extends HTMLElement>(testId: string): T => {
      const element = query<T>(testId);
      if (!element) throw new Error(`${testId} is not on screen`);
      return element;
    };
    const render = async (node: JSX.Element): Promise<void> => {
      await act(async () => {
        root.render(node);
        await Promise.resolve();
      });
    };
    const click = async (testId: string): Promise<void> => {
      await act(async () => {
        find(testId).click();
        await Promise.resolve();
      });
    };
    const type = (testId: string, value: string): void =>
      act(() => {
        const field = find<HTMLInputElement>(testId);
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const trackerOf = (id: string): unknown => {
      const project = useProjectsStore
        .getState()
        .projects.find((candidate) => candidate.id === id);
      return project?.issueTracker ?? null;
    };
    const turnFlag = (on: boolean): void =>
      act(() => {
        const { snapshot } = before.flags;
        useFeatureFlagsStore.setState({
          snapshot: {
            ...snapshot,
            values: {
              ...snapshot.values,
              [CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key]: on,
            },
          },
        });
      });

    beforeEach(() => {
      linearConnected = true;
      updateWorkspaceMetadata.mockReset().mockResolvedValue(undefined);
      searchIssueTrackerIssues
        .mockReset()
        .mockResolvedValue({ issues: [issue('linear')], failures: [] });
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          homeListBranchTargets: () =>
            Promise.resolve({ supported: true, branches: [] }),
          issueTrackerConnections: {
            list: () => Promise.resolve({ state: 'absent', connections: [] }),
          },
          searchIssueTrackerIssues,
          updateWorkspaceMetadata,
        },
      });
      jest
        .spyOn(linearStatus, 'useLinearAvailability')
        .mockImplementation(() => ({
          status: null,
          available: linearConnected,
          tokenLoaded: true,
          tokenPresent: false,
          tokenReadFailed: false,
        }));
      useProjectsStore.setState({ projects: [PROJECT, DOCS] });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      jest.restoreAllMocks();
      jest.useRealTimers();
      useProjectsStore.setState(before.projects, true);
      useHomeComposerStore.setState(before.home, true);
      useFeatureFlagsStore.setState(before.flags, true);
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    });

    it('offers the setting only with the flag on and more than one tracker, and never for an organization’s project', async () => {
      const both = [LINEAR_ISSUE_TRACKER, OTHER_TRACKER];
      const setting = (
        providers?: readonly IssueTrackerProviderDescriptor[],
        project: SingleRepoSidebarItem = PROJECT,
      ): JSX.Element => (
        <ProjectIssueTrackerSetting
          project={project}
          surface="row"
          {...(providers ? { providers } : {})}
        />
      );
      await render(setting(both));
      expect(query('project-issue-tracker')).toBeNull();
      turnFlag(true);
      find('project-issue-tracker');
      await render(setting());
      find('project-issue-tracker');
      await render(setting([LINEAR_ISSUE_TRACKER]));
      expect(query('project-issue-tracker')).toBeNull();
      await render(
        setting(both, {
          ...PROJECT,
          owner: {
            type: 'organization',
            organizationId: 'org-1',
            projectId: 'shared-1',
            instanceId: 'instance-1',
            bindingGeneration: 1,
          },
        }),
      );
      expect(query('project-issue-tracker')).toBeNull();
    });

    it('lets two projects use different trackers at once, and puts a refused choice back', async () => {
      turnFlag(true);
      const choose = async (
        project: SingleRepoSidebarItem,
        option: string,
      ): Promise<void> => {
        await render(
          <ProjectIssueTrackerSetting
            key={project.id}
            project={project}
            surface="card"
            providers={[LINEAR_ISSUE_TRACKER, OTHER_TRACKER]}
          />,
        );
        await click('project-issue-tracker');
        await click(`project-issue-tracker-${option}`);
      };
      await choose(PROJECT, 'linear');
      await choose(DOCS, 'other');
      expect(trackerOf(PROJECT.id)).toEqual({
        providerId: 'linear',
        site: null,
      });
      expect(trackerOf(DOCS.id)).toEqual({ providerId: 'other', site: null });
      expect(updateWorkspaceMetadata.mock.calls).toEqual([
        [
          expect.objectContaining({
            workspaceId: PROJECT.id,
            issueTracker: { providerId: 'linear', site: null },
          }),
        ],
        [
          expect.objectContaining({
            workspaceId: DOCS.id,
            issueTracker: { providerId: 'other', site: null },
          }),
        ],
      ]);

      await choose(DOCS, 'default');
      expect(trackerOf(DOCS.id)).toBeNull();
      expect(updateWorkspaceMetadata).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: DOCS.id, issueTracker: null }),
      );

      updateWorkspaceMetadata.mockRejectedValueOnce(new Error('disk full'));
      await choose(PROJECT, 'default');
      expect(trackerOf(PROJECT.id)).toEqual({
        providerId: 'linear',
        site: null,
      });
      find('project-issue-tracker-failure');
      const retry = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent.trim() === 'Try again',
      );
      await act(async () => {
        retry?.click();
        await Promise.resolve();
      });
      expect(trackerOf(PROJECT.id)).toBeNull();
      expect(query('project-issue-tracker-failure')).toBeNull();
    });

    it('asks the person to connect the project’s tracker instead of showing an empty list', async () => {
      jest.useFakeTimers();
      linearConnected = false;
      const openSettings = jest
        .spyOn(issueTrackers, 'openIssueTrackerSettings')
        .mockReturnValue(undefined);
      const onClose = jest.fn();
      const picker = (projectId: string): JSX.Element => (
        <IssueAttachPicker
          key={projectId}
          projectId={projectId}
          onSelect={jest.fn()}
          onClose={onClose}
        />
      );
      useProjectsStore.setState({
        projects: [
          { ...PROJECT, issueTracker: { providerId: 'linear', site: null } },
          DOCS,
        ],
      });
      await render(picker(DOCS.id));
      find('linear-ticket-picker-input');
      await render(picker(PROJECT.id));
      expect(query('linear-ticket-picker-input')).toBeNull();
      expect(find('linear-ticket-picker-connect').textContent).toContain(
        'This project uses Linear.',
      );
      await click('linear-ticket-picker-connect-button');
      expect(openSettings.mock.calls).toEqual([['linear']]);
      expect(onClose).toHaveBeenCalledTimes(1);

      linearConnected = true;
      await render(picker(PROJECT.id));
      type('linear-ticket-picker-input', 'picker');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(searchIssueTrackerIssues.mock.calls).toEqual([
        [{ query: 'picker', projectId: PROJECT.id }],
      ]);
    });

    describe('with Jira beside Linear (CAN-11062)', () => {
      const CONNECTED = {
        state: 'stored',
        connections: [
          {
            site: 'acme.atlassian.net',
            linkHost: 'issues.acme.example',
            account: 'person@acme.example',
            state: 'connected',
          },
        ],
      };
      const jiraIssue: IssueTrackerIssueSummary = {
        ...issue('jira'),
        url: 'https://acme.atlassian.net/browse/ABC-12',
        branchName: 'abc-12-from-jira',
      };
      const failure = (reason: string): object => ({
        providerId: 'jira',
        reason,
      });
      const listSites = jest.fn();
      const JiraProbe = (): JSX.Element => {
        const { trackers } = useDesktopIssueReferenceRegistry();
        const link = 'https://issues.acme.example/browse/ABC-12';
        return (
          <span data-testid="trackers">
            {trackers
              .map(({ id, parseLink }) => `${id}:${parseLink(link)?.site}`)
              .join(' ')}
          </span>
        );
      };
      const settle = async (): Promise<void> => {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_000);
        });
      };
      const resolve = async (
        text: string,
        isProjectChosen = true,
      ): Promise<HomeLinkResolution | undefined> => {
        let resolution: HomeLinkResolution | undefined;
        await act(async () => {
          resolution = await resolveHomeLink(
            selectHomeLink(text, [], null),
            {
              workspaceId: PROJECT.id,
              workspaceSelectionExplicit: isProjectChosen,
              projects: [PROJECT, DOCS],
              otherScopeProjects: [],
              canCreatePersonalProject: true,
            },
            {
              getRepoSlug: (repoPath) =>
                Promise.resolve({
                  owner: 'acme',
                  repo: repoPath === DOCS.repoPath ? 'docs' : 'shop',
                }),
              resolvePullRequest: () => Promise.reject(new Error('unused')),
              listUserGitHubRepos: () => Promise.resolve([]),
              searchIssues: (query, projectId, providerId) =>
                issueTrackers.searchIssueTrackers(query, projectId, providerId),
            },
          );
        });
        return resolution;
      };

      beforeEach(async () => {
        jest.useFakeTimers();
        listSites.mockReset().mockResolvedValue(CONNECTED);
        Reflect.set(window.api, 'issueTrackerConnections', { list: listSites });
        useJiraSitesStore.setState({ status: 'idle', sites: [] });
        turnFlag(true);
        await render(<JiraProbe />);
        await settle();
      });

      afterEach(() =>
        useJiraSitesStore.setState({ status: 'idle', sites: [] }),
      );

      it('reads Jira links and lists Jira in chat only while the flag is on', async () => {
        expect(find('trackers').textContent).toBe(
          'linear:undefined jira:acme.atlassian.net',
        );
        turnFlag(false);
        await settle();
        expect(find('trackers').textContent).toBe('linear:undefined');
        expect(
          selectHomeLink('https://issues.acme.example/browse/ABC-12', [], null)
            .kind,
        ).toBe('none');
      });

      it('follows a site connected in another window, and still searches Jira when its sites can’t be read', async () => {
        listSites.mockResolvedValue({ state: 'stored', connections: [] });
        const setItem = jest.spyOn(Storage.prototype, 'setItem');
        act(() => notifyIssueTrackerSitesChanged());
        await settle();
        expect(find('trackers').textContent).toBe(
          'linear:undefined jira:undefined',
        );
        const [key, newValue] = setItem.mock.calls.at(-1) ?? [];
        setItem.mockRestore();
        expect(key).toBeDefined();

        listSites.mockResolvedValue(CONNECTED);
        act(() => {
          window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
        });
        await settle();
        expect(find('trackers').textContent).toBe(
          'linear:undefined jira:acme.atlassian.net',
        );

        useJiraSitesStore.setState({ status: 'idle', sites: [] });
        listSites.mockResolvedValue({ state: 'unavailable', connections: [] });
        linearConnected = false;
        searchIssueTrackerIssues.mockResolvedValue({
          issues: [],
          failures: [failure('unreachable')],
        });
        await render(<HomeBranchPicker key="unread" />);
        await settle();
        await click('home-branch-picker-button');
        await click('home-branch-picker-tab-issues');
        expect(
          document.querySelector(
            '[data-testid="home-branch-picker-connect-jira"]',
          ),
        ).toBeNull();
        type('home-branch-picker-search', 'broken picker');
        await settle();
        expect(find('home-branch-picker-issue-empty').textContent).toContain(
          'Couldn’t reach Jira',
        );
      });

      it('turns away an agent’s Jira link and Jira key while the flag is off', async () => {
        const send = (action: object): Promise<unknown> =>
          dispatchAppAction({
            requestId: crypto.randomUUID(),
            source: 'assistant',
            action,
          });
        const fromKey = {
          type: 'worktree.create_from',
          workspaceId: 'gone',
          source: 'issue',
          provider: 'jira',
          reference: 'ABC-12',
        };
        turnFlag(false);
        await expect(
          send({ type: 'worktree.create_from_link', url: jiraIssue.url }),
        ).resolves.toMatchObject({
          ok: false,
          error: {
            message: 'Action worktree.create_from_link has invalid url.',
          },
        });
        await expect(send(fromKey)).resolves.toMatchObject({
          ok: false,
          error: {
            message: 'Action worktree.create_from has invalid provider.',
          },
        });
        turnFlag(true);
        await expect(send(fromKey)).resolves.toMatchObject({
          ok: false,
          error: { message: expect.stringContaining('gone') as unknown },
        });
      });

      it('shows the matches of both trackers with their names, and a connect row for each when neither is connected', async () => {
        searchIssueTrackerIssues.mockResolvedValue({
          issues: [issue('linear'), jiraIssue],
          failures: [],
        });
        useHomeComposerStore.setState({ workspaceId: PROJECT.id });
        await render(<HomeBranchPicker />);
        await click('home-branch-picker-button');
        await click('home-branch-picker-tab-issues');
        type('home-branch-picker-search', 'picker');
        await settle();
        const rows = (): string[] =>
          [
            ...find('home-branch-picker-list').querySelectorAll(
              '[role="option"]',
            ),
          ]
            .map((row) => row.textContent)
            .filter((text) => /linear|jira/i.test(text));
        expect(rows()).toHaveLength(2);
        const logos = [
          ...find('home-branch-picker-list').querySelectorAll('svg'),
        ].map(({ innerHTML }) => innerHTML);
        expect(new Set(logos).size).toBe(2);

        searchIssueTrackerIssues.mockResolvedValue({
          issues: [],
          failures: [failure('unreachable')],
        });
        type('home-branch-picker-search', 'nothing');
        await settle();
        expect(find('home-branch-picker-issue-empty').textContent).toContain(
          'Jira',
        );

        const linearFailure = (reason: string): object => ({
          providerId: 'linear',
          reason,
        });
        const shown = async (
          issues: object[],
          failures: object[],
          query: string,
        ): Promise<void> => {
          searchIssueTrackerIssues.mockResolvedValue({ issues, failures });
          type('home-branch-picker-search', query);
          await settle();
        };
        await shown(
          [],
          [linearFailure('not-connected'), failure('unreachable')],
          'OPS-12',
        );
        expect(find('home-branch-picker-issue-empty').textContent).toBe(
          'Couldn’t reach Jira. Try again.',
        );
        await shown([], [failure('not-connected')], 'gpt-4');
        expect(find('home-branch-picker-issue-empty').textContent).toBe(
          'No matching issues',
        );
        await shown([issue('linear')], [failure('unreachable')], 'ABC-12');
        expect(find('home-branch-picker-issue-unanswered').textContent).toBe(
          'Couldn’t reach Jira. Try again.',
        );
        expect(find('home-branch-picker-issue-ABC-12')).toBeDefined();
        await shown([issue('linear')], [failure('not-connected')], 'ABC-1');
        expect(
          document.querySelector(
            '[data-testid="home-branch-picker-issue-unanswered"]',
          ),
        ).toBeNull();

        act(() => {
          linearConnected = false;
          useJiraSitesStore.setState({ status: 'loaded', sites: [] });
        });
        await render(<HomeBranchPicker key="none" />);
        await click('home-branch-picker-button');
        await click('home-branch-picker-tab-issues');
        expect(rows()).toEqual(['Connect Linear', 'Connect Jira']);
        turnFlag(false);
        await settle();
        expect(rows()).toEqual(['Connect Linear']);
      });

      it('starts from a bare key only one tracker has, and asks for the link when both have it or one can’t be checked', async () => {
        const answer = (issues: object[], failures: object[] = []): void => {
          searchIssueTrackerIssues.mockResolvedValue({ issues, failures });
        };
        answer([jiraIssue]);
        expect(await resolve('Fix ABC-12')).toMatchObject({
          status: 'ready',
          plan: { branchTarget: { kind: 'issue', providerId: 'jira' } },
        });
        answer([issue('linear')], [failure('not-connected')]);
        expect(await resolve('Fix ABC-12')).toMatchObject({
          status: 'ready',
          plan: { branchTarget: { kind: 'issue', providerId: 'linear' } },
        });
        answer([issue('linear'), jiraIssue]);
        expect(await resolve('Fix ABC-12')).toMatchObject({
          status: 'blocked',
          message:
            'ABC-12 is an issue in Linear and Jira. Use the issue’s link to choose one.',
        });
        answer([issue('linear')], [failure('unreachable')]);
        expect(await resolve('Fix ABC-12')).toMatchObject({
          status: 'blocked',
          message:
            'ABC-12 is an issue in Linear, but Jira couldn’t be checked for it. Couldn’t reach Jira. Try again.',
        });
        answer([], [failure('not-connected')]);
        expect(await resolve('Fix ABC-12')).toMatchObject({
          status: 'blocked',
          actions: [
            { kind: 'connect-issue-tracker', providerId: 'jira' },
            { kind: 'retry' },
          ],
        });
        expect(searchIssueTrackerIssues).toHaveBeenLastCalledWith({
          query: 'ABC-12',
          projectId: PROJECT.id,
        });
      });

      it('keeps the issue of a Jira link when its repository belongs to another project', async () => {
        searchIssueTrackerIssues.mockResolvedValue({
          issues: [
            {
              ...jiraIssue,
              attachments: [{ url: 'https://github.com/acme/docs' }],
              attachmentsComplete: true,
            },
          ],
          failures: [],
        });
        const resolution = await resolve(
          'Fix https://issues.acme.example/browse/ABC-12',
          false,
        );
        expect(resolution).toMatchObject({
          status: 'ready',
          plan: { workspaceId: DOCS.id, issueContext: { providerId: 'jira' } },
        });
        if (resolution?.status !== 'ready') return;
        expect(describeHomeLinkPlan(resolution.plan).detail).toContain(
          'acme.atlassian.net',
        );
        expect(searchIssueTrackerIssues.mock.calls).toEqual([
          [
            {
              query: 'https://acme.atlassian.net/browse/ABC-12',
              providerId: 'jira',
            },
          ],
        ]);
      });
    });

    it('Create Task asks to connect when the chosen project’s tracker isn’t connected', async () => {
      jest.useFakeTimers();
      useProjectsStore.setState({
        projects: [
          PROJECT,
          { ...DOCS, issueTracker: { providerId: 'other', site: null } },
        ],
      });
      await render(
        <CreateTaskModal
          initialWorkspaceId={PROJECT.id}
          onClose={jest.fn()}
          onChooseChat={jest.fn()}
          onChoosePlan={jest.fn()}
          onChoosePipeline={jest.fn()}
        />,
      );
      await click('create-task-mode-linear');
      type('create-task-linear-search', 'picker');
      act(() =>
        useProjectsStore.setState({
          projects: [
            { ...PROJECT, issueTracker: { providerId: 'other', site: null } },
            DOCS,
          ],
        }),
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(query('create-task-linear-search')).toBeNull();
      expect(document.body.textContent).toContain('Connect your account');
      expect(searchIssueTrackerIssues).not.toHaveBeenCalled();
    });

    it('Create Task opened in a project whose tracker isn’t connected reaches the connect notice, and still opens a link', async () => {
      jest.useFakeTimers();
      useProjectsStore.setState({
        projects: [
          { ...PROJECT, issueTracker: { providerId: 'other', site: null } },
        ],
      });
      await render(
        <CreateTaskModal
          initialWorkspaceId={PROJECT.id}
          onClose={jest.fn()}
          onChooseChat={jest.fn()}
          onChoosePlan={jest.fn()}
          onChoosePipeline={jest.fn()}
        />,
      );
      await click('create-task-mode-other');
      find('create-task-other-connect');
      const link = 'https://linear.app/example/issue/ABC-12';
      type('create-task-other-search', link);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      find('create-task-other-result-linear-issue');
      expect(searchIssueTrackerIssues.mock.calls).toEqual([
        [{ query: link, projectId: PROJECT.id, providerId: 'linear' }],
      ]);
    });

    it('Create Task drops a picked issue when the new project uses another tracker', async () => {
      jest.useFakeTimers();
      useProjectsStore.setState({
        projects: [
          PROJECT,
          { ...DOCS, issueTracker: { providerId: 'other', site: null } },
        ],
      });
      await render(
        <CreateTaskModal
          initialWorkspaceId={PROJECT.id}
          onClose={jest.fn()}
          onChooseChat={jest.fn()}
          onChoosePlan={jest.fn()}
          onChoosePipeline={jest.fn()}
        />,
      );
      await click('create-task-mode-linear');
      type('create-task-linear-search', 'picker');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      await click('create-task-linear-result-linear-issue');
      expect(document.body.textContent).toContain('Fix the picker in linear');
      await click('create-task-workspace-select');
      await click(`create-task-workspace-option-${DOCS.id}`);
      expect(document.body.textContent).not.toContain(
        'Fix the picker in linear',
      );
      find('create-task-other-connect');
    });

    it('Home suggests the project that uses a picked issue’s tracker, and keeps the issue when it switches', async () => {
      useProjectsStore.setState({
        projects: [
          { ...PROJECT, issueTracker: { providerId: 'other', site: null } },
          { ...DOCS, issueTracker: { providerId: 'linear', site: null } },
        ],
      });
      act(() => {
        const home = useHomeComposerStore.getState();
        home.reset();
        home.selectWorkspace(PROJECT.id, { explicit: false });
        home.setBranchTarget({
          kind: 'issue',
          providerId: 'linear',
          identifier: 'ABC-12',
          title: 'Fix the picker',
          branchName: 'abc-12-fix',
        });
        home.setPickedIssue(issue('linear'));
      });
      await render(<HomeIssueProjectSuggestion />);
      expect(find('home-issue-project-suggestion').textContent).toContain(
        'ABC-12 is in Linear, which Docs uses.',
      );
      await click(`home-issue-project-suggestion-${DOCS.id}`);
      expect(useHomeComposerStore.getState()).toMatchObject({
        workspaceId: DOCS.id,
        workspaceSelectionExplicit: true,
        branchTarget: { kind: 'issue', identifier: 'ABC-12' },
      });
      expect(query('home-issue-project-suggestion')).toBeNull();
    });

    it('Home doesn’t suggest a chat project for an issue picked as the branch', async () => {
      const chats: CoworkSidebarItem = {
        type: 'cowork',
        id: 'project-chats',
        name: 'Notes',
        color: 'blue',
        collapsed: false,
        order: 1,
        issueTracker: { providerId: 'linear', site: null },
      };
      useProjectsStore.setState({ projects: [PROJECT, chats] });
      const snapshot = {
        filename: 'linear-abc-12.md',
        absolutePath: '/drafts/linear-abc-12.md',
      };
      act(() => {
        const home = useHomeComposerStore.getState();
        home.reset();
        home.selectWorkspace(PROJECT.id, { explicit: false });
        home.setBranchTarget({
          kind: 'issue',
          providerId: 'linear',
          identifier: 'ABC-12',
          title: 'Fix the picker',
          branchName: 'abc-12-fix',
        });
        home.setPickedIssue(issue('linear'));
      });
      await render(<HomeIssueProjectSuggestion />);
      expect(query('home-issue-project-suggestion')).toBeNull();
      act(() => {
        const home = useHomeComposerStore.getState();
        home.setBranchTarget({ kind: 'new-worktree' });
        useHomeComposerStore.setState({ attachments: [snapshot] });
        home.setPickedIssue({
          ...issue('linear'),
          attachmentPaths: [snapshot.absolutePath],
        });
      });
      find(`home-issue-project-suggestion-${chats.id}`);
    });

    it('Home drops the suggestion once the issue leaves the draft', async () => {
      useProjectsStore.setState({
        projects: [
          PROJECT,
          { ...DOCS, issueTracker: { providerId: 'linear', site: null } },
        ],
      });
      const snapshot = {
        filename: 'linear-abc-12.md',
        absolutePath: '/drafts/linear-abc-12.md',
      };
      act(() => {
        const home = useHomeComposerStore.getState();
        home.reset();
        home.selectWorkspace(PROJECT.id, { explicit: false });
        useHomeComposerStore.setState({ attachments: [snapshot] });
        home.setPickedIssue({
          ...issue('linear'),
          attachmentPaths: [snapshot.absolutePath],
        });
      });
      await render(<HomeIssueProjectSuggestion />);
      find('home-issue-project-suggestion');
      act(() =>
        useHomeComposerStore.getState().removeAttachment(snapshot.absolutePath),
      );
      expect(query('home-issue-project-suggestion')).toBeNull();
    });

    it('still opens a link into a connected tracker while the project’s own tracker isn’t connected', async () => {
      jest.useFakeTimers();
      useProjectsStore.setState({
        projects: [
          { ...PROJECT, issueTracker: { providerId: 'other', site: null } },
        ],
      });
      await render(
        <IssueAttachPicker
          projectId={PROJECT.id}
          onSelect={jest.fn()}
          onClose={jest.fn()}
        />,
      );
      const search = async (value: string): Promise<void> => {
        type('other-issue-picker-input', value);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_000);
        });
      };
      await search('picker');
      find('other-issue-picker-connect');
      expect(searchIssueTrackerIssues).not.toHaveBeenCalled();
      const link = 'https://linear.app/example/issue/ABC-12';
      await search(link);
      expect(query('other-issue-picker-connect')).toBeNull();
      expect(searchIssueTrackerIssues.mock.calls).toEqual([
        [{ query: link, projectId: PROJECT.id }],
      ]);
    });

    it('holds the choice until a dialog with a Save button saves it', async () => {
      turnFlag(true);
      let draft: ProjectIssueTrackerDraft | null = null;
      const Dialog = (): JSX.Element => {
        draft = useProjectIssueTrackerDraft(PROJECT);
        return (
          <ProjectIssueTrackerSetting
            project={PROJECT}
            surface="card"
            draft={draft}
            providers={[LINEAR_ISSUE_TRACKER, OTHER_TRACKER]}
          />
        );
      };
      const save = async (): Promise<boolean | undefined> => {
        let saved: boolean | undefined;
        await act(async () => {
          saved = await draft?.save();
        });
        return saved;
      };
      await render(<Dialog />);
      await click('project-issue-tracker');
      await click('project-issue-tracker-other');
      expect(find('project-issue-tracker').textContent).toContain('Other');
      expect(updateWorkspaceMetadata).not.toHaveBeenCalled();

      updateWorkspaceMetadata.mockRejectedValueOnce(new Error('disk full'));
      await expect(save()).resolves.toBe(false);
      find('project-issue-tracker-failure');
      expect(trackerOf(PROJECT.id)).toBeNull();
      expect(find('project-issue-tracker').textContent).toContain('Other');

      await expect(save()).resolves.toBe(true);
      expect(trackerOf(PROJECT.id)).toEqual({
        providerId: 'other',
        site: null,
      });

      for (const [picked, outcome] of [
        ['linear', 'saves'],
        ['other', 'fails'],
      ]) {
        const write = Promise.withResolvers<undefined>();
        updateWorkspaceMetadata.mockReturnValueOnce(write.promise);
        await click('project-issue-tracker');
        await click(`project-issue-tracker-${picked}`);
        let saving: Promise<boolean> | undefined;
        act(() => {
          saving = draft?.save();
        });
        await click('project-issue-tracker');
        await click('project-issue-tracker-default');
        await act(async () => {
          if (outcome === 'saves') write.resolve(undefined);
          else write.reject(new Error('disk full'));
          await saving;
        });
        expect(find('project-issue-tracker').textContent).toContain(
          'Automatic',
        );
      }
    });

    describe('in an organization’s projects', () => {
      const shared = (
        project: SingleRepoSidebarItem,
      ): SingleRepoSidebarItem => ({
        ...project,
        owner: {
          type: 'organization',
          organizationId: 'org-1',
          projectId: `shared-${project.id}`,
          instanceId: 'instance-1',
          bindingGeneration: 1,
        },
      });
      const canopyCore = Object.getOwnPropertyDescriptor(window, 'canopyCore');
      const trackers = new Map<string, string>();
      const asked: string[] = [];
      let unreadable = false;
      let refusesChoice = false;
      let beforeAnswer = Promise.resolve();
      const HomeSync = (): null => {
        useHomeLinkTargetSync();
        return null;
      };
      const draftOnHome = (project: SingleRepoSidebarItem): void => {
        useProjectsStore.setState({ projects: [project] });
        act(() => {
          const home = useHomeComposerStore.getState();
          home.reset();
          home.selectWorkspace(project.id, { explicit: true });
          home.setText('Fix ABC-12');
        });
      };
      const settle = async (): Promise<void> => {
        for (let turn = 0; turn < 6; turn += 1)
          await act(async () => {
            await Promise.resolve();
          });
      };

      beforeEach(() => {
        trackers.clear();
        asked.length = 0;
        unreadable = false;
        refusesChoice = false;
        beforeAnswer = Promise.resolve();
        useOrganizationIssueTrackerStore.setState({
          byProject: {},
          unreadable: {},
        });
        Object.assign(window.api, {
          remoteControl: { getContext: () => ({ mode: 'local' }) },
        });
        Object.defineProperty(window, 'canopyCore', {
          configurable: true,
          value: {
            invoke: ({
              method,
              params,
            }: {
              method: string;
              params: { projectId: string; trackerChoiceOffered?: boolean };
            }) => {
              if (method !== 'core.integration.issueTracker.inEffect.get')
                throw new Error(`${method} is not expected`);
              asked.push(params.projectId);
              if (refusesChoice && params.trackerChoiceOffered)
                return Promise.resolve({
                  ok: false,
                  error: { kind: 'invalid_argument', message: 'refused' },
                });
              if (unreadable) throw new Error('offline');
              const providerId = trackers.get(params.projectId);
              return beforeAnswer.then(() => ({
                ok: true,
                value: {
                  inEffect:
                    providerId === undefined
                      ? { kind: 'automatic' }
                      : { kind: 'provider', providerId, site: null },
                },
              }));
            },
          },
        });
      });

      afterEach(() => {
        act(() =>
          useOrganizationIssueTrackerStore.setState({
            byProject: {},
            unreadable: {},
          }),
        );
        if (canopyCore) Object.defineProperty(window, 'canopyCore', canopyCore);
        else Reflect.deleteProperty(window, 'canopyCore');
      });

      it('asks to connect the tracker the organization uses, and follows a later change of the default', async () => {
        trackers.set(PROJECT.id, 'other');
        useProjectsStore.setState({ projects: [shared(PROJECT), DOCS] });
        await render(
          <IssueAttachPicker
            projectId={PROJECT.id}
            onSelect={jest.fn()}
            onClose={jest.fn()}
          />,
        );
        await settle();
        expect(find('other-issue-picker-connect').textContent).toContain(
          'This project uses',
        );
        trackers.set(PROJECT.id, 'linear');
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await settle();
        expect(query('other-issue-picker-connect')).toBeNull();
        find('linear-ticket-picker-input');
      });

      it('Home suggests the organization’s project whose tracker has the picked issue', async () => {
        trackers.set(PROJECT.id, 'other');
        trackers.set(DOCS.id, 'linear');
        useProjectsStore.setState({
          projects: [shared(PROJECT), shared(DOCS)],
        });
        act(() => {
          const home = useHomeComposerStore.getState();
          home.reset();
          home.selectWorkspace(PROJECT.id, { explicit: false });
          home.setBranchTarget({
            kind: 'issue',
            providerId: 'linear',
            identifier: 'ABC-12',
            title: 'Fix the picker',
            branchName: 'abc-12-fix',
          });
          home.setPickedIssue(issue('linear'));
        });
        await render(<HomeIssueProjectSuggestion />);
        await settle();
        expect(find('home-issue-project-suggestion').textContent).toContain(
          'ABC-12 is in Linear, which Docs uses.',
        );
      });

      it('Create Task drops a picked issue once the new project’s tracker is known', async () => {
        jest.useFakeTimers();
        trackers.set(DOCS.id, 'other');
        useProjectsStore.setState({ projects: [PROJECT, shared(DOCS)] });
        await render(
          <CreateTaskModal
            initialWorkspaceId={PROJECT.id}
            onClose={jest.fn()}
            onChooseChat={jest.fn()}
            onChoosePlan={jest.fn()}
            onChoosePipeline={jest.fn()}
          />,
        );
        await click('create-task-mode-linear');
        type('create-task-linear-search', 'picker');
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_000);
        });
        await click('create-task-linear-result-linear-issue');
        expect(document.body.textContent).toContain('Fix the picker in linear');
        await click('create-task-workspace-select');
        await click(`create-task-workspace-option-${DOCS.id}`);
        await settle();
        expect(document.body.textContent).not.toContain(
          'Fix the picker in linear',
        );
        find('create-task-other-connect');
      });

      it('Create Task can’t start from a picked issue until the new project’s tracker is known', async () => {
        jest.useFakeTimers();
        trackers.set(DOCS.id, 'linear');
        useProjectsStore.setState({ projects: [PROJECT, shared(DOCS)] });
        await render(
          <CreateTaskModal
            initialWorkspaceId={PROJECT.id}
            onClose={jest.fn()}
            onChooseChat={jest.fn()}
            onChoosePlan={jest.fn()}
            onChoosePipeline={jest.fn()}
          />,
        );
        await click('create-task-mode-linear');
        type('create-task-linear-search', 'picker');
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_000);
        });
        await click('create-task-linear-result-linear-issue');
        expect(find('create-task-chat-button')).toHaveProperty(
          'disabled',
          false,
        );
        let answer = (): void => undefined;
        beforeAnswer = new Promise<void>((resolve) => {
          answer = resolve;
        });
        await click('create-task-workspace-select');
        await click(`create-task-workspace-option-${DOCS.id}`);
        await settle();
        expect(find('create-task-chat-button')).toHaveProperty(
          'disabled',
          true,
        );
        answer();
        await settle();
        expect(find('create-task-chat-button')).toHaveProperty(
          'disabled',
          false,
        );
      });

      it('leaves chat’s bare keys undecided while the project’s tracker can’t be read', async () => {
        turnFlag(true);
        const registry = desktopIssueReferenceRegistry([]);
        unreadable = true;
        useProjectsStore.setState({ projects: [shared(PROJECT), DOCS] });
        const Choice = ({ projectId }: { projectId: string }): JSX.Element => (
          <span data-testid={projectId}>
            {JSON.stringify(registry.useChoice(projectId))}
          </span>
        );
        await render(
          <>
            <Choice projectId={PROJECT.id} />
            <Choice projectId={DOCS.id} />
          </>,
        );
        await settle();
        expect(find(PROJECT.id).textContent).toBe('null');
        expect(find(DOCS.id).textContent).not.toBe('null');
        unreadable = false;
        trackers.set(PROJECT.id, 'other');
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await settle();
        expect(find(PROJECT.id).textContent).toContain('other');
      });

      it('Create Task keeps the issue tab until the new project’s tracker is known', async () => {
        linearConnected = false;
        trackers.set(DOCS.id, 'other');
        useProjectsStore.setState({
          projects: [
            { ...PROJECT, issueTracker: { providerId: 'other', site: null } },
            shared(DOCS),
          ],
        });
        await render(
          <CreateTaskModal
            initialWorkspaceId={PROJECT.id}
            onClose={jest.fn()}
            onChooseChat={jest.fn()}
            onChoosePlan={jest.fn()}
            onChoosePipeline={jest.fn()}
          />,
        );
        await click('create-task-mode-other');
        await click('create-task-workspace-select');
        await click(`create-task-workspace-option-${DOCS.id}`);
        await settle();
        find('create-task-other-connect');
      });

      it('asks once for a chat full of issue keys, redraws only on a change, and follows a save or an account change', async () => {
        const client = withOrganizationIssueTrackerRefresh({
          read: () => Promise.reject(new Error('not expected')),
          write: () => Promise.resolve(JSON.parse('{}')),
          subscribe: () => (): void => undefined,
        });
        const save = (
          change: { issueTracker?: IssueTrackerConnection | null } = {},
        ): Promise<unknown> =>
          act(() =>
            client.write('organization.projects.setup.update', {
              projectId: 'shared-project',
              expectedRevision: 0,
              added: [],
              removed: [],
              dismissedRecommendations: [],
              ...change,
              idempotencyKey: 'save-1',
            }),
          );
        let draws = 0;
        const Block = (): JSX.Element => {
          draws += 1;
          return <span>{useProjectIssueTracker(PROJECT.id)?.providerId}</span>;
        };
        const Chat = ({ blocks }: { blocks: number }): JSX.Element => (
          <div data-testid="chat">
            {Array.from({ length: blocks }, (_, index) => (
              <Block key={index} />
            ))}
          </div>
        );
        useProjectsStore.setState({
          projects: [shared(PROJECT), shared(DOCS)],
        });
        await render(<Chat blocks={20} />);
        await settle();
        await render(<Chat blocks={40} />);
        await settle();
        expect(asked).toEqual([PROJECT.id]);

        draws = 0;
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await act(() => loadOrganizationIssueTrackers([shared(DOCS)]));
        await settle();
        expect(asked).toEqual([PROJECT.id, PROJECT.id, DOCS.id]);
        expect(draws).toBe(0);

        trackers.set(PROJECT.id, 'other');
        await save();
        await settle();
        expect(asked).toHaveLength(3);
        await save({ issueTracker: { providerId: 'other', site: null } });
        await settle();
        expect(find('chat').textContent).toBe('other'.repeat(40));

        trackers.set(PROJECT.id, 'linear');
        act(() => {
          window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        });
        await settle();
        expect(find('chat').textContent).toBe('linear'.repeat(40));
      });

      describe('when Home can’t check a project’s tracker', () => {
        const searchIssues = jest.fn();
        const resolveBareKey = async (): Promise<
          HomeLinkResolution | undefined
        > => {
          let resolution: HomeLinkResolution | undefined;
          await act(async () => {
            resolution = await resolveHomeLink(
              selectHomeLink('Fix ABC-12', [], null),
              {
                workspaceId: PROJECT.id,
                workspaceSelectionExplicit: true,
                projects: [shared(PROJECT)],
                otherScopeProjects: [],
                canCreatePersonalProject: true,
              },
              {
                getRepoSlug: () => Promise.resolve(null),
                resolvePullRequest: () => Promise.reject(new Error('unused')),
                listUserGitHubRepos: () => Promise.resolve([]),
                searchIssues,
              },
            );
          });
          return resolution;
        };

        beforeEach(() => {
          unreadable = true;
          searchIssues
            .mockReset()
            .mockResolvedValue({ issues: [issue('linear')], failures: [] });
        });

        it('says so instead of trying Linear when two trackers are offered', async () => {
          turnFlag(true);
          expect(await resolveBareKey()).toEqual({
            status: 'blocked',
            message: 'Couldn’t check which issue tracker Shop uses.',
            actions: [{ kind: 'retry' }, { kind: 'choose-project' }],
          });
          expect(searchIssues).not.toHaveBeenCalled();
        });

        it('looks the key up when only one tracker is offered (CAN-11202)', async () => {
          turnFlag(false);
          expect(await resolveBareKey()).toMatchObject({
            status: 'ready',
            plan: {
              workspaceId: PROJECT.id,
              branchTarget: { kind: 'issue', providerId: 'linear' },
            },
          });
          expect(searchIssues.mock.calls).toEqual([
            ['ABC-12', PROJECT.id, 'linear'],
          ]);
        });

        it.each([
          { answer: 'Automatic', tracker: undefined, found: 'linear' },
          { answer: 'a tracker', tracker: 'other', found: 'other' },
        ])(
          'clears the message once the check recovers with $answer (CAN-11202)',
          async ({ tracker, found }) => {
            jest.useFakeTimers();
            turnFlag(true);
            searchIssueTrackerIssues.mockResolvedValue({
              issues: [issue(found)],
              failures: [],
            });
            draftOnHome(shared(PROJECT));
            await render(<HomeSync />);
            await act(async () => {
              await jest.advanceTimersByTimeAsync(1_000);
            });
            expect(useHomeComposerStore.getState().linkTarget).toMatchObject({
              status: 'blocked',
              message: 'Couldn’t check which issue tracker Shop uses.',
            });

            unreadable = false;
            if (tracker !== undefined) trackers.set(PROJECT.id, tracker);
            await act(() =>
              loadOrganizationIssueTrackers([shared(PROJECT)], 'none'),
            );
            expect(useHomeComposerStore.getState().linkTarget.status).toBe(
              'resolving',
            );
            await act(async () => {
              await jest.advanceTimersByTimeAsync(1_000);
            });
            expect(useHomeComposerStore.getState().linkTarget).toMatchObject({
              status: 'ready',
              plan: { branchTarget: { kind: 'issue', providerId: found } },
            });
          },
        );
      });

      it('Home checks a project’s tracker once when the first check is slow and fails (CAN-11203)', async () => {
        jest.useFakeTimers();
        turnFlag(true);
        let fail = (): void => undefined;
        beforeAnswer = new Promise((_resolve, reject) => {
          fail = (): void => reject(new Error('offline'));
        });
        draftOnHome(shared(PROJECT));
        await render(<HomeSync />);
        const wait = (): Promise<void> =>
          act(async () => {
            await jest.advanceTimersByTimeAsync(1_000);
          });
        await wait();
        expect(asked).toEqual([PROJECT.id]);
        fail();
        await wait();
        expect(useHomeComposerStore.getState().linkTarget).toMatchObject({
          status: 'blocked',
          message: 'Couldn’t check which issue tracker Shop uses.',
        });
        expect(asked).toEqual([PROJECT.id]);
      });

      it('selects the project whose tracker “Use” couldn’t check, and looks the key up once the check recovers (CAN-11203)', async () => {
        jest.useFakeTimers();
        turnFlag(true);
        Object.assign(window.api, {
          getRepoSlug: () => Promise.resolve({ owner: 'acme', repo: 'shop' }),
        });
        searchIssueTrackerIssues.mockResolvedValue({
          issues: [
            {
              ...issue('linear'),
              attachments: [{ url: 'https://github.com/acme/shop' }],
              attachmentsComplete: true,
            },
          ],
          failures: [],
        });
        useProjectsStore.setState({
          projects: [shared(PROJECT), shared(DOCS)],
        });
        act(() => {
          const home = useHomeComposerStore.getState();
          home.reset();
          home.selectWorkspace(DOCS.id);
          home.setText('Fix ABC-12');
        });
        const wait = (): Promise<void> =>
          act(async () => {
            await jest.advanceTimersByTimeAsync(1_000);
          });
        await render(
          <>
            <HomeSync />
            <HomeLinkTarget onChooseProject={jest.fn()} />
          </>,
        );
        await wait();
        unreadable = true;
        await click(`home-link-target-action-use-project-${PROJECT.id}`);
        await wait();
        expect(useHomeComposerStore.getState()).toMatchObject({
          workspaceId: PROJECT.id,
          linkTarget: {
            status: 'blocked',
            message: 'Couldn’t check which issue tracker Shop uses.',
          },
        });

        unreadable = false;
        await act(() =>
          loadOrganizationIssueTrackers([shared(PROJECT)], 'none'),
        );
        await wait();
        expect(useHomeComposerStore.getState().linkTarget).toMatchObject({
          status: 'ready',
          plan: { workspaceId: PROJECT.id },
        });
      });

      it('shows a save that lands after the trackers were read again, once the daemon’s answer expires (CAN-11203)', async () => {
        jest.useFakeTimers();
        trackers.set(PROJECT.id, 'linear');
        await loadOrganizationIssueTrackers([shared(PROJECT)], 'none');
        const lost = new SettingsOperationError({ code: 'uncertain' });
        const client = withOrganizationIssueTrackerRefresh({
          read: () => Promise.reject(new Error('not expected')),
          write: () => Promise.reject(lost),
          subscribe: () => (): void => undefined,
        });
        await expect(
          client.write('organization.settings.projectDefaults.update', {
            organizationId: 'org-1',
            expectedRevision: 0,
            items: [],
            issueTracker: { providerId: 'other', site: null },
            idempotencyKey: 'save-1',
          }),
        ).rejects.toBe(lost);
        await jest.advanceTimersByTimeAsync(20_000);
        trackers.set(PROJECT.id, 'other');
        await jest.advanceTimersByTimeAsync(70_000);
        expect(
          useOrganizationIssueTrackerStore.getState().byProject[PROJECT.id],
        ).toEqual({ providerId: 'other', site: null });
        const reads = asked.length;
        await jest.advanceTimersByTimeAsync(600_000);
        expect(asked).toHaveLength(reads);
      });

      it.each([
        {
          reply: 'uncertain',
          lost: new SettingsOperationError({ code: 'uncertain' }),
          check: 'works',
          fails: false,
          first: 'other',
        },
        {
          reply: 'uncertain',
          lost: new SettingsOperationError({ code: 'uncertain' }),
          check: 'fails too',
          fails: true,
          first: 'linear',
        },
        {
          reply: 'unreadable',
          lost: new SettingsOperationError({ code: 'invalid_response' }),
          check: 'works',
          fails: false,
          first: 'other',
        },
        {
          reply: 'missing',
          lost: new Error('Connection closed'),
          check: 'works',
          fails: false,
          first: 'other',
        },
      ])(
        'reads the trackers again after a save whose reply is $reply, without waiting for focus, when the next check $check (CAN-11202)',
        async ({ lost, fails, first }) => {
          jest.useFakeTimers();
          trackers.set(PROJECT.id, 'linear');
          useProjectsStore.setState({ projects: [shared(PROJECT)] });
          const client = withOrganizationIssueTrackerRefresh({
            read: () => Promise.reject(new Error('not expected')),
            write: () => {
              trackers.set(PROJECT.id, 'other');
              unreadable = fails;
              return Promise.reject(lost);
            },
            subscribe: () => (): void => undefined,
          });
          const InEffect = (): JSX.Element => (
            <span data-testid="in-effect">
              {useProjectIssueTracker(PROJECT.id)?.providerId}
            </span>
          );
          await render(<InEffect />);
          await settle();
          expect(find('in-effect').textContent).toBe('linear');

          await act(async () => {
            await expect(
              client.write('organization.settings.projectDefaults.update', {
                organizationId: 'org-1',
                expectedRevision: 0,
                items: [],
                issueTracker: { providerId: 'other', site: null },
                idempotencyKey: 'save-1',
              }),
            ).rejects.toBe(lost);
          });
          await settle();
          expect(find('in-effect').textContent).toBe(first);
          expect(asked).toEqual([PROJECT.id, PROJECT.id]);

          unreadable = false;
          await act(async () => {
            await jest.advanceTimersByTimeAsync(20_000);
          });
          expect(find('in-effect').textContent).toBe('other');
          expect(asked).toHaveLength(3);
        },
      );

      it('leaves the trackers alone after a save that was refused (CAN-11202)', async () => {
        jest.useFakeTimers();
        await loadOrganizationIssueTrackers([shared(PROJECT)], 'none');
        const refused = new SettingsOperationError({ code: 'forbidden' });
        const client = withOrganizationIssueTrackerRefresh({
          read: () => Promise.reject(new Error('not expected')),
          write: () => Promise.reject(refused),
          subscribe: () => (): void => undefined,
        });
        await expect(
          client.write('organization.settings.projectDefaults.update', {
            organizationId: 'org-1',
            expectedRevision: 0,
            items: [],
            issueTracker: { providerId: 'other', site: null },
            idempotencyKey: 'save-1',
          }),
        ).rejects.toBe(refused);
        await jest.advanceTimersByTimeAsync(20_000);
        expect(asked).toEqual([PROJECT.id]);
      });

      it('Home looks a bare key up again when the project’s tracker changes', async () => {
        jest.useFakeTimers();
        trackers.set(PROJECT.id, 'linear');
        searchIssueTrackerIssues.mockImplementation(() =>
          Promise.resolve({
            issues: [issue(trackers.get(PROJECT.id) ?? 'none')],
            failures: [],
          }),
        );
        draftOnHome(shared(PROJECT));
        const waitForPlan = (): Promise<void> =>
          act(async () => {
            await jest.advanceTimersByTimeAsync(1_000);
          });
        const plannedIssue = (): string =>
          JSON.stringify(useHomeComposerStore.getState().linkTarget);
        await render(<HomeSync />);
        await waitForPlan();
        expect(plannedIssue()).toContain('"providerId":"linear"');

        trackers.set(PROJECT.id, 'other');
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        await waitForPlan();
        expect(plannedIssue()).toContain('"providerId":"other"');
      });

      it('asks an older daemon again without the tracker choice it refuses (CAN-11062)', async () => {
        trackers.set(PROJECT.id, 'linear');
        refusesChoice = true;
        turnFlag(true);
        await act(() => loadOrganizationIssueTrackers([shared(PROJECT)]));
        expect(asked).toEqual([PROJECT.id, PROJECT.id]);
        expect(
          useOrganizationIssueTrackerStore.getState().byProject[PROJECT.id],
        ).toEqual({ providerId: 'linear', site: null });
      });

      it('reads the trackers of many projects a few at a time', async () => {
        const many = Array.from({ length: 20 }, (_, index) =>
          shared({ ...PROJECT, id: `project-${String(index)}` }),
        );
        let loading: Promise<void> | undefined;
        act(() => {
          loading = loadOrganizationIssueTrackers(many);
        });
        expect(asked).toHaveLength(6);
        await act(async () => loading);
        expect(new Set(asked).size).toBe(20);
        expect(asked).toHaveLength(20);
      });
    });

    it('Create Task leaves the issue tab when no tracker is left to search', async () => {
      linearConnected = false;
      useProjectsStore.setState({
        projects: [
          { ...PROJECT, issueTracker: { providerId: 'other', site: null } },
        ],
      });
      await render(
        <CreateTaskModal
          initialWorkspaceId={PROJECT.id}
          onClose={jest.fn()}
          onChooseChat={jest.fn()}
          onChoosePlan={jest.fn()}
          onChoosePipeline={jest.fn()}
        />,
      );
      await click('create-task-mode-other');
      find('create-task-other-connect');
      act(() => useProjectsStore.setState({ projects: [PROJECT] }));
      expect(query('create-task-other-connect')).toBeNull();
      expect(query('create-task-mode-other')).toBeNull();
      expect(find('create-task-text').getAttribute('rows')).toBe('6');
    });
  });
}
