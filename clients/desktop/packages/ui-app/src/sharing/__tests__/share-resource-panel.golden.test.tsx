/** @jest-environment jsdom */
/**
 * CAN-8228: every Customize resource (skills, automations, pipelines,
 * plugins, agents, collections, project templates) and the web's team and
 * template shares go through ShareResourceDialog, which renders only the
 * General access panel. Picking an audience shares at once with exactly that
 * team, organization or the public, with the reviewed package, and copies
 * the link; a resource never shared publishes nothing until then. Includes
 * opens on a first share and is a one-line summary after. A blocking
 * problem keeps General access from changing and says why. An edited copy
 * shows Changes not published, and Publish update republishes to the same
 * audience. A public link that fails keeps the degraded state and its retry.
 * Stop sharing asks first and leaves the person's own resource as it is. A
 * team share under workspace policy keeps Public greyed out with its reason.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PipelinePackageAnalysisSummary } from '@canopy/protocol/pipelines';
import {
  ShareResourceDialog,
  type ShareResourceAccount,
  type ShareResourceDialogProps,
  type ShareResourceExistingShare,
  type ShareResourceOutcome,
  type ShareResourceShareInput,
} from '../ShareResourceDialog';
import { toShareTarget } from '../useShareTargetSearch';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEAM_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const PERSONAL_ID = '44444444-4444-4444-8444-444444444444';
const LINK = 'https://example.test/s/skill/1';
const PUBLIC_LINK = 'https://example.test/p/skill/1';
const FUTURE = '2999-01-01T00:00:00.000Z';

function analysis(
  blockers: PipelinePackageAnalysisSummary['blockers'] = [],
): PipelinePackageAnalysisSummary {
  return {
    analysisId: blockers.length > 0 ? 'blocked' : 'ready',
    state: blockers.length > 0 ? 'blocked' : 'ready',
    pipelineContentHash: '0'.repeat(64),
    blockers,
    expiresAt: FUTURE,
    manifest: {
      version: 1,
      pipelineContentHash: '0'.repeat(64),
      resources: [
        {
          id: 'helper',
          kind: 'standalone_skill',
          displayName: 'helper',
          sourceLabel: 'custom',
          sourceVisibility: 'private',
          invocationKeys: [],
          dependencyResourceIds: [],
          trees: [],
        },
      ],
      bindings: [],
      environmentRequirements: [],
      totalFiles: 1,
      totalBytes: 10,
    },
  };
}

const ACCOUNT: ShareResourceAccount = {
  id: 'account',
  connected: true,
  capabilities: ['skills-crud-v1', 'teams-v1', 'organizations-v1'],
  hasTeam: true,
  hasOrganization: true,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.innerHTML = '';
});

interface Mounted {
  readonly shares: ShareResourceShareInput[];
  readonly copied: string[];
  readonly completed: () => number;
  readonly stopped: () => number;
  readonly retried: () => number;
  readonly toasts: string[];
  /** Renders again with a new existing share, as a host's preflight does. */
  readonly rerender: (
    existingShare: ShareResourceExistingShare | undefined,
  ) => Promise<void>;
}

async function mount(
  input: {
    readonly existingShare?: ShareResourceExistingShare;
    readonly blockers?: PipelinePackageAnalysisSummary['blockers'];
    readonly outcome?: ShareResourceOutcome;
    readonly account?: ShareResourceAccount;
    readonly props?: Partial<ShareResourceDialogProps>;
  } = {},
): Promise<Mounted> {
  const shares: ShareResourceShareInput[] = [];
  const copied: string[] = [];
  const toasts: string[] = [];
  let completed = 0;
  let stopped = 0;
  let retried = 0;
  const port = {
    analyze: (): Promise<PipelinePackageAnalysisSummary> =>
      Promise.resolve(analysis(input.blockers)),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const render = (
    existingShare: ShareResourceExistingShare | undefined,
  ): void => {
    root?.render(
      <ShareResourceDialog
        resourceNoun="skill"
        testIdPrefix="share-skill"
        requiredCapability="skills-crud-v1"
        scopes={['team', 'organization', 'public']}
        subtitle="deploy-env"
        landing="marketplace"
        marketplace={{ kind: 'skill', resourceKey: 'custom:app/deploy-env' }}
        keepsOrganizationOwnership
        capabilityPackage={{ port }}
        {...(existingShare === undefined ? {} : { existingShare })}
        loadAccount={(): Promise<ShareResourceAccount> =>
          Promise.resolve(input.account ?? ACCOUNT)
        }
        listTeams={() =>
          Promise.resolve([
            {
              id: TEAM_ID,
              name: 'Design',
              organizationId: ORG_ID,
              memberCount: 4,
            },
          ])
        }
        listOrganizations={() =>
          Promise.resolve([{ id: ORG_ID, name: 'Acme', memberCount: 12 }])
        }
        share={(next): Promise<ShareResourceOutcome> => {
          shares.push(next);
          return Promise.resolve(
            input.outcome ?? {
              shareUrl: next.scope === 'public' ? PUBLIC_LINK : LINK,
            },
          );
        }}
        retryPublicLink={(): Promise<ShareResourceOutcome> => {
          retried += 1;
          return Promise.resolve({ shareUrl: PUBLIC_LINK });
        }}
        stopSharing={{
          body: 'The link stops working and people lose access. Your skill stays as it is.',
          onStop: (): Promise<void> => {
            stopped += 1;
            return Promise.resolve();
          },
        }}
        copyText={(text): Promise<boolean> => {
          copied.push(text);
          return Promise.resolve(true);
        }}
        notify={(toast): void => {
          toasts.push(toast.message);
        }}
        onCompleted={(): void => {
          completed += 1;
        }}
        onClose={(): void => undefined}
        {...input.props}
      />,
    );
  };
  await act(async () => {
    render(input.existingShare);
    await Promise.resolve();
  });
  await settle();
  return {
    shares,
    copied,
    toasts,
    rerender: async (existingShare): Promise<void> => {
      await act(async () => {
        render(existingShare);
        await Promise.resolve();
      });
      await settle();
    },
    completed: () => completed,
    stopped: () => stopped,
    retried: () => retried,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

function required(id: string): HTMLElement {
  const element = byTestId(id);
  if (element === null) throw new Error(`missing ${id}`);
  return element;
}

async function click(id: string): Promise<void> {
  await act(async () => {
    required(id).click();
    await Promise.resolve();
  });
  await settle();
}

async function pick(accessKey: string): Promise<void> {
  await click('share-skill-general-access');
  await click(`share-skill-option-${accessKey}`);
}

const TEAM_SHARE: ShareResourceExistingShare = {
  audience: 'team',
  target: { id: TEAM_ID, name: 'Design', organizationId: ORG_ID },
  targetAudience: 'team',
  publishedAt: '2026-11-20T12:00:00.000Z',
  link: { url: LINK, kind: 'scoped' },
};

describe('the share panel for Customize resources (CAN-8228)', () => {
  it('shares a never-shared skill the moment a team is picked, with its package, and copies the link', async () => {
    const mounted = await mount();
    expect(byTestId('share-skill-panel')).not.toBeNull();
    expect(byTestId('share-skill-modal')).toBeNull();
    expect(required('share-skill-general-access').dataset.access).toBe('none');
    expect(required('share-skill-copy-link')).toHaveProperty('disabled', true);
    // Includes is open on a first share.
    expect(byTestId('share-skill-includes-body')).not.toBeNull();
    expect(mounted.shares).toEqual([]);

    await click('share-skill-general-access');
    expect(
      required(`share-skill-option-team:${TEAM_ID}`).textContent,
    ).toContain('Members of Design can find this skill in Customize');
    expect(required('share-skill-option-public').textContent).toContain(
      'may appear in public discovery and search',
    );
    await click(`share-skill-option-team:${TEAM_ID}`);

    expect(mounted.shares).toHaveLength(1);
    expect(mounted.shares[0]).toMatchObject({
      scope: 'team',
      teamId: TEAM_ID,
      targetName: 'Design',
    });
    expect(mounted.shares[0]?.packageSelection?.analysisId).toBe('ready');
    expect(mounted.completed()).toBe(1);
    expect(mounted.copied).toEqual([LINK]);
    expect(required('share-skill-copy-link').dataset.copied).toBe('true');
    expect(required('share-skill-general-access').dataset.access).toBe(
      `team:${TEAM_ID}`,
    );
  });

  it('keeps General access from changing while the contents have a blocking problem, and says why', async () => {
    const mounted = await mount({
      blockers: [
        {
          code: 'SUSPECTED_SECRET',
          message: 'helper/SKILL.md looks like it holds a secret.',
          occurrences: [],
        },
      ],
    });
    expect(required('share-skill-general-access').tagName).not.toBe('BUTTON');
    expect(required('share-skill-access-disabled').textContent).toBe(
      "Fix what's listed under Includes to share this skill.",
    );
    expect(byTestId('share-skill-includes-body')).not.toBeNull();
    expect(mounted.shares).toEqual([]);
  });

  it('shows the host reason under General access when the host blocks sharing', async () => {
    const mounted = await mount({
      props: {
        shareDisabled: true,
        shareDisabledReason:
          'Choose a model for this preset before sharing the automation.',
      },
    });
    expect(required('share-skill-access-disabled').textContent).toBe(
      'Choose a model for this preset before sharing the automation.',
    );
    expect(required('share-skill-general-access').tagName).not.toBe('BUTTON');
    expect(mounted.shares).toEqual([]);
  });

  it('collapses Includes once shared, and Publish update republishes an edited copy to the same team', async () => {
    const mounted = await mount({
      existingShare: { ...TEAM_SHARE, unpublishedChanges: true },
    });
    expect(byTestId('share-skill-includes-body')).toBeNull();
    expect(required('share-skill-includes').textContent).toContain(
      'This skill and 1 more',
    );
    expect(required('share-skill-changes-not-published').textContent).toBe(
      'Changes not published',
    );
    expect(required('share-skill-publication').textContent).toContain(
      'Shared version from',
    );

    await click('share-skill-publish-update');

    expect(mounted.shares).toEqual([
      expect.objectContaining({ scope: 'team', teamId: TEAM_ID }),
    ]);
    expect(required('share-skill-publication').textContent).toContain(
      'Update published',
    );
    // The host's earlier answer no longer applies once this panel published.
    expect(byTestId('share-skill-changes-not-published')).toBeNull();
    // Republishing to the same audience copies nothing.
    expect(mounted.copied).toEqual([]);
  });

  it("shows a team's member count from the desktop's team list (CAN-8242)", async () => {
    // Desktop lists teams and organizations as cloud v1 summaries; the count
    // they carry reaches People with access, and a list without one keeps
    // the plain role.
    const organization = {
      id: ORG_ID,
      name: 'Acme',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    const team = {
      id: TEAM_ID,
      name: 'Design',
      organization,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    await mount({
      existingShare: TEAM_SHARE,
      props: {
        listTeams: () =>
          Promise.resolve([toShareTarget({ ...team, memberCount: 4 })]),
        listOrganizations: () =>
          Promise.resolve([
            toShareTarget({ ...organization, memberCount: 12 }),
          ]),
      },
    });
    expect(required('share-skill-audience').textContent).toContain('4 members');

    act(() => root?.unmount());
    root = null;
    await mount({
      existingShare: TEAM_SHARE,
      props: {
        listTeams: () => Promise.resolve([toShareTarget(team)]),
        listOrganizations: () => Promise.resolve([toShareTarget(organization)]),
      },
    });
    expect(required('share-skill-audience').textContent).toContain('Team');
    expect(required('share-skill-audience').textContent).not.toContain(
      'members',
    );
  });

  it('keeps the degraded public link and its retry when the link fails', async () => {
    const mounted = await mount({ outcome: { publicLinkFailed: true } });
    await pick('public');
    await click('share-skill-public-confirm-action');
    expect(mounted.shares).toEqual([
      expect.objectContaining({ scope: 'public' }),
    ]);
    expect(required('share-skill-public-link-failed').textContent).toContain(
      'The public link could not be created.',
    );
    expect(mounted.copied).toEqual([]);
    expect(mounted.completed()).toBe(0);

    await click('share-skill-retry-public');

    expect(mounted.retried()).toBe(1);
    expect(byTestId('share-skill-public-link-failed')).toBeNull();
    expect(mounted.completed()).toBe(1);
    expect(mounted.copied).toEqual([PUBLIC_LINK]);
  });

  it('stops sharing only after its confirmation, which leaves the skill as it is', async () => {
    const mounted = await mount({ existingShare: TEAM_SHARE });
    await click('share-skill-settings');
    await click('share-skill-stop-sharing');
    expect(mounted.stopped()).toBe(0);
    expect(required('share-skill-stop-confirm').textContent).toContain(
      'Your skill stays as it is.',
    );
    await click('share-skill-stop-confirm-action');
    expect(mounted.stopped()).toBe(1);
    expect(mounted.toasts).toEqual(['Sharing stopped']);
  });

  it('greys out Public with its reason for a team share under workspace policy', async () => {
    const mounted = await mount({
      existingShare: TEAM_SHARE,
      account: {
        ...ACCOUNT,
        organizationOwnershipPolicy: {
          enabled: true,
          personalOrganizationId: PERSONAL_ID,
        },
      },
    });
    await click('share-skill-general-access');
    const option = required('share-skill-option-public');
    expect(option.dataset.unavailable).toBe('true');
    expect(option.textContent).toContain(
      "A skill shared with a team or organization can't be made public. Stop sharing it first.",
    );
    await click('share-skill-option-public');
    expect(byTestId('share-skill-public-confirm')).toBeNull();
    expect(mounted.shares).toEqual([]);
  });
  it('collapses Includes when the host learns about the share after mount, as preflight does', async () => {
    const mounted = await mount();
    expect(byTestId('share-skill-includes-body')).not.toBeNull();
    await mounted.rerender(TEAM_SHARE);
    expect(byTestId('share-skill-includes-body')).toBeNull();
    expect(required('share-skill-includes').textContent).toContain(
      'This skill and 1 more',
    );
  });

  it('checks the other analysis before moving an audience-sensitive package across public, in either direction', async () => {
    const mounted = await mount({
      existingShare: {
        audience: 'public',
        link: { url: PUBLIC_LINK, kind: 'public' },
      },
      props: {
        capabilityPackage: {
          port: {
            analyze: (request: {
              audience?: 'public' | 'scoped';
            }): Promise<PipelinePackageAnalysisSummary> =>
              Promise.resolve({
                ...analysis(),
                analysisId: request.audience ?? 'current',
              }),
          },
          audienceSensitive: true,
        },
      },
    });
    await pick(`team:${TEAM_ID}`);
    expect(mounted.shares).toHaveLength(1);
    expect(mounted.shares[0]?.scope).toBe('team');
    // Shared with the team analysis, not the public one it opened on.
    expect(mounted.shares[0]?.packageSelection?.analysisId).toBe('scoped');
  });
});
