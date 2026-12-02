/** @jest-environment jsdom */
/**
 * Share panel v2 (CAN-8226): access is a state that applies at once. A
 * draft publishes nothing until an audience is picked; a team pick creates
 * it with that audience and copies its link; anyone with the link asks
 * first and publishes nothing on Cancel; narrowing a public artifact turns
 * its link off before the owner moves; Stop sharing asks first and deletes
 * only the published copy; someone who can't manage it gets who has access
 * and Copy link, nothing that changes access. In org work a draft's public
 * link is created under the organization in one step, and the confirmation
 * no longer names who the link belongs to (CAN-8222); a create that answers without its link
 * never reads as Link copied; a move that drops a paused link says why; and
 * an owner with no name gets the shared fallback name (CAN-8225, CAN-8228).
 *
 * Where the artifact lives (CAN-8230): a preview surface's Share button
 * reads Share, shows a never-shared source as Not shared, and shows who can
 * open it as soon as the panel shares it.
 *
 * Steady state (CAN-8241): a remounted Share button and chat card keep the
 * audience they last showed while a stale entry is read again, and the
 * index.html site menu announces itself as a menu. Answers that arrive
 * while a chat scrolls reach the cards together at the next frame, in one
 * commit (CAN-8327).
 */
import { act, Profiler, StrictMode, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  SharedArtifactsClientError,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { SharedArtifactShareDialog } from '../SharedArtifactShareDialog';
import { SHARED_ARTIFACT_COPY } from '../shared-artifact-copy';
import { sharedArtifactWorkOrganizationId } from '../shared-artifact-view-model';
import {
  SharedArtifactsHostProvider,
  type SharedArtifactShareHost,
  type SharedArtifactsHost,
} from '../shared-artifacts-host';
import {
  SHARE_AS_ARTIFACT_TEST_ID,
  ShareAsArtifactButton,
} from '../ShareAsArtifactButton';
import { SharedArtifactShareButton } from '../SharedArtifactShareButton';
import { SharedArtifactSourceShareDialog } from '../SharedArtifactSourceShareDialog';
import { useSharedArtifactSourceShareState } from '../shared-artifact-source-access';
import { TurnFileChipView } from '@canopy/ui-shared/components';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ARTIFACT_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const SOURCE = {
  type: 'workspaceFile',
  projectId: 'project',
  worktreeId: 'worktree',
  relativePath: 'report.html',
} as const satisfies SharedArtifactSource;
const DRAFT = { source: SOURCE, title: 'Q3 report', kind: 'html' } as const;
const NOW = '2026-11-28T00:00:00.000Z';

function artifact(overrides: Partial<SharedArtifact> = {}): SharedArtifact {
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
    createdBy: { userId: USER_ID, name: 'Ada' },
    createdAt: NOW,
    updatedAt: NOW,
    public: { enabled: false, publishedAt: null, unpublishedAt: null },
    latestRevision: {
      id: '55555555-5555-4555-8555-555555555555',
      revisionNumber: 1,
      sha256: 'a'.repeat(64),
      byteLength: 10,
      mediaType: 'text/html',
      author: { userId: USER_ID, name: 'Ada' },
      createdAt: NOW,
    },
    revisionCount: 1,
    takedown: null,
    permissions: {
      canEdit: true,
      canChangeAudience: true,
      canSetPublic: true,
      canUnshare: true,
      canViewAnalytics: false,
      canTakedown: false,
    },
    publicSharingAllowed: true,
    ...overrides,
  };
}

type Call = readonly [string, unknown];

function fakeClient(
  calls: Call[],
  options: {
    readonly audienceFails?: boolean;
    /** The org disallows public links: a public create is refused. */
    readonly publicRefused?: boolean;
    readonly createWithoutLink?: boolean;
  } = {},
): SharedArtifactsClient {
  const record =
    (name: string, result: (input: never) => SharedArtifact) =>
    (input: never): Promise<SharedArtifact> => {
      calls.push([name, input]);
      return Promise.resolve(result(input));
    };
  return {
    get: () => Promise.reject(new Error('unused')),
    list: () => Promise.reject(new Error('unused')),
    readContent: () => Promise.reject(new Error('unused')),
    report: () => Promise.resolve(),
    takedown: () => Promise.reject(new Error('unused')),
    create: options.publicRefused
      ? (input): Promise<SharedArtifact> => {
          calls.push(['create', input]);
          return Promise.reject(
            new SharedArtifactsClientError({
              kind: 'failed_precondition',
              code: 'core.sharedArtifact.publicSharingDisabled',
            }),
          );
        }
      : record(
          'create',
          (input: {
            audience: { scope: string };
            public?: boolean;
          }): SharedArtifact =>
            input.audience.scope === 'private'
              ? artifact({
                  shareScope: 'private',
                  owner: { type: 'user', userId: USER_ID, name: 'Ada' },
                })
              : artifact({
                  public: {
                    enabled:
                      input.public === true &&
                      options.createWithoutLink !== true,
                    publishedAt: input.public === true ? NOW : null,
                    unpublishedAt: null,
                  },
                }),
        ),
    setPublic: record('setPublic', (input: { public: boolean }) =>
      artifact({
        public: {
          enabled: input.public,
          publishedAt: NOW,
          unpublishedAt: null,
        },
      }),
    ),
    updateAudience: options.audienceFails
      ? (input): Promise<SharedArtifact> => {
          calls.push(['updateAudience', input]);
          return Promise.reject(new Error('Over quota'));
        }
      : record('updateAudience', () =>
          artifact({
            shareScope: 'organization',
            owner: {
              type: 'organization',
              organizationId: ORG_ID,
              name: 'Acme',
            },
          }),
        ),
    unshare: (input) => {
      calls.push(['unshare', input]);
      return Promise.resolve({ unshared: true });
    },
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
  readonly calls: Call[];
  readonly copied: string[];
  readonly current: () => SharedArtifact | null;
  readonly reloads: () => number;
}

async function mount(input: {
  readonly artifact: SharedArtifact | null;
  readonly audienceFails?: boolean;
  /** A create answers without its public link (a replayed earlier create). */
  readonly createWithoutLink?: boolean;
  /** Render in StrictMode, as the web's dev server does. */
  readonly strict?: boolean;
  /** The org work's organization (CAN-8225); absent is Personal work. */
  readonly publicLinkOrganizationId?: string;
  readonly publicRefused?: boolean;
}): Promise<Mounted> {
  const calls: Call[] = [];
  const copied: string[] = [];
  let current = input.artifact;
  let reloads = 0;
  const client = fakeClient(calls, {
    audienceFails: input.audienceFails ?? false,
    publicRefused: input.publicRefused ?? false,
    createWithoutLink: input.createWithoutLink ?? false,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const render = (): void => {
    const dialog = (
      <SharedArtifactShareDialog
        subject={
          current === null
            ? { artifact: null, draft: DRAFT }
            : { artifact: current, draft: DRAFT }
        }
        client={client}
        share={shareHost()}
        absoluteUrl={(path): string => `https://example.test${path}`}
        copyText={(text): Promise<boolean> => {
          copied.push(text);
          return Promise.resolve(true);
        }}
        onArtifact={(next): void => {
          current = next;
          render();
        }}
        onReload={(): void => {
          reloads += 1;
        }}
        onUnshared={(): void => undefined}
        onClose={(): void => undefined}
        {...(input.publicLinkOrganizationId === undefined
          ? {}
          : { publicLinkOrganizationId: input.publicLinkOrganizationId })}
      />
    );
    root?.render(input.strict ? <StrictMode>{dialog}</StrictMode> : dialog);
  };
  await act(async () => {
    render();
    await Promise.resolve();
  });
  await settle();
  return { calls, copied, current: () => current, reloads: () => reloads };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

/** Share states looked up reach the screen at the next frame (CAN-8327). */
async function nextFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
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
  await click('share-artifact-general-access');
  await click(`share-artifact-option-${accessKey}`);
}

describe('share panel v2 for artifacts (CAN-8226)', () => {
  it('publishes nothing for a draft until an audience is picked, then shares and copies the link', async () => {
    const mounted = await mount({ artifact: null });
    expect(required('share-artifact-general-access').dataset.access).toBe(
      'none',
    );
    expect(required('share-artifact-copy-link')).toHaveProperty(
      'disabled',
      true,
    );
    expect(mounted.calls).toEqual([]);

    await pick(`team:${TEAM_ID}`);

    expect(mounted.calls.map(([name]) => name)).toEqual(['create']);
    expect(mounted.calls[0]?.[1]).toMatchObject({
      audience: { scope: 'team', teamId: TEAM_ID },
      title: 'Q3 report',
    });
    const link = `https://example.test/share/artifacts/${ARTIFACT_ID}`;
    expect(mounted.copied).toEqual([link]);
    // Copy link reads Copied; the status line keeps the access (CAN-8222).
    const copyLink = required('share-artifact-copy-link');
    expect(copyLink.dataset.copied).toBe('true');
    expect(copyLink.textContent).toBe('Copied');
    expect(required('share-artifact-status').textContent).not.toContain(
      'copied',
    );
    expect(required('share-artifact-copy-link')).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('asks before anyone with the link, and Cancel publishes nothing', async () => {
    const mounted = await mount({ artifact: null });
    await pick('public');
    expect(byTestId('share-artifact-public-confirm')).not.toBeNull();
    expect(mounted.calls).toEqual([]);

    await click('confirm-dialog-cancel');
    expect(byTestId('share-artifact-public-confirm')).toBeNull();
    expect(mounted.calls).toEqual([]);

    await pick('public');
    await click('share-artifact-public-confirm-action');
    expect(mounted.calls.map(([name, input]) => [name, input])).toEqual([
      ['create', expect.objectContaining({ audience: { scope: 'private' } })],
      ['setPublic', expect.objectContaining({ public: true })],
    ]);
  });

  it('creates an org-work draft public link under the organization in one step (CAN-8225)', async () => {
    const mounted = await mount({
      artifact: null,
      publicLinkOrganizationId: ORG_ID,
    });
    await pick('public');
    await click('share-artifact-public-confirm-action');
    expect(mounted.calls).toEqual([
      [
        'create',
        expect.objectContaining({
          audience: { scope: 'organization', organizationId: ORG_ID },
          public: true,
        }),
      ],
    ]);
    expect(mounted.current()?.public.enabled).toBe(true);
    expect(mounted.copied).toEqual([
      `https://example.test/share/artifacts/${ARTIFACT_ID}`,
    ]);
  });

  it('says nothing was shared when the org refuses a draft public link, and reloads nothing (CAN-8225)', async () => {
    const mounted = await mount({
      artifact: null,
      publicLinkOrganizationId: ORG_ID,
      publicRefused: true,
    });
    await pick('public');
    await click('share-artifact-public-confirm-action');
    expect(mounted.calls.map(([name]) => name)).toEqual(['create']);
    expect(mounted.current()).toBeNull();
    expect(mounted.reloads()).toBe(0);
    expect(document.body.textContent).toContain(
      SHARED_ARTIFACT_COPY.draftPublicSharingDisabled,
    );
    expect(document.body.textContent).not.toContain(
      SHARED_ARTIFACT_COPY.publicSharingDisabled,
    );
    expect(mounted.copied).toEqual([]);
  });

  it('picks a draft public link owner from the work owner, then the navigation context, never a Personal org (CAN-8225)', () => {
    const PERSONAL = '55555555-5555-4555-8555-555555555555';
    const org = (organizationId: string) =>
      ({ kind: 'organization', organizationId }) as const;
    expect(
      sharedArtifactWorkOrganizationId({ kind: 'personal' }, org(ORG_ID), null),
    ).toBeNull();
    expect(
      sharedArtifactWorkOrganizationId(org(ORG_ID), { kind: 'personal' }, null),
    ).toBe(ORG_ID);
    expect(
      sharedArtifactWorkOrganizationId(undefined, org(ORG_ID), PERSONAL),
    ).toBe(ORG_ID);
    expect(
      sharedArtifactWorkOrganizationId(
        org(PERSONAL.toUpperCase()),
        undefined,
        PERSONAL,
      ),
    ).toBeNull();
    expect(
      sharedArtifactWorkOrganizationId(undefined, undefined, null),
    ).toBeNull();
  });

  it('turns a public link off before moving the owner when access narrows', async () => {
    const mounted = await mount({
      artifact: artifact({
        public: { enabled: true, publishedAt: NOW, unpublishedAt: null },
      }),
    });
    expect(required('share-artifact-general-access').dataset.access).toBe(
      'public',
    );
    await pick(`organization:${ORG_ID}`);
    expect(mounted.calls.map(([name, input]) => [name, input])).toEqual([
      ['setPublic', expect.objectContaining({ public: false })],
      [
        'updateAudience',
        expect.objectContaining({
          audience: { scope: 'organization', organizationId: ORG_ID },
        }),
      ],
    ]);
    // Narrowing doesn't copy the link for the person.
    expect(mounted.copied).toEqual([]);
  });

  it('stops sharing only after its confirmation', async () => {
    const mounted = await mount({ artifact: artifact() });
    await click('share-artifact-settings');
    await click('share-artifact-stop-sharing');
    expect(mounted.calls).toEqual([]);
    expect(required('share-artifact-stop-confirm').textContent).toContain(
      'Your file stays as it is.',
    );
    await click('share-artifact-stop-confirm-action');
    expect(mounted.calls.map(([name]) => name)).toEqual(['unshare']);
  });

  it('shows who has access and Copy link to someone who cannot manage it', async () => {
    const mounted = await mount({
      artifact: artifact({
        permissions: {
          canEdit: false,
          canChangeAudience: false,
          canSetPublic: false,
          canUnshare: false,
          canViewAnalytics: false,
          canTakedown: false,
        },
      }),
    });
    expect(required('share-artifact-panel').dataset.readOnly).toBe('true');
    expect(required('share-artifact-general-access').tagName).not.toBe(
      'BUTTON',
    );
    expect(byTestId('share-artifact-settings')).toBeNull();
    expect(required('share-artifact-audience').textContent).toContain('Design');
    await click('share-artifact-copy-link');
    expect(mounted.copied).toEqual([
      `https://example.test/share/artifacts/${ARTIFACT_ID}`,
    ]);
    expect(mounted.calls).toEqual([]);
  });

  it('applies an audience and settles when rendered in StrictMode', async () => {
    const mounted = await mount({ artifact: null, strict: true });
    await pick(`team:${TEAM_ID}`);
    expect(mounted.calls.map(([name]) => name)).toEqual(['create']);
    expect(required('share-artifact-copy-link').dataset.copied).toBe('true');
    expect(
      required('share-artifact-general-access').getAttribute('aria-busy'),
    ).toBeNull();
  });

  it('shows the link as off when narrowing turned it off but the move failed', async () => {
    const mounted = await mount({
      artifact: artifact({
        public: { enabled: true, publishedAt: NOW, unpublishedAt: null },
      }),
      audienceFails: true,
    });
    await pick(`organization:${ORG_ID}`);
    expect(mounted.calls.map(([name]) => name)).toEqual([
      'setPublic',
      'updateAudience',
    ]);
    expect(mounted.current()?.public.enabled).toBe(false);
    expect(required('share-artifact-general-access').dataset.access).toBe(
      `team:${TEAM_ID}`,
    );
    expect(byTestId('share-artifact-error')).not.toBeNull();
  });

  it('asks before a public link without naming who it belongs to (CAN-8222)', async () => {
    const body =
      "Anyone with the link can view this artifact, even without signing in. Check that it doesn't contain private data, such as keys, customer details or internal notes.";
    await mount({ artifact: null, publicLinkOrganizationId: ORG_ID });
    await pick('public');
    const orgConfirm = required('share-artifact-public-confirm').textContent;
    expect(orgConfirm).toContain(body);
    expect(orgConfirm).not.toContain('belongs to');
    await click('confirm-dialog-cancel');

    act(() => root?.unmount());
    await mount({ artifact: null });
    await pick('public');
    const personalConfirm = required(
      'share-artifact-public-confirm',
    ).textContent;
    expect(personalConfirm).toContain(body);
    expect(personalConfirm).not.toContain('belongs to');
  });

  it('never says Link copied when a create answers without its public link, and a retry turns it on (CAN-8225)', async () => {
    const mounted = await mount({
      artifact: null,
      publicLinkOrganizationId: ORG_ID,
      createWithoutLink: true,
    });
    await pick('public');
    await click('share-artifact-public-confirm-action');
    expect(mounted.copied).toEqual([]);
    expect(required('share-artifact-copy-link').dataset.copied).toBeUndefined();
    expect(required('share-artifact-public-confirm').textContent).toContain(
      "The public link didn't turn on. Try again.",
    );

    await click('share-artifact-public-confirm-action');
    expect(mounted.calls.map(([name]) => name)).toEqual([
      'create',
      'setPublic',
    ]);
    expect(mounted.copied).toEqual([
      `https://example.test/share/artifacts/${ARTIFACT_ID}`,
    ]);
  });

  it('says why a move turned a paused public link off (CAN-8225)', async () => {
    await mount({
      artifact: artifact({
        public: { enabled: true, publishedAt: NOW, unpublishedAt: null },
        publicSharingAllowed: false,
      }),
    });
    expect(required('share-artifact-general-access').dataset.access).toBe(
      `team:${TEAM_ID}`,
    );
    await pick(`organization:${ORG_ID}`);
    expect(required('share-artifact-link-turned-off').textContent).toBe(
      "Public link turned off: Acme doesn't allow public links.",
    );
  });

  it('names an owner the server sends without a name with the shared fallback (CAN-8228)', async () => {
    await mount({
      artifact: artifact({
        owner: {
          type: 'team',
          teamId: TEAM_ID,
          name: null,
          organization: { id: ORG_ID, name: 'Acme' },
        },
      }),
    });
    expect(required('share-artifact-general-access').textContent).toBe(
      'Shared team',
    );
  });
});

describe('share where the artifact lives (CAN-8230)', () => {
  function host(input: {
    readonly calls: Call[];
    /** False is the web's view-only host port. */
    readonly create: boolean;
  }): SharedArtifactsHost {
    const client = fakeClient(input.calls);
    return {
      client: {
        ...client,
        findBySource: (source): Promise<SharedArtifact | null> => {
          input.calls.push(['findBySource', source]);
          return Promise.resolve(null);
        },
        revise: () => Promise.reject(new Error('unused')),
      },
      capabilities: { create: input.create, view: true },
      viewer: { signedIn: true, userId: USER_ID, organizationIds: [ORG_ID] },
      frame: { network: 'none', openLink: () => undefined },
      resolvePdfAssets: () => {
        throw new Error('unused');
      },
      absoluteUrl: (path): string => `https://example.test${path}`,
      copyText: () => Promise.resolve(true),
      signInHref: (path): string => path,
      openArtifact: () => undefined,
      share: shareHost(),
    };
  }

  async function mountButton(create: boolean): Promise<Call[]> {
    const calls: Call[] = [];
    const shareHostPort = host({ calls, create });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    let open = false;
    const render = (): void => {
      root?.render(
        <SharedArtifactsHostProvider host={shareHostPort}>
          {create ? (
            <SharedArtifactShareButton
              source={SOURCE}
              control={{ state: 'enabled' }}
              ariaLabel="Share Q3 report"
              dataTestId="preview-share"
              onShare={(): void => {
                open = true;
                render();
              }}
            />
          ) : null}
          <ShareAsArtifactButton
            file={SOURCE}
            onShare={(): void => {
              open = true;
              render();
            }}
          />
          {open ? (
            <SharedArtifactSourceShareDialog
              host={shareHostPort}
              source={SOURCE}
              title="report.html"
              onClose={(): void => {
                open = false;
                render();
              }}
            />
          ) : null}
        </SharedArtifactsHostProvider>,
      );
    };
    await act(async () => {
      render();
      await Promise.resolve();
    });
    await settle();
    await nextFrame();
    return calls;
  }

  it('shows a never-shared source as Not shared, then who can open it once the panel shares it', async () => {
    const calls = await mountButton(true);
    // The preview surface's button and the file viewer's are one control,
    // labeled Share; the glyph and the description carry the access.
    for (const id of ['preview-share', SHARE_AS_ARTIFACT_TEST_ID]) {
      const button = required(id);
      expect(button.textContent).toBe('Share');
      expect(button.dataset.shareState).toBe('lock');
      expect(button.getAttribute('aria-description')).toBe('Not shared');
    }
    // One read for the source, however many buttons show it.
    expect(calls).toEqual([['findBySource', SOURCE]]);

    await click('preview-share');
    await pick(`team:${TEAM_ID}`);
    expect(calls.map(([name]) => name)).toEqual([
      'findBySource',
      'findBySource',
      'create',
    ]);
    for (const id of ['preview-share', SHARE_AS_ARTIFACT_TEST_ID]) {
      const button = required(id);
      expect(button.textContent).toBe('Share');
      expect(button.dataset.shareState).toBe('people');
      expect(button.getAttribute('aria-description')).toBe(
        'Shared with Design',
      );
    }
  });

  it('shows the same Share button on a view-only host, and reads no source there', async () => {
    const calls = await mountButton(false);
    const button = required(SHARE_AS_ARTIFACT_TEST_ID);
    expect(button.textContent).toBe('Share');
    expect(calls).toEqual([]);
  });
});

describe('steady share state (CAN-8241)', () => {
  /** A chat card, as the desktop file chip shows its source's access. */
  function CardProbe({
    source = SOURCE,
  }: {
    readonly source?: SharedArtifactSource;
  }): JSX.Element {
    const state = useSharedArtifactSourceShareState(source);
    return (
      <TurnFileChipView
        filename={
          source.type === 'workspaceFile' ? source.relativePath : 'visual'
        }
        location="Saved in project"
        onOpen={(): void => undefined}
        {...(state === undefined
          ? {}
          : {
              share: {
                state,
                ariaLabel: 'Share report.html',
                onShare: (): void => undefined,
              },
            })}
      />
    );
  }

  function lookupHost(
    findBySource: SharedArtifactsClient['findBySource'],
  ): SharedArtifactsHost {
    return {
      client: {
        ...fakeClient([]),
        findBySource,
        revise: () => Promise.reject(new Error('unused')),
      },
      capabilities: { create: true, view: true },
      viewer: { signedIn: true, userId: USER_ID, organizationIds: [ORG_ID] },
      frame: { network: 'none', openLink: () => undefined },
      resolvePdfAssets: () => {
        throw new Error('unused');
      },
      absoluteUrl: (path): string => `https://example.test${path}`,
      copyText: () => Promise.resolve(true),
      signInHref: (path): string => path,
      openArtifact: () => undefined,
      share: shareHost(),
    };
  }

  async function show(
    host: SharedArtifactsHost,
    content: JSX.Element | null,
    { frame = true }: { readonly frame?: boolean } = {},
  ): Promise<void> {
    if (root === null) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(
        <SharedArtifactsHostProvider host={host}>
          {content}
        </SharedArtifactsHostProvider>,
      );
      await Promise.resolve();
    });
    await settle();
    if (frame) await nextFrame();
  }

  const surfaces = (
    <>
      <SharedArtifactShareButton
        source={SOURCE}
        control={{ state: 'enabled' }}
        ariaLabel="Share Q3 report"
        dataTestId="preview-share"
        onShare={(): void => undefined}
      />
      <CardProbe />
    </>
  );

  function expectShownAs(icon: string, label: string): void {
    const button = required('preview-share');
    expect(button.textContent).toBe('Share');
    expect(button.dataset.shareState).toBe(icon);
    expect(button.getAttribute('aria-description')).toBe(label);
    // The chat card's own Share button (CAN-8222).
    const card = required('turn-file-chip-share-state');
    expect(card.tagName).toBe('BUTTON');
    expect(card.textContent).toBe('Share');
    expect(card.dataset.shareState).toBe(icon);
    expect(card.getAttribute('aria-label')).toBe('Share report.html');
    expect(card.getAttribute('aria-description')).toBe(label);
  }

  it('keeps a remounted Share button and chat card on their last audience while it is read again', async () => {
    let now = Date.parse(NOW);
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const reads: ((value: SharedArtifact | null) => void)[] = [];
      const host = lookupHost(
        (): Promise<SharedArtifact | null> =>
          new Promise((resolve) => {
            reads.push(resolve);
          }),
      );
      await show(host, surfaces);
      await act(async () => {
        reads[0]?.(artifact());
        await Promise.resolve();
      });
      await settle();
      await nextFrame();
      expectShownAs('people', 'Shared with Design');

      // The surfaces go away, and come back after the entry went stale.
      await show(host, null);
      now += 61_000;
      await show(host, surfaces);
      expect(reads).toHaveLength(2);
      // While the second read is in flight, nothing blinks to the plain icon.
      expectShownAs('people', 'Shared with Design');

      // The answer replaces it once it comes.
      await act(async () => {
        reads[1]?.(null);
        await Promise.resolve();
      });
      await settle();
      await nextFrame();
      expectShownAs('lock', 'Not shared');
    } finally {
      clock.mockRestore();
    }
  });

  it('publishes share states that arrive mid-scroll together, once per frame (CAN-8327)', async () => {
    const frames: FrameRequestCallback[] = [];
    const requestFrame = jest
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
    const runFrame = async (): Promise<void> => {
      await act(async () => {
        for (const callback of frames.splice(0)) callback(performance.now());
        await Promise.resolve();
      });
    };
    try {
      const sources = ['a.html', 'b.html', 'c.html'].map(
        (relativePath): SharedArtifactSource => ({ ...SOURCE, relativePath }),
      );
      const reads = new Map<string, (value: SharedArtifact | null) => void>();
      const host = lookupHost(
        (source): Promise<SharedArtifact | null> =>
          new Promise((resolve) => {
            if (source.type === 'workspaceFile')
              reads.set(source.relativePath, resolve);
          }),
      );
      let commits = 0;
      await show(
        host,
        <Profiler
          id="cards"
          onRender={(): void => {
            commits += 1;
          }}
        >
          {sources.map((source) => (
            <CardProbe
              key={source.type === 'workspaceFile' ? source.relativePath : ''}
              source={source}
            />
          ))}
        </Profiler>,
        { frame: false },
      );
      await runFrame();
      expect([...reads.keys()]).toEqual(['a.html', 'b.html', 'c.html']);
      const before = commits;

      // Each reply lands in its own task, as main's IPC answers do.
      for (const [index, path] of ['a.html', 'b.html', 'c.html'].entries()) {
        await act(async () => {
          reads.get(path)?.(index === 0 ? artifact() : null);
          await Promise.resolve();
        });
        await settle();
      }
      // Nothing changes the scrolling cards before the next frame.
      expect(
        document.querySelectorAll('[data-testid="turn-file-chip-share-state"]'),
      ).toHaveLength(0);
      expect(commits).toBe(before);

      await runFrame();
      const states = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="turn-file-chip-share-state"]',
        ),
        (element) => element.dataset.shareState,
      );
      expect(states).toEqual(['people', 'lock', 'lock']);
      // All three land in one commit.
      expect(commits).toBe(before + 1);
    } finally {
      requestFrame.mockRestore();
    }
  });

  it("announces the index.html site menu as a menu, and whether it's open", async () => {
    await show(
      lookupHost(() => Promise.resolve(null)),
      <ShareAsArtifactButton
        file={{ ...SOURCE, relativePath: 'site/index.html' }}
        onShare={(): void => undefined}
      />,
    );
    const button = required(SHARE_AS_ARTIFACT_TEST_ID);
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await click(SHARE_AS_ARTIFACT_TEST_ID);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });
});
