import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { ProjectSetupPanel } from '../../../../capability/project-setup/ProjectSetupPanel';
import { issueTrackerOffers } from '../../../../issue-trackers/issue-tracker-offers';
import { SettingsHostProvider, type SettingsUiHost } from '../../../host';
import { ProjectDefaultsSection } from '../project-defaults-section';

const OTHER_TRACKER: IssueTrackerProviderDescriptor = {
  id: 'other',
  label: 'Other',
  ticketNoun: 'issue',
};
const BOTH = [LINEAR_ISSUE_TRACKER, OTHER_TRACKER];
const LINEAR: IssueTrackerConnection = { providerId: 'linear', site: null };
const OTHER: IssueTrackerConnection = { providerId: 'other', site: null };
const ORGANIZATION_ID = 'org-1';
const PROJECT_ID = 'project-1';

const DETAIL: OrganizationDetail = {
  id: ORGANIZATION_ID,
  name: 'Example',
  viewerRole: 'ADMIN',
  members: [],
  subTeams: [],
  usageStatsMinRole: 'ADMIN',
  canViewUsageStats: true,
  logoUrl: null,
  githubConnection: { connected: false, accountLogin: null },
};

interface FakeServer {
  canEdit: boolean;
  knowsTrackers: boolean;
  organizationDefault: IssueTrackerConnection | null;
  chosen: IssueTrackerConnection | null;
  saving: Promise<void> | null;
  readonly writes: { operation: string; input: Record<string, unknown> }[];
}

function hostFor(
  server: FakeServer,
  enabled: boolean,
  providers: readonly IssueTrackerProviderDescriptor[],
): SettingsUiHost {
  const defaults = (): object => ({
    organizationId: ORGANIZATION_ID,
    revision: server.writes.length,
    items: [],
    candidates: [],
    canEdit: server.canEdit,
    ...(server.knowsTrackers
      ? { issueTracker: server.organizationDefault }
      : {}),
  });
  const setup = (): object => ({
    projectId: PROJECT_ID,
    organizationId: ORGANIZATION_ID,
    revision: server.writes.length,
    organizationDefaults: [],
    added: [],
    removed: [],
    dismissedRecommendations: [],
    canEdit: server.canEdit,
    ...(server.knowsTrackers
      ? {
          issueTracker: {
            chosen: server.chosen,
            organizationDefault: server.organizationDefault,
          },
        }
      : {}),
  });
  const client = {
    read: (operation: string): Promise<object> =>
      Promise.resolve(
        operation === 'organization.projects.setup' ? setup() : defaults(),
      ),
    write: async (
      operation: string,
      input: Record<string, unknown> & {
        issueTracker: IssueTrackerConnection | null;
      },
    ): Promise<object> => {
      server.writes.push({ operation, input });
      await server.saving;
      if (operation === 'organization.projects.setup.update') {
        server.chosen = input.issueTracker;
        return setup();
      }
      server.organizationDefault = input.issueTracker;
      return defaults();
    },
    subscribe: () => (): void => undefined,
  };
  const router = { push: jest.fn(), replace: jest.fn(), refresh: jest.fn() };
  const params = new URLSearchParams();
  const navigation = { openExternal: jest.fn() };
  return {
    client,
    useRouter: () => router,
    usePathname: () => '/organizations/org-1/settings',
    useSearchParams: () => params,
    useNavigation: () => navigation,
    useBrand: () => ({ displayName: 'Example' }),
    webOrigin: () => 'https://web.test',
    privacy: { blockClassName: '', maskClassName: '' },
    logger: () => ({
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    }),
    useIssueTrackerOffers: () => issueTrackerOffers(enabled, providers),
  } as unknown as SettingsUiHost;
}

export function registerIssueTrackerChoiceSuite(): void {
  describe('an organization’s issue tracker settings (CAN-11066)', () => {
    let container: HTMLElement;
    let root: Root;
    let server: FakeServer;

    beforeEach(() => {
      server = {
        canEdit: true,
        knowsTrackers: true,
        organizationDefault: null,
        chosen: null,
        saving: null,
        writes: [],
      };
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
    });

    const query = (testId: string): HTMLElement | null =>
      document.querySelector(`[data-testid="${testId}"]`);
    const find = (testId: string): HTMLElement => {
      const element = query(testId);
      if (!element) throw new Error(`${testId} is not on screen`);
      return element;
    };
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 6; turn += 1)
        await act(async () => {
          await Promise.resolve();
        });
    };
    const click = async (testId: string): Promise<void> => {
      act(() => find(testId).click());
      await settle();
    };
    const show = async (
      page: 'defaults' | 'project',
      enabled = true,
      providers: readonly IssueTrackerProviderDescriptor[] = BOTH,
    ): Promise<void> => {
      const host = hostFor(server, enabled, providers);
      const content: JSX.Element =
        page === 'defaults' ? (
          <ProjectDefaultsSection detail={DETAIL} />
        ) : (
          <ProjectSetupPanel
            client={host.client}
            projectId={PROJECT_ID}
            issueTrackerOffers={issueTrackerOffers(enabled, providers)}
          />
        );
      act(() =>
        root.render(
          <SettingsHostProvider
            key={`${page}-${String(server.canEdit)}-${String(enabled)}-${providers.length}`}
            host={host}
          >
            {content}
          </SettingsHostProvider>,
        ),
      );
      await settle();
    };

    it.each([
      [
        'defaults',
        'organization-project-defaults',
        'organization-issue-tracker',
      ],
      ['project', 'project-setup-panel', 'project-setup-issue-tracker-choice'],
    ] as const)(
      'hides the %s setting with the flag off, one tracker or a server that doesn’t know it',
      async (page, surface, setting) => {
        await show(page);
        find(setting);
        await show(page, false);
        find(surface);
        expect(query(setting)).toBeNull();
        await show(page, true, [LINEAR_ISSUE_TRACKER]);
        find(surface);
        expect(query(setting)).toBeNull();
        server.knowsTrackers = false;
        server.canEdit = false;
        await show(page);
        find(surface);
        expect(query(setting)).toBeNull();
      },
    );

    it.each([
      ['defaults', 'organization-issue-tracker'],
      ['project', 'project-setup-issue-tracker-choice'],
    ] as const)(
      'takes no second choice for the %s while a save is running, so none is lost',
      async (page, setting) => {
        const saving = Promise.withResolvers<void>();
        server.saving = saving.promise;
        await show(page);
        await click(setting);
        await click(`${setting}-other`);
        await click(setting);
        expect(query(`${setting}-linear`)).toBeNull();
        saving.resolve();
        await settle();
        expect(find(setting).textContent).toContain('Other');
        await click(setting);
        await click(`${setting}-linear`);
        expect(server.writes.map(({ input }) => input.issueTracker)).toEqual([
          OTHER,
          LINEAR,
        ]);
      },
    );

    it('lets an admin set and clear the default, and a member only see it', async () => {
      await show('defaults');
      expect(find('organization-issue-tracker').textContent).toContain(
        'Automatic',
      );
      await click('organization-issue-tracker');
      await click('organization-issue-tracker-other');
      expect(find('organization-issue-tracker').textContent).toContain('Other');
      await click('organization-issue-tracker');
      await click('organization-issue-tracker-default');
      expect(server.writes.map(({ input }) => input.issueTracker)).toEqual([
        OTHER,
        null,
      ]);

      server.canEdit = false;
      server.organizationDefault = OTHER;
      await show('defaults');
      expect(find('organization-issue-tracker').textContent).toContain('Other');
      await click('organization-issue-tracker');
      expect(query('organization-issue-tracker-default')).toBeNull();
      expect(server.writes).toHaveLength(2);
    });

    it('starts a project on the organization default and lets it choose its own', async () => {
      server.organizationDefault = OTHER;
      await show('project');
      const setting = 'project-setup-issue-tracker-choice';
      expect(find(setting).textContent).toContain(
        'Organization default (Other)',
      );
      await click(setting);
      await click(`${setting}-linear`);
      expect(find(setting).textContent).toContain('Linear');
      await click(setting);
      await click(`${setting}-default`);
      expect(find(setting).textContent).toContain(
        'Organization default (Other)',
      );
      expect(server.writes.map(({ input }) => input.issueTracker)).toEqual([
        LINEAR,
        null,
      ]);

      server.canEdit = false;
      await show('project');
      await click(setting);
      expect(query(`${setting}-default`)).toBeNull();
    });
  });
}
