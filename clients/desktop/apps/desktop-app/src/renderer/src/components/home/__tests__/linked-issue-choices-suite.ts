import { act, createElement, Fragment, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type {
  IssueTrackerSearchFailureReason,
  IssueTrackerSearchRequest,
} from '@canopy/protocol/issue-trackers';
import type { SingleRepoSidebarItem } from '@canopy/desktop-shared/types';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import {
  GITHUB_CONNECTION_CHANGED_EVENT,
  LINEAR_CONNECTION_CHANGED_EVENT,
  notifyLinearConnectionChanged,
} from '@/lib/integrationConnectionEvents';
import { abandonGitHubConnectOffer } from '@/lib/githubConnectOffer';
import { useJiraSitesStore } from '@/lib/offeredIssueTrackers';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useGitHubConnectOfferStore } from '@/stores/githubConnectOfferStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { HomeLinkTarget } from '../HomeLinkTargetChip';
import { HomeSendErrorBanner } from '../HomeSendErrorBanner';
import { useHomeLinkTargetSync } from '../homeLinkTargetSync';
import * as homeModelPreflight from '../homeModelPreflight';
import { dispatchHomeSend } from '../homeSend';

const LINK = 'https://linear.app/acme/issue/ABC-12/fix-the-picker';

const OTHER_SITE_LINK = LINK.replace('acme', 'globex');

const DOCS: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: 'project-docs',
  name: 'Docs',
  repoPath: '/repos/docs',
  color: 'blue',
  worktrees: [],
  collapsed: false,
  order: 0,
};

const SHOP: SingleRepoSidebarItem = {
  ...DOCS,
  id: 'project-shop',
  name: 'Shop',
  repoPath: '/repos/shop',
};

const pull = (number: number, repo = 'shop'): string =>
  `https://github.com/acme/${repo}/pull/${number}`;

function LinkHost(): JSX.Element {
  useHomeLinkTargetSync();
  return createElement(
    Fragment,
    null,
    createElement(HomeLinkTarget, {
      onChooseProject: (): void =>
        useHomeComposerStore.getState().selectWorkspace(SHOP.id, {
          explicit: true,
          preserveDraft: true,
        }),
    }),
    createElement(HomeSendErrorBanner, { onRetry: null }),
  );
}

export function registerLinkedIssueChoicesSuite(): void {
  describe('choices for a linked issue whose project has another issue with the same key (CAN-11188)', () => {
    const before = {
      projects: useProjectsStore.getState(),
      home: useHomeComposerStore.getState(),
      flags: useFeatureFlagsStore.getState(),
      navigation: useNavigationStore.getState(),
    };
    let api: PropertyDescriptor | undefined;
    let host: HTMLElement;
    let root: Root;
    let shopIsKnown: boolean;
    let shopIsUnreadable: boolean;
    let shopHasRemote: boolean;
    let gitHubToken: string;
    let docsRepo: string;
    let appearsAtSend: boolean;
    let shopFailure: IssueTrackerSearchFailureReason | null;
    let firstLinks: string[];
    let shopLinks: string[];
    let shopUrl: string;
    let beforeSearch: Promise<void>;
    const createWorktree = jest.fn<
      Promise<{ id: string } | undefined>,
      unknown[]
    >();

    beforeEach(() => {
      shopIsKnown = true;
      shopIsUnreadable = false;
      shopHasRemote = true;
      startLink = LINK;
      gitHubToken = '';
      docsRepo = 'docs';
      appearsAtSend = false;
      shopFailure = null;
      firstLinks = ['https://github.com/acme/shop'];
      shopLinks = ['https://github.com/acme/shop'];
      shopUrl = LINK;
      beforeSearch = Promise.resolve();
      createWorktree.mockReset().mockResolvedValue(undefined);
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          getRepoSlug: ({
            repoPath,
            failWhenUnreadable,
          }: {
            repoPath: string;
            failWhenUnreadable?: boolean;
          }) =>
            repoPath === SHOP.repoPath && (shopIsUnreadable || !shopHasRemote)
              ? failWhenUnreadable && shopIsUnreadable
                ? Promise.reject(new Error('Couldn’t read the remote.'))
                : Promise.resolve(null)
              : Promise.resolve({
                  owner: 'acme',
                  repo:
                    repoPath === SHOP.repoPath && shopIsKnown
                      ? 'shop'
                      : docsRepo,
                }),
          listUserGitHubRepos: () => {
            if (appearsAtSend) shopIsKnown = true;
            return Promise.resolve(
              ['shop', 'elsewhere'].map((name) => ({
                name,
                fullName: `acme/${name}`,
                ownerLogin: 'acme',
                cloneUrl: `https://github.com/acme/${name}.git`,
                isArchived: false,
              })),
            );
          },
          resolvePullRequest: ({ reference }: { reference: string }) => {
            const number = Number(reference.split('/').pop());
            if (number === 404)
              return Promise.reject(new Error('Pull request not found.'));
            return Promise.resolve({
              number,
              title: `Pull request ${number}`,
              headRefName: `branch-${number}`,
              url: reference,
            });
          },
          loadGitHubPat: () => Promise.resolve(gitHubToken),
          getGitHubCliStatus: () => Promise.resolve({ authenticated: false }),
          getDefaultCloneDirectory: () => Promise.resolve('/repos'),
          probeCloneDestination: () => Promise.resolve({}),
          github: { setForegroundWorktree: () => Promise.resolve() },
          homeListBranchTargets: () =>
            Promise.resolve({ supported: true, branches: [] }),
          searchIssueTrackerIssues: async ({
            projectId,
          }: IssueTrackerSearchRequest) => {
            await beforeSearch;
            const inShop = projectId === SHOP.id;
            if (shopFailure && inShop)
              return {
                issues: [],
                failures: [{ providerId: 'linear', reason: shopFailure }],
              };
            const id = inShop ? 'shop-issue' : 'first-issue';
            return {
              issues: [
                {
                  providerId: 'linear',
                  id,
                  identifier: 'ABC-12',
                  title: `Title of ${id}`,
                  description: `Steps of ${id}`,
                  url: inShop ? shopUrl : LINK,
                  branchName: `abc-12-${id}`,
                  attachments: (inShop ? shopLinks : firstLinks).map((url) => ({
                    url,
                  })),
                  attachmentsComplete: true,
                },
              ],
              failures: [],
            };
          },
        },
      });
      useProjectsStore.setState({
        projects: [DOCS, SHOP],
        hasHydratedProjects: true,
        createWorktree,
        addRemoteRepo: () =>
          Promise.reject(
            new Error('GitHubAuthFailureError: Sign in to GitHub.'),
          ),
      });
      jest
        .spyOn(homeModelPreflight, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
    });

    afterEach(() => {
      act(() => root.unmount());
      host.remove();
      jest.restoreAllMocks();
      useHomeComposerStore.getState().reset();
      useHomeComposerStore.setState(before.home, true);
      useProjectsStore.setState(before.projects, true);
      useFeatureFlagsStore.setState(before.flags, true);
      useNavigationStore.setState(before.navigation, true);
      useGitHubConnectOfferStore.setState({ offer: null });
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    });

    const home = (): ReturnType<typeof useHomeComposerStore.getState> =>
      useHomeComposerStore.getState();

    async function settle(): Promise<void> {
      const deadline = Date.now() + 5_000;
      do
        await act(
          () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
        );
      while (home().linkTarget.status === 'resolving' && Date.now() < deadline);
    }

    async function paste(): Promise<void> {
      act(() => {
        home().reset();
        useHomeComposerStore.setState({
          workspaceId: DOCS.id,
          workspaceSelectionExplicit: false,
          model: 'sonnet',
        });
        home().setDraft({ text: `Fix ${LINK}`, fileReferences: [] });
        root.render(createElement(LinkHost));
      });
      await settle();
    }

    const controls = (): HTMLElement[] =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          'button, [role="menuitemradio"]',
        ),
      );

    const labels = (): string[] =>
      controls().map((control) => control.textContent.trim());

    async function press(label: string): Promise<void> {
      const control = controls().find((candidate) =>
        candidate.textContent.trim().startsWith(label),
      );
      if (!control)
        throw new Error(`No “${label}” in ${JSON.stringify(labels())}`);
      act(() => control.click());
      await settle();
    }

    async function send(): Promise<void> {
      await act(async () => {
        await dispatchHomeSend();
      });
      await settle();
    }

    async function selectShop(): Promise<void> {
      act(() => {
        useNavigationStore.setState({ activePage: 'home' });
        home().selectWorkspace(SHOP.id, {
          explicit: true,
          preserveDraft: true,
        });
      });
      await settle();
    }

    const plan = (): unknown => {
      const { linkTarget } = home();
      return linkTarget.status === 'ready' ? linkTarget.plan : linkTarget;
    };

    const { snapshot } = before.flags;
    const offerJira = (on: boolean): void =>
      act(() =>
        useFeatureFlagsStore.setState({
          snapshot: {
            ...snapshot,
            values: {
              ...snapshot.values,
              [CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key]: on,
            },
          },
        }),
      );

    const chip = (): string =>
      host.querySelector('[data-testid="home-link-target"]')?.textContent ?? '';

    let startLink = LINK;
    const startFromLink = async (
      ...startFrom: string[]
    ): Promise<{ message: string; retryable: boolean | undefined }> => {
      const response = await dispatchAppAction({
        requestId: `linked-issue-choices-${Math.random()}`,
        source: 'assistant',
        action: {
          type: 'worktree.create_from_link',
          url: startLink,
          prompt: 'Fix it',
          ...(startFrom.length > 0 ? { startFrom } : {}),
        },
      });
      return {
        message: response.error?.message ?? '',
        retryable: response.error?.retryable,
      };
    };

    it('keeps the issue of the link’s site when the destination project uses another site, and names the site (CAN-11203)', async () => {
      shopUrl = OTHER_SITE_LINK;
      const keptIssue = {
        workspaceId: SHOP.id,
        branchTarget: { kind: 'issue', branchName: 'abc-12-first-issue' },
        issueContext: { id: 'first-issue' },
      };
      offerJira(true);
      await paste();
      expect(plan()).toMatchObject(keptIssue);
      expect(chip()).toMatch(/from acme/);

      act(() =>
        home().setDraft({
          text: `Fix ${LINK} or ${OTHER_SITE_LINK}`,
          fileReferences: [],
        }),
      );
      await settle();
      await press('ABC-12 (acme)');
      expect(plan()).toMatchObject(keptIssue);
      expect(chip()).toMatch(/from acme/);

      shopIsKnown = false;
      appearsAtSend = true;
      await startFromLink();
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ suggestedBranch: 'abc-12-first-issue' }),
      );
    });

    it('says which site the issue is from when the link’s site isn’t the connected one (CAN-11203)', async () => {
      shopUrl = OTHER_SITE_LINK;
      const pasteInShop = async (): Promise<void> => {
        await paste();
        act(() =>
          home().selectWorkspace(SHOP.id, {
            explicit: true,
            preserveDraft: true,
          }),
        );
        await settle();
        expect(plan()).toMatchObject({ issueContext: { id: 'shop-issue' } });
      };
      offerJira(true);
      await pasteInShop();
      expect(chip()).toMatch(/from globex/);
      expect(chip()).toMatch(/acme/);
      offerJira(false);
      await pasteInShop();
      expect(chip()).not.toMatch(/globex/);
    });

    it('says that a project isn’t connected to its issue’s pull request before “Use” leaves the pull request out (CAN-11203)', async () => {
      docsRepo = 'shop';
      shopLinks = [pull(9, 'elsewhere')];
      await paste();
      await press('Use Shop');
      expect(home().linkTarget.status).toBe('blocked');
      expect(chip()).toContain('acme/elsewhere');
      await press('Use Shop');
      const shopIssue = {
        kind: 'existing-project',
        workspaceId: SHOP.id,
        branchTarget: { kind: 'issue', branchName: 'abc-12-shop-issue' },
      };
      expect(plan()).toMatchObject(shopIssue);

      docsRepo = 'elsewhere';
      useProjectsStore.setState({
        projects: [DOCS, SHOP, { ...SHOP, id: 'shop-2', repoPath: '/shop-2' }],
      });
      await paste();
      await selectShop();
      await press('Use Shop without acme/elsewhere#9');
      expect(plan()).toMatchObject(shopIssue);
    });

    it('gets out of two projects whose issues point to each other’s repository (CAN-11203)', async () => {
      shopLinks = ['https://github.com/acme/docs'];
      await paste();
      await press('Choose project');
      expect(labels()).toEqual(
        expect.arrayContaining(['Use Docs', 'Use Shop']),
      );
      await press('Use Docs');
      expect(home().linkTarget.status).toBe('blocked');
      await press('Use Docs');
      expect(plan()).toMatchObject({
        kind: 'existing-project',
        workspaceId: DOCS.id,
        branchTarget: { kind: 'issue', branchName: 'abc-12-first-issue' },
      });
    });

    it('keeps the chosen agent and other choices when “Use” names the project that is already selected (CAN-11203)', async () => {
      docsRepo = 'shop';
      await paste();
      const newWorktreeBaseTarget = {
        kind: 'branch',
        branchName: 'release',
        isRemote: false,
      } as const;
      act(() =>
        useHomeComposerStore.setState({
          executionHarness: 'codex',
          newWorktreeBaseTarget,
          selectedRepoId: 'repo-1',
          pluginSelectionsEdited: true,
        }),
      );
      await press('Use Docs');
      expect(plan()).toMatchObject({ workspaceId: DOCS.id });
      expect(home()).toMatchObject({
        workspaceId: DOCS.id,
        workspaceSelectionExplicit: true,
        executionHarness: 'codex',
        newWorktreeBaseTarget,
        selectedRepoId: 'repo-1',
        pluginSelectionsEdited: true,
      });
    });

    it('takes the Orchestrator’s answer about which project to use (CAN-11203)', async () => {
      docsRepo = 'shop';
      const question = await startFromLink();
      expect(question.message).toContain('"Use Docs", "Use Shop"');
      expect(question.message).toContain('startFrom [');
      await startFromLink('Use Shop');
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ suggestedBranch: 'abc-12-shop-issue' }),
      );

      createWorktree.mockClear();
      shopLinks = [pull(9, 'elsewhere')];
      const mismatch = await startFromLink('Use Shop');
      expect(createWorktree).not.toHaveBeenCalled();
      expect(mismatch.message).toContain('acme/elsewhere');
      expect(mismatch.message).toContain('startFrom ["Use Shop", ');
      await startFromLink('Use Shop', 'Use Shop');
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ suggestedBranch: 'abc-12-shop-issue' }),
      );

      createWorktree.mockClear();
      firstLinks = [];
      shopLinks = [];
      await startFromLink('Use Shop');
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ suggestedBranch: 'abc-12-shop-issue' }),
      );
      createWorktree.mockClear();
      expect((await startFromLink('Use Nothing')).message).toContain(
        'Ask the user',
      );
      expect(createWorktree).not.toHaveBeenCalled();

      const addRemoteRepo = jest
        .fn<Promise<never>, unknown[]>()
        .mockRejectedValue(new Error('Clone failed.'));
      const secondShop = { ...SHOP, id: 'shop-2', repoPath: '/repos/shop-2' };
      useProjectsStore.setState({
        projects: [DOCS, SHOP, secondShop],
        addRemoteRepo,
      });
      shopLinks = [pull(9, 'elsewhere')];
      expect((await startFromLink()).message).toContain(
        '"Use Shop (project-shop)", "Use Shop (shop-2)"',
      );
      expect(
        (await startFromLink('Use Shop (project-shop)')).message,
      ).toContain('“Use Shop (project-shop)” starts without acme/elsewhere#9.');
      await startFromLink('Use Shop (project-shop)', 'Add as new project');
      expect(addRemoteRepo).toHaveBeenCalled();
    });

    it('doesn’t open “Change” late when an arrow key is pressed while the link is being checked (CAN-11203)', async () => {
      shopLinks = [pull(8)];
      offerJira(true);
      await paste();
      let answer = (): void => undefined;
      beforeSearch = new Promise((resolve) => {
        answer = resolve;
      });
      act(() => home().retryLinkTarget());
      const change = controls().find(
        (control) => control.textContent.trim() === 'Change',
      );
      expect(change?.getAttribute('aria-disabled')).toBe('true');
      act(() => {
        change?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
        );
      });
      answer();
      await settle();
      expect(home().linkTarget.status).toBe('ready');
      expect(document.querySelector('[role="menuitemradio"]')).toBeNull();
    });

    it('keeps a link’s send error when a tracker is disconnected (CAN-11203)', async () => {
      await paste();
      const sites = ['acme.atlassian.net', 'globex.atlassian.net'].map(
        (site) => ({
          site,
          linkHost: null,
          account: 'person@acme.example',
          state: 'connected' as const,
        }),
      );
      act(() => useJiraSitesStore.setState({ status: 'loaded', sites }));
      try {
        for (const [connectTracker, disconnect] of [
          ['linear', (): void => notifyLinearConnectionChanged(false)],
          [
            'jira',
            (): void => useJiraSitesStore.setState({ sites: sites.slice(1) }),
          ],
        ] as const) {
          act(() => home().setLinkSendError('Connect it.', { connectTracker }));
          act(disconnect);
          await settle();
          expect(home().sendError).not.toBeNull();
        }
        const [first, second] = sites;
        act(() =>
          useJiraSitesStore.setState({
            sites: [first, { ...second, state: 'reconnect' }],
          }),
        );
        act(() =>
          home().setLinkSendError('Connect it.', { connectTracker: 'jira' }),
        );
        act(() => useJiraSitesStore.setState({ sites: [first] }));
        await settle();
        expect(home().sendError).not.toBeNull();
        act(() => useJiraSitesStore.setState({ sites }));
        await settle();
        expect(home().sendError).toBeNull();
      } finally {
        act(() => useJiraSitesStore.setState({ status: 'idle', sites: [] }));
      }
    });

    it('tells the Orchestrator to ask what to start from, and keeps the issue when it runs again with each answer', async () => {
      const start = async (...startFrom: string[]): Promise<string> => {
        const response = await dispatchAppAction({
          requestId: `linked-issue-choices-${Math.random()}`,
          source: 'assistant',
          action: {
            type: 'worktree.create_from_link',
            url: LINK,
            prompt: 'Fix it',
            ...(startFrom.length > 0 ? { startFrom } : {}),
          },
        });
        const message = response.error?.message ?? '';
        if (createWorktree.mock.calls.length === 0) {
          expect(response.error?.retryable).toBe(false);
          expect(message).toMatch(/ask the user/i);
        }
        return message;
      };
      firstLinks = [pull(7), pull(8)];
      shopLinks = [pull(9), pull(10)];
      const first = await start();
      expect(first).toContain('acme/shop#7, acme/shop#8');
      const second = await start('acme/shop#8');
      expect(second).toContain('acme/shop#9, acme/shop#10');
      expect(second).toContain('startFrom ["acme/shop#8", ');
      expect(createWorktree).not.toHaveBeenCalled();
      await start('acme/shop#8', 'acme/shop#9');
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ existingBranch: 'branch-9' }),
      );

      firstLinks = ['shop', 'elsewhere'].map(
        (repo) => `https://github.com/acme/${repo}`,
      );
      shopLinks = firstLinks;
      await start('acme/shop');
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ suggestedBranch: 'abc-12-shop-issue' }),
      );

      createWorktree.mockClear();
      firstLinks = [pull(7)];
      shopLinks = firstLinks;
      expect(await start('acme/shop#99')).toContain('acme/shop#99');
      firstLinks = [pull(7), pull(8)];
      docsRepo = 'shop';
      shopLinks = firstLinks;
      expect(await start('acme/shop#8')).toContain(
        'startFrom ["acme/shop#8", ',
      );
      expect(createWorktree).not.toHaveBeenCalled();
      await start('acme/shop#8', 'Use Shop');
      expect(createWorktree).toHaveBeenLastCalledWith(
        SHOP.id,
        expect.objectContaining({ existingBranch: 'branch-8' }),
      );
    });

    it('gets out of a project whose issue points to a repository that isn’t a project, by adding it or by using the project', async () => {
      shopLinks = ['https://github.com/acme/elsewhere'];
      await paste();
      await press('Choose project');
      await press('Add as new project');
      expect(plan()).toMatchObject({
        kind: 'create-project',
        repository: { repo: 'elsewhere' },
        issueContext: { id: 'shop-issue' },
      });

      await paste();
      await press('Choose project');
      await press('Use Shop');
      expect(plan()).toMatchObject({
        kind: 'existing-project',
        workspaceId: SHOP.id,
        branchTarget: { kind: 'issue', branchName: 'abc-12-shop-issue' },
        issueContext: { id: 'shop-issue' },
      });

      await paste();
      await press('Choose project');
      shopIsUnreadable = true;
      await press('Use Shop');
      expect(home().linkTarget).toMatchObject({
        status: 'blocked',
        actions: [{ kind: 'retry' }, { kind: 'choose-project' }],
      });
      await selectShop();
      const unreadable = await startFromLink();
      expect(unreadable.retryable).toBe(true);
      expect(unreadable.message).toContain('Couldn’t read Shop’s repository');
      expect(unreadable.message).toContain('"Use <project name>"');
      startLink = pull(9, 'elsewhere');
      expect(await startFromLink()).toEqual({
        message: 'Couldn’t read Shop’s repository. Try again.',
        retryable: true,
      });
      startLink = LINK;

      shopIsUnreadable = false;
      shopHasRemote = false;
      const unconnected = await startFromLink();
      expect(unconnected.message).toContain('Shop isn’t connected to');
      expect(unconnected.message).toContain('"Add as new project"');
      docsRepo = 'elsewhere';
      firstLinks = shopLinks;
      await startFromLink();
      expect(createWorktree).toHaveBeenLastCalledWith(
        DOCS.id,
        expect.anything(),
      );
      shopIsUnreadable = true;
      shopHasRemote = true;

      docsRepo = 'shop';
      shopLinks = ['https://github.com/acme/shop'];
      firstLinks = shopLinks;
      await paste();
      await selectShop();
      expect(chip()).toContain('Couldn’t read Shop’s repository');
      expect((await startFromLink()).message).toContain(
        'Ask the user which project to use: "Use Docs".',
      );
      await press('Use Docs');
      expect(plan()).toMatchObject({
        kind: 'existing-project',
        workspaceId: DOCS.id,
      });
    });

    it('stays in the project that was picked while its issue’s pull request is chosen', async () => {
      docsRepo = 'shop';
      shopLinks = [pull(7), pull(8)];
      await paste();
      await press('Use Shop');
      await press('acme/shop#8');
      expect(plan()).toMatchObject({
        kind: 'existing-project',
        workspaceId: SHOP.id,
        branchTarget: { kind: 'pr', number: 8 },
        issueContext: { id: 'shop-issue' },
      });
    });

    it('clears a link’s send error when the link is dismissed', async () => {
      firstLinks = [pull(7), pull(8)];
      await paste();
      await send();
      expect(home().sendError).not.toBeNull();
      const dismiss = host.querySelector<HTMLElement>(
        '[data-testid="home-link-target-dismiss"]',
      );
      act(() => dismiss?.click());
      await settle();
      expect(home().linkTarget.status).toBe('idle');
      expect(home().sendError).toBeNull();

      await paste();
      act(() => home().setLinkSendError('Remove the file mentions.'));
      act(() => home().setMode('pipeline'));
      await settle();
      expect(home().sendError).toBeNull();

      await paste();
      act(() => home().setLinkSendError('Remove the file mentions.'));
      act(() =>
        home().setDraft({
          text: `Fix ${LINK.replace('ABC-12', 'ABC-13')}`,
          fileReferences: [],
        }),
      );
      await settle();
      expect(home().sendError).toBeNull();
    });

    it('clears a link’s send error when its tracker is connected in Settings, and keeps any other error', async () => {
      const connected = (): void => {
        window.dispatchEvent(new Event(LINEAR_CONNECTION_CHANGED_EVENT));
      };
      shopIsKnown = false;
      appearsAtSend = true;
      await paste();
      shopFailure = 'not-connected';
      await send();
      expect(labels()).toContain('Connect Linear');
      act(() => root.render(null));
      shopFailure = null;
      act(connected);
      act(() => root.render(createElement(LinkHost)));
      await settle();
      expect(home().sendError).toBeNull();
      expect(plan()).toMatchObject({ workspaceId: SHOP.id });

      act(() => home().setSendError('Something else went wrong.'));
      act(connected);
      await settle();
      expect(home().sendError).not.toBeNull();
    });

    it('clears a link’s send error when GitHub is connected in Settings, and only when GitHub caused it', async () => {
      const connectionChanged = async (): Promise<void> => {
        act(() => {
          window.dispatchEvent(new Event(GITHUB_CONNECTION_CHANGED_EVENT));
        });
        await settle();
      };
      shopIsKnown = false;
      await paste();
      await send();
      const { offer, clearOffer } = useGitHubConnectOfferStore.getState();
      if (!offer) throw new Error('No GitHub connect offer');
      clearOffer();
      act(() => abandonGitHubConnectOffer(offer.continuation));
      expect(home().sendError).not.toBeNull();
      await connectionChanged();
      expect(home().sendError).not.toBeNull();
      gitHubToken = 'fake-token';
      await connectionChanged();
      expect(home().sendError).toBeNull();

      act(() => home().setLinkSendError('Remove the file mentions.'));
      await connectionChanged();
      expect(home().sendError).not.toBeNull();
    });

    it('sends with the pull request that was chosen when its project appears after the plan was made', async () => {
      shopIsKnown = false;
      appearsAtSend = true;
      firstLinks = [pull(7), pull(8)];
      shopLinks = [pull(7), pull(8)];
      await paste();
      await press('acme/shop#8');
      expect(plan()).toMatchObject({
        kind: 'create-project',
        pending: { kind: 'pr', number: 8 },
      });
      await send();
      expect(createWorktree).toHaveBeenCalledWith(
        SHOP.id,
        expect.objectContaining({ existingBranch: 'branch-8' }),
      );
    });

    it('doesn’t use one site’s issue when the other site’s link was chosen', async () => {
      await paste();
      act(() =>
        home().setDraft({
          text: `Fix ${LINK} or ${LINK.replace('acme', 'globex')}`,
          fileReferences: [],
        }),
      );
      await settle();
      await press('ABC-12 (globex)');
      expect(home().linkTarget.status).toBe('blocked');
      expect(labels()).toContain('Try again');
    });

    it('asks for the destination issue’s pull request after a repository was chosen for the first issue', async () => {
      firstLinks = ['shop', 'elsewhere'].map(
        (repo) => `https://github.com/acme/${repo}`,
      );
      shopLinks = [pull(8), pull(9)];
      await paste();
      await press('acme/shop');
      expect(labels()).toEqual(
        expect.arrayContaining(['acme/shop#8', 'acme/shop#9']),
      );
      await press('acme/shop#9');
      expect(plan()).toMatchObject({
        workspaceId: SHOP.id,
        branchTarget: { kind: 'pr', number: 9 },
      });
    });

    it('keeps the pull request choice on the destination issue’s list when both issues link several', async () => {
      firstLinks = [pull(7), pull(8)];
      shopLinks = [pull(9), pull(10)];
      await paste();
      await press('acme/shop#8');
      await press('acme/shop#9');
      expect(plan()).toMatchObject({
        kind: 'existing-project',
        workspaceId: SHOP.id,
        branchTarget: { kind: 'pr', number: 9 },
        issueContext: { id: 'shop-issue' },
      });
    });

    it('shows the destination issue’s pull request before the send and sends with what it is changed to', async () => {
      firstLinks = [pull(7)];
      shopLinks = [pull(8)];
      offerJira(false);
      await paste();
      expect(chip()).toContain('PR #8');
      expect(labels()).not.toContain('Change');

      offerJira(true);
      await paste();
      expect(chip()).toContain('PR #8');
      controls()
        .find((control) => control.textContent.trim() === 'Change')
        ?.focus();
      await press('Change');
      await press('Branch abc-12-shop-issue');
      expect(document.activeElement?.textContent.trim()).toBe('Change');
      expect(chip()).toContain('abc-12-shop-issue');
      expect(chip()).not.toContain('PR #8');
      await press('Change');
      await press('PR #8');
      expect(chip()).toContain('PR #8');
      shopLinks = [pull(8), pull(404)];
      await paste();
      await press('acme/shop#8');
      await press('Change');
      await press('PR #404');
      expect(home().linkTarget.status).toBe('blocked');
      await press('Change');
      await press('PR #8');
      expect(chip()).toContain('PR #8');
      await press('Change');
      await press('Branch abc-12-shop-issue');
      await send();
      expect(createWorktree).toHaveBeenCalledTimes(1);
      expect(createWorktree).toHaveBeenCalledWith(
        SHOP.id,
        expect.not.objectContaining({ existingBranch: 'branch-8' }),
      );
    });
  });
}
