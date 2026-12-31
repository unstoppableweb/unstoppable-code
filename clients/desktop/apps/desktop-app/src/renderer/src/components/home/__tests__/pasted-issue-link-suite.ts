import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  IssueTrackerSearchFailureReason,
  IssueTrackerSearchRequest,
} from '@canopy/protocol/issue-trackers';
import type { SingleRepoSidebarItem } from '@canopy/desktop-shared/types';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import * as issueTrackers from '@/lib/issueTrackers';
import { useProjectsStore } from '@/stores/projectsStore';
import * as homeLinkTarget from '../homeLinkTarget';
import { syncHomeLinkTarget } from '../homeLinkTargetSync';
import * as homeModelPreflight from '../homeModelPreflight';
import { dispatchHomeSend } from '../homeSend';
import { HomeSendErrorBanner } from '../HomeSendErrorBanner';

const LINK = 'https://linear.app/acme/issue/ABC-12/fix-the-picker';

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

export function registerPastedIssueLinkSuite(): void {
  describe('the first prompt for a pasted issue link whose project appears after the plan was made (CAN-11147)', () => {
    const before = {
      projects: useProjectsStore.getState(),
      home: useHomeComposerStore.getState(),
    };
    let api: PropertyDescriptor | undefined;
    let shopIsKnown: boolean;
    let shopFailure: IssueTrackerSearchFailureReason | null;
    let shopLinks: string[];
    let prompt: jest.SpyInstance<string>;
    const createWorktree = jest.fn<
      Promise<{ id: string } | undefined>,
      unknown[]
    >();

    beforeEach(() => {
      shopIsKnown = false;
      shopFailure = null;
      shopLinks = ['https://github.com/acme/shop'];
      createWorktree.mockReset().mockResolvedValue(undefined);
      api = Object.getOwnPropertyDescriptor(window, 'api');
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          getRepoSlug: ({ repoPath }: { repoPath: string }) =>
            Promise.resolve({
              owner: 'acme',
              repo: repoPath === SHOP.repoPath && shopIsKnown ? 'shop' : 'docs',
            }),
          listUserGitHubRepos: () => {
            shopIsKnown = true;
            return Promise.resolve([
              {
                name: 'shop',
                fullName: 'acme/shop',
                ownerLogin: 'acme',
                cloneUrl: 'https://github.com/acme/shop.git',
                isArchived: false,
              },
            ]);
          },
          resolvePullRequest: ({ reference }: { reference: string }) =>
            Promise.resolve({
              number: Number(reference.split('/').pop()),
              title: 'Fix the picker',
              headRefName: 'fix-the-picker',
              url: reference,
            }),
          github: { setForegroundWorktree: () => Promise.resolve() },
          homeListBranchTargets: () =>
            Promise.resolve({ supported: true, branches: [] }),
          searchIssueTrackerIssues: ({
            projectId,
          }: IssueTrackerSearchRequest) => {
            const from = projectId ?? 'no-project';
            if (shopFailure && projectId === SHOP.id)
              return Promise.resolve({
                issues: [],
                failures: [{ providerId: 'linear', reason: shopFailure }],
              });
            return Promise.resolve({
              issues: [
                {
                  providerId: 'linear',
                  id: `issue-${from}`,
                  identifier: 'ABC-12',
                  title: `Title in ${from}`,
                  description: `Steps in ${from}`,
                  url: LINK,
                  branchName: 'abc-12',
                  attachments: (projectId === SHOP.id
                    ? shopLinks
                    : ['https://github.com/acme/shop']
                  ).map((url) => ({ url })),
                  attachmentsComplete: true,
                },
              ],
              failures: [],
            });
          },
        },
      });
      useProjectsStore.setState({
        projects: [DOCS, SHOP],
        hasHydratedProjects: true,
        createWorktree,
      });
      prompt = jest.spyOn(homeLinkTarget, 'homeLinkPromptWithIssueContext');
      jest
        .spyOn(homeModelPreflight, 'preflightHomeModel')
        .mockResolvedValue({ ok: true });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      useHomeComposerStore.getState().reset();
      useHomeComposerStore.setState(before.home, true);
      useProjectsStore.setState(before.projects, true);
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    });

    async function linkIsResolved(): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (
        useHomeComposerStore.getState().linkTarget.status === 'resolving' &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 20));
    }

    async function planFromNewTask(): Promise<void> {
      useHomeComposerStore.getState().reset();
      useHomeComposerStore.setState({
        workspaceId: DOCS.id,
        workspaceSelectionExplicit: false,
        model: 'sonnet',
      });
      useHomeComposerStore
        .getState()
        .setDraft({ text: `Fix ${LINK}`, fileReferences: [] });
      syncHomeLinkTarget();
      await linkIsResolved();
      expect(useHomeComposerStore.getState().linkTarget).toMatchObject({
        status: 'ready',
        plan: { kind: 'create-project' },
      });
    }

    it('carries that project’s issue when it is sent from New task', async () => {
      await planFromNewTask();

      await dispatchHomeSend();
      expect(createWorktree).toHaveBeenCalledWith(SHOP.id, expect.anything());
      expect(prompt).toHaveLastReturnedWith(
        expect.stringContaining(`Steps in ${SHOP.id}`),
      );
    });

    it('offers Connect in the send error when that project’s lookup needs a connection, and only Try again when it doesn’t (CAN-11168)', async () => {
      const openSettings = jest
        .spyOn(issueTrackers, 'openIssueTrackerSettings')
        .mockReturnValue(undefined);
      const retry = jest.fn();
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      const buttons = (): string[] =>
        Array.from(host.querySelectorAll('button'))
          .map((button) => button.textContent.trim())
          .filter((label) => label !== '');
      try {
        for (const [reason, offered] of [
          ['not-connected', ['Try again', 'Connect Linear']],
          ['unauthorized', ['Try again', 'Connect Linear']],
          ['rate-limited', ['Try again']],
        ] as const) {
          shopIsKnown = false;
          shopFailure = null;
          await planFromNewTask();
          shopFailure = reason;
          await dispatchHomeSend();
          expect(createWorktree).not.toHaveBeenCalled();
          await act(async () => {
            root.render(createElement(HomeSendErrorBanner, { onRetry: retry }));
            await Promise.resolve();
          });
          expect(buttons()).toEqual(offered);
        }

        shopIsKnown = false;
        shopFailure = null;
        await planFromNewTask();
        shopFailure = 'not-connected';
        await act(async () => {
          await dispatchHomeSend();
        });
        act(() => {
          Array.from(host.querySelectorAll('button'))
            .find((button) => button.textContent.trim() === 'Connect Linear')
            ?.click();
        });
        expect(openSettings.mock.calls).toEqual([['linear']]);
        expect(retry).not.toHaveBeenCalled();
        act(() => {
          useHomeComposerStore
            .getState()
            .setSendError('Something else went wrong.');
        });
        expect(buttons()).toEqual([]);
      } finally {
        act(() => root.unmount());
        host.remove();
      }
    });

    it('asks which pull request to use when that project’s issue links several, instead of offering a retry that can’t work (CAN-11168)', async () => {
      await planFromNewTask();
      shopLinks = [
        'https://github.com/acme/shop/pull/7',
        'https://github.com/acme/shop/pull/8',
      ];
      await dispatchHomeSend();
      expect(createWorktree).not.toHaveBeenCalled();
      const { sendError, sendErrorRetryable } = useHomeComposerStore.getState();
      expect(sendError).not.toBeNull();
      expect(sendErrorRetryable).toBe(false);
      await linkIsResolved();
      const { linkTarget, chooseLinkStartPoint } =
        useHomeComposerStore.getState();
      const choices =
        linkTarget.status === 'blocked'
          ? linkTarget.actions.flatMap((action) =>
              action.kind === 'choose-attachment' ? [action] : [],
            )
          : [];
      expect(choices).toHaveLength(2);
      if (linkTarget.status !== 'blocked') return;
      chooseLinkStartPoint(choices[1], linkTarget.key);
      expect(useHomeComposerStore.getState().sendError).toBeNull();
      syncHomeLinkTarget();
      await linkIsResolved();
      expect(useHomeComposerStore.getState().linkTarget).toMatchObject({
        status: 'ready',
        plan: {
          kind: 'existing-project',
          workspaceId: SHOP.id,
          branchTarget: { kind: 'pr', number: 8 },
          issueContext: { title: `Title in ${SHOP.id}` },
        },
      });
    });

    it('carries that project’s issue when the Orchestrator starts it', async () => {
      createWorktree.mockResolvedValue({ id: 'tree-1' });
      await dispatchAppAction({
        requestId: `pasted-issue-link-${Math.random()}`,
        source: 'assistant',
        action: {
          type: 'worktree.create_from_link',
          url: LINK,
          prompt: 'Fix it',
        },
      });
      expect(createWorktree).toHaveBeenCalledWith(SHOP.id, expect.anything());
      expect(prompt).toHaveLastReturnedWith(
        expect.stringContaining(`Steps in ${SHOP.id}`),
      );
    });

    it('tells the Orchestrator to ask the user when that project’s issue needs a choice (CAN-11168)', async () => {
      shopLinks = [
        'https://github.com/acme/shop/pull/7',
        'https://github.com/acme/shop/pull/8',
      ];
      const response = await dispatchAppAction({
        requestId: `pasted-issue-link-${Math.random()}`,
        source: 'assistant',
        action: {
          type: 'worktree.create_from_link',
          url: LINK,
          prompt: 'Fix it',
        },
      });
      expect(createWorktree).not.toHaveBeenCalled();
      expect(JSON.stringify(response)).toMatch(/ask the user/i);
      expect(response).toMatchObject({
        ok: false,
        error: { retryable: false },
      });
    });
  });
}
