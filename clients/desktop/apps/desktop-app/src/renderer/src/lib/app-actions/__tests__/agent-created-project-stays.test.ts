/** @jest-environment jsdom */
import type {
  ChatProjectData,
  MultiRepoSidebarItem,
  SidebarItem,
  SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import { navigateAfterRepositoryWorkspaceCreated } from '@/lib/postWorkspaceCreateNavigation';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

/**
 * CAN-8701: a project the Orchestrator or a Bot creates from chat joins the
 * project list while the person stays where they were, composer included. A
 * create the window makes itself, like the Add project dialog's, still opens
 * the new project.
 */

const ORG_ID = 'org-1';

function codeProject(id: string, name: string, order: number): SidebarItem {
  const project: SingleRepoSidebarItem = {
    type: 'single-repo',
    id,
    name,
    repoPath: `/repos/${id}`,
    color: '#3B82F6',
    collapsed: false,
    order,
    worktrees: [],
  };
  return project;
}

function multiRepoProject(
  id: string,
  name: string,
  order: number,
): MultiRepoSidebarItem {
  return {
    type: 'multi-repo',
    id,
    name,
    color: '#3B82F6',
    repos: [],
    worktrees: [],
    collapsed: false,
    order,
  };
}

const EXISTING = codeProject('ws-existing', 'Existing', 0);

/** What main holds; the fake `loadProjects` reads it as main's index. */
let mainProjects: SidebarItem[];
const openWorkspaceSettings = jest.fn();
const activateCreatedCoworkWorkspace = jest.fn(() => Promise.resolve(true));

function selectOrganization(): void {
  useWorkspaceContextStore.setState({
    hydrated: true,
    state: {
      context: { kind: 'organization', organizationId: ORG_ID },
      revision: 1,
      organizations: [
        {
          id: ORG_ID,
          name: 'Acme',
          role: 'MEMBER',
        },
      ],
    },
  });
}

beforeEach(() => {
  mainProjects = [EXISTING];
  openWorkspaceSettings.mockClear();
  activateCreatedCoworkWorkspace.mockClear();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      createWorkspace: ({ name }: { name: string }) => {
        mainProjects = [
          ...mainProjects,
          multiRepoProject('ws-multi', name, mainProjects.length),
        ];
        return Promise.resolve({ id: 'ws-multi' });
      },
      orgProjects: {
        getMemberCodeEligibility: () => Promise.resolve('eligible'),
        createMemberCodeProject: ({ name }: { name: string }) => {
          mainProjects = [
            ...mainProjects,
            codeProject('ws-code', name, mainProjects.length),
          ];
          return Promise.resolve({
            ok: true,
            organizationProjectId: 'org-project-code',
            localWorkspaceId: 'ws-code',
          });
        },
        createMemberMultiRepoProject: ({ name }: { name: string }) => {
          mainProjects = [
            ...mainProjects,
            multiRepoProject('ws-org-multi', name, mainProjects.length),
          ];
          return Promise.resolve({
            ok: true,
            organizationProjectId: 'org-project-multi',
            localWorkspaceId: 'ws-org-multi',
          });
        },
      },
    },
  });
  useFeatureFlagsStore.setState((state) => ({
    snapshot: {
      ...state.snapshot,
      values: {
        ...state.snapshot.values,
        [CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key]: true,
      },
    },
  }));
  useProjectsStore.setState({
    projects: [EXISTING],
    hasHydratedProjects: true,
    loadProjects: () => {
      useProjectsStore.setState({ projects: mainProjects });
      return Promise.resolve();
    },
  });
  const chatProjects: ChatProjectData[] = [];
  useStandaloneChatStore.setState({
    chatProjects,
    createOrgCoworkProject: ({ name }) => {
      useStandaloneChatStore.setState({
        chatProjects: [
          ...useStandaloneChatStore.getState().chatProjects,
          { id: 'ws-cowork', name, createdAt: '2026-12-02T00:00:00Z' },
        ],
      });
      return Promise.resolve({
        ok: true,
        organizationProjectId: 'org-project-cowork',
        localWorkspaceId: 'ws-cowork',
        attachedGitRepository: false,
      });
    },
    activateCreatedCoworkWorkspace,
  });
  useNavigationStore.setState({ activePage: 'bots', openWorkspaceSettings });
  useHomeComposerStore.getState().selectWorkspace('ws-existing');
  selectOrganization();
});

/** Where the person is: the page and the composer's project. */
function personView(): { page: string; composerProject: string | null } {
  return {
    page: useNavigationStore.getState().activePage,
    composerProject: useHomeComposerStore.getState().workspaceId,
  };
}

const STAYED = { page: 'bots', composerProject: 'ws-existing' };

function projectIds(): string[] {
  return useProjectsStore.getState().projects.map((project) => project.id);
}

let requestCount = 0;
function dispatchFromChat(
  action: Parameters<typeof dispatchAppAction>[0]['action'],
  source: 'assistant' | 'ui' = 'assistant',
): ReturnType<typeof dispatchAppAction> {
  requestCount += 1;
  return dispatchAppAction({
    requestId: `create-${requestCount}`,
    source,
    action,
  });
}

describe('a project an agent creates leaves the person where they were (CAN-8701)', () => {
  it('org_project.create_code adds the project and keeps the page and composer', async () => {
    const response = await dispatchFromChat({
      type: 'org_project.create_code',
      name: 'Payments',
    });
    expect(response.ok).toBe(true);
    expect(response.result).toMatchObject({
      workspaceId: 'ws-code',
      message: 'Created Payments in Acme.',
    });
    expect(response.result).not.toHaveProperty('opened');
    expect(projectIds()).toEqual(['ws-existing', 'ws-code']);
    expect(personView()).toEqual(STAYED);
  });

  it('three creates in a row never move the person', async () => {
    for (const name of ['One', 'Two', 'Three']) {
      const response = await dispatchFromChat({
        type: 'org_project.create_code',
        name,
      });
      expect(response.ok).toBe(true);
      expect(personView()).toEqual(STAYED);
    }
  });

  it('org_project.create_cowork adds the project without opening it', async () => {
    const response = await dispatchFromChat({
      type: 'org_project.create_cowork',
      name: 'Launch plan',
    });
    expect(response.ok).toBe(true);
    expect(response.result).toMatchObject({
      workspaceId: 'ws-cowork',
      message: 'Created Launch plan in Acme.',
    });
    expect(
      useStandaloneChatStore.getState().chatProjects.map((p) => p.id),
    ).toEqual(['ws-cowork']);
    expect(activateCreatedCoworkWorkspace).not.toHaveBeenCalled();
    expect(personView()).toEqual(STAYED);
  });

  it('workspace.create_multi_repo in an organization adds the project without opening its settings', async () => {
    const response = await dispatchFromChat({
      type: 'workspace.create_multi_repo',
      name: 'Platform',
    });
    expect(response.ok).toBe(true);
    expect(response.result).toMatchObject({
      workspaceId: 'ws-org-multi',
      state: 'created',
      message:
        'Created Platform in Acme. Add its repositories in project settings.',
    });
    expect(response.result).not.toHaveProperty('settingsOpened');
    expect(projectIds()).toEqual(['ws-existing', 'ws-org-multi']);
    expect(openWorkspaceSettings).not.toHaveBeenCalled();
    expect(personView()).toEqual(STAYED);
  });

  it('workspace.create_multi_repo in Personal adds the project without opening its settings', async () => {
    useWorkspaceContextStore.setState({
      state: {
        context: { kind: 'personal' },
        revision: 2,
        organizations: [],
      },
    });
    const response = await dispatchFromChat({
      type: 'workspace.create_multi_repo',
      name: 'Platform',
    });
    expect(response.ok).toBe(true);
    expect(response.result).toMatchObject({
      workspaceId: 'ws-multi',
      message: 'Created Platform. Add its repositories in project settings.',
    });
    expect(projectIds()).toEqual(['ws-existing', 'ws-multi']);
    expect(openWorkspaceSettings).not.toHaveBeenCalled();
    expect(personView()).toEqual(STAYED);
  });
});

describe('a project the person creates still opens (CAN-8701)', () => {
  it('a create the window requests itself opens the new project', async () => {
    const response = await dispatchFromChat(
      { type: 'org_project.create_code', name: 'Payments' },
      'ui',
    );
    expect(response.ok).toBe(true);
    expect(personView()).toEqual({ page: 'home', composerProject: 'ws-code' });
  });

  it('a multi-repo create the window requests itself opens its settings', async () => {
    const response = await dispatchFromChat(
      { type: 'workspace.create_multi_repo', name: 'Platform' },
      'ui',
    );
    expect(response.ok).toBe(true);
    expect(response.result).toMatchObject({ settingsOpened: true });
    expect(openWorkspaceSettings).toHaveBeenCalledWith({
      workspaceId: 'ws-org-multi',
      initialTab: 'repositories',
    });
  });

  it("the Add project dialog's navigation opens the new project", () => {
    useProjectsStore.setState({
      projects: [EXISTING, codeProject('ws-new', 'New', 1)],
    });
    navigateAfterRepositoryWorkspaceCreated('ws-new', { explicit: true });
    expect(personView()).toEqual({ page: 'home', composerProject: 'ws-new' });
    expect(useHomeComposerStore.getState().workspaceSelectionExplicit).toBe(
      true,
    );
  });
});
