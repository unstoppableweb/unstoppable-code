/** @jest-environment jsdom */
/**
 * The shared artifact viewer's header (CAN-8229) decides what each viewer
 * learns about an artifact and which actions they're offered: a signed-out
 * visitor on a public link never sees the author, gets the user-generated
 * caption, Sign in back to the artifact and the "Made with" link, and can
 * report but not share or take down; the person who shared it reads
 * "Shared by you" and gets Share with the audience as its icon; an org
 * admin finds Take down last in ⋯; a teammate who can't manage it gets the
 * read-only panel; a manager's Share opens the General access panel, never
 * the retired team and organization dialog (CAN-8228); and the tab takes
 * the artifact's title once it has loaded.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import { SharedArtifactViewer } from '../SharedArtifactViewer';
import {
  SharedArtifactsHostProvider,
  type SharedArtifactShareHost,
  type SharedArtifactViewer as ViewerFacts,
  type SharedArtifactsHost,
} from '../shared-artifacts-host';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ARTIFACT_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const OWNER_ID = '44444444-4444-4444-8444-444444444444';
const MATE_ID = '66666666-6666-4666-8666-666666666666';
const NOW = '2026-11-28T00:00:00.000Z';

const MANAGER = {
  canEdit: true,
  canChangeAudience: true,
  canSetPublic: true,
  canUnshare: true,
  canViewAnalytics: true,
  canTakedown: false,
} as const;
const READER = {
  canEdit: false,
  canChangeAudience: false,
  canSetPublic: false,
  canUnshare: false,
  canViewAnalytics: false,
  canTakedown: false,
} as const;

function teamArtifact(overrides: Partial<SharedArtifact> = {}): SharedArtifact {
  return {
    id: ARTIFACT_ID,
    kind: 'html',
    mediaType: 'text/html',
    title: 'Q3 report',
    shareScope: 'team',
    owner: {
      type: 'team',
      teamId: TEAM_ID,
      name: 'Design',
      organization: { id: ORG_ID, name: 'Acme' },
    },
    createdBy: { userId: OWNER_ID, name: 'Ada Lovelace' },
    createdAt: NOW,
    updatedAt: NOW,
    public: { enabled: false, publishedAt: null, unpublishedAt: null },
    latestRevision: {
      id: '55555555-5555-4555-8555-555555555555',
      revisionNumber: 1,
      sha256: 'a'.repeat(64),
      byteLength: 10,
      mediaType: 'text/html',
      author: { userId: OWNER_ID, name: 'Ada Lovelace' },
      createdAt: NOW,
    },
    revisionCount: 1,
    takedown: null,
    permissions: MANAGER,
    viewCounts: { total: 3, unique: 2 },
    publicSharingAllowed: true,
    ...overrides,
  };
}

function publicPersonalArtifact(): SharedArtifact {
  return teamArtifact({
    shareScope: 'private',
    owner: { type: 'user', userId: OWNER_ID, name: 'Ada Lovelace' },
    public: { enabled: true, publishedAt: NOW, unpublishedAt: null },
    permissions: READER,
  });
}

function fakeClient(): SharedArtifactsClient {
  const unused = (): Promise<never> => Promise.reject(new Error('unused'));
  return {
    get: unused,
    list: unused,
    // The content stays loading: the header is what's under test.
    readContent: () => new Promise(() => undefined),
    report: () => Promise.resolve(),
    takedown: unused,
    setPublic: unused,
    updateAudience: unused,
    unshare: unused,
  };
}

function shareHost(): SharedArtifactShareHost {
  return {
    loadAccount: () =>
      Promise.resolve({
        connected: true,
        capabilities: ['teams-v1', 'organizations-v1'],
        hasTeam: true,
        hasOrganization: true,
      }),
    listTeams: () =>
      Promise.resolve([
        { id: TEAM_ID, name: 'Design', organizationId: ORG_ID, memberCount: 4 },
      ]),
    listOrganizations: () =>
      Promise.resolve([{ id: ORG_ID, name: 'Acme', memberCount: 12 }]),
    notify: () => undefined,
  };
}

const SIGNED_OUT: ViewerFacts = { signedIn: false, organizationIds: [] };

function member(userId: string, name: string): ViewerFacts {
  return { signedIn: true, userId, organizationIds: [ORG_ID], name };
}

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
  readonly titles: (string | null)[];
}

async function mount(input: {
  readonly artifact: SharedArtifact;
  readonly viewer: ViewerFacts;
}): Promise<Mounted> {
  const titles: (string | null)[] = [];
  const host: SharedArtifactsHost = {
    client: fakeClient(),
    capabilities: { view: true, create: false },
    viewer: input.viewer,
    frame: { remoteAssets: false, openLink: () => undefined },
    resolvePdfAssets: (): never => {
      throw new Error('unused');
    },
    absoluteUrl: (path) => `https://example.test${path}`,
    copyText: () => Promise.resolve(true),
    signInHref: (path) => `/login?callbackURL=${encodeURIComponent(path)}`,
    openArtifact: () => undefined,
    chrome: {
      homeHref: '/',
      brandName: 'Example Code',
      brandLogoSvg: '<svg></svg>',
      setDocumentTitle: (title) => titles.push(title),
    },
    ...(input.viewer.signedIn ? { share: shareHost() } : {}),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <SharedArtifactsHostProvider host={host}>
        <SharedArtifactViewer
          artifactId={ARTIFACT_ID}
          initial={{ status: 'ready', result: { artifact: input.artifact } }}
        />
      </SharedArtifactsHostProvider>,
    );
    await Promise.resolve();
  });
  await settle();
  return { titles };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1)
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

/** The ⋯ menu's rows, in order, by test id. */
async function moreMenuRows(): Promise<string[]> {
  await click('shared-artifact-more');
  const menu = required('shared-artifact-more-menu');
  return Array.from(menu.querySelectorAll('[data-testid]'))
    .map((row) => row.getAttribute('data-testid') ?? '')
    .filter((id) => id.startsWith('shared-artifact-'));
}

describe('shared artifact viewer header (CAN-8229)', () => {
  it('shows a signed-out visitor no author, the caption, Sign in and Made with', async () => {
    await mount({ artifact: publicPersonalArtifact(), viewer: SIGNED_OUT });
    const header = required('shared-artifact-header');
    expect(header.textContent).not.toContain('Ada');
    expect(document.body.textContent).not.toContain('Ada');
    expect(byTestId('shared-artifact-ugc-caption')?.textContent).toBe(
      'Content is user-generated and unverified',
    );
    expect(byTestId('shared-artifact-ugc-banner')).toBeNull();
    expect(
      required('shared-artifact-header-sign-in').getAttribute('href'),
    ).toBe(
      `/login?callbackURL=${encodeURIComponent(`/share/artifacts/${ARTIFACT_ID}`)}`,
    );
    expect(required('shared-artifact-made-with').textContent).toBe(
      'Made with Example Code',
    );
    expect(byTestId('shared-artifact-share')).toBeNull();
    expect(await moreMenuRows()).toEqual([
      'shared-artifact-full-screen',
      'shared-artifact-copy-link',
      'shared-artifact-report',
    ]);
  });

  it('tells the person who shared it it is theirs, with Share showing the audience', async () => {
    const mounted = await mount({
      artifact: teamArtifact(),
      viewer: member(OWNER_ID, 'Ada Lovelace'),
    });
    expect(required('shared-artifact-byline').textContent).toBe(
      'Shared by you',
    );
    expect(byTestId('shared-artifact-ugc-caption')).toBeNull();
    expect(byTestId('shared-artifact-header-sign-in')).toBeNull();
    expect(byTestId('shared-artifact-made-with')).toBeNull();
    const share = required('shared-artifact-share');
    expect(share.textContent).toBe('Share');
    expect(share.dataset.shareState).toBe('people');
    expect(share.getAttribute('aria-description')).toBe('Shared with Design');
    // A manager edits it, so there's nothing to report; no takedown right.
    expect(await moreMenuRows()).toEqual([
      'shared-artifact-full-screen',
      'shared-artifact-copy-link',
    ]);
    expect(mounted.titles).toEqual(['Q3 report']);
  });

  it('puts Take down last in ⋯ for an org admin, with no red button', async () => {
    await mount({
      artifact: teamArtifact({
        permissions: { ...READER, canTakedown: true },
      }),
      viewer: member('77777777-7777-4777-8777-777777777777', 'Grace Hopper'),
    });
    expect(required('shared-artifact-byline').textContent).toBe(
      'Shared by Ada Lovelace',
    );
    expect(await moreMenuRows()).toEqual([
      'shared-artifact-full-screen',
      'shared-artifact-copy-link',
      'shared-artifact-report',
      'shared-artifact-take-down',
    ]);
    expect(required('shared-artifact-header').textContent).not.toContain(
      'Take down',
    );
  });

  it('gives a teammate who cannot manage it the read-only panel', async () => {
    await mount({
      artifact: teamArtifact({
        permissions: READER,
        latestRevision: {
          ...teamArtifact().latestRevision,
          republish: { grantId: null, automationLabel: 'Weekly digest' },
        },
      }),
      viewer: member(MATE_ID, 'Sam Ortiz'),
    });
    expect(required('shared-artifact-byline').textContent).toMatch(
      /^Shared by Ada Lovelace · updated automatically /,
    );
    await click('shared-artifact-share');
    expect(required('share-artifact-panel').dataset.readOnly).toBe('true');
  });

  it('opens the General access panel for a manager, never the old dialog', async () => {
    await mount({
      artifact: teamArtifact(),
      viewer: member(OWNER_ID, 'Ada Lovelace'),
    });
    expect(required('shared-artifact-share').textContent).toBe('Share');
    await click('shared-artifact-share');
    expect(byTestId('share-artifact-modal')).toBeNull();
    expect(required('share-artifact-panel').dataset.readOnly).toBeUndefined();
  });
});
