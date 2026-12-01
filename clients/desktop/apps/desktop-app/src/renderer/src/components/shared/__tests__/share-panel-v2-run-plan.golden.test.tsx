/** @jest-environment jsdom */
/**
 * CAN-8226: sessions (runs) and plans share through the General access
 * panel. Picking an audience shares at once with exactly
 * that team or organization; a shared plan's audience stays locked, even
 * when its record lost the team id, and Stop sharing is the way out; a
 * plan's own Stop sharing doesn't read as another window stopping it; a run
 * a policy or retention window blocks shows why instead of General access;
 * and a session's Stop sharing restores the live share, not the one the
 * panel opened on, when the revoke fails. This drives the real
 * ShareRunModal, SharePlanModal and useShareRunAction; only the panel
 * chrome, link resolution and the stores' transports are replaced.
 */
import { act, type ComponentProps, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  SharedRunMetadata,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import type { DesktopSharePanel } from '@/components/shared/share/DesktopSharePanel';
import { ShareRunModal } from '../ShareRunModal';
import { SharePlanModal } from '../SharePlanModal';
import { useShareRunAction } from '@/hooks/useShareRunAction';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type PanelProps = ComponentProps<typeof DesktopSharePanel>;
let mockPanel: PanelProps | null = null;

jest.mock('@/components/shared/share/DesktopSharePanel', () => ({
  DesktopSharePanel: (props: PanelProps): null => {
    mockPanel = props;
    return null;
  },
}));
jest.mock('@/hooks/useCurrentUiStateReporter', () => ({
  useCurrentUiStateReporter: (): void => undefined,
}));
jest.mock('@/lib/share-links', () => ({
  resolveSharedRunUrl: (id: string): Promise<string> =>
    Promise.resolve(`https://cloud.example/runs/${id}`),
  resolveSharedPlanUrl: (id: string): Promise<string> =>
    Promise.resolve(`https://cloud.example/plans/${id}`),
}));
jest.mock('@/components/sidebar/useSidebarScopingContext', () => ({
  useSidebarScopingContext: (): undefined => undefined,
}));
jest.mock('@/stores/standaloneChatStore', () => ({
  useStandaloneChatStore: {
    getState: (): { refreshWorkEntries: jest.Mock } => ({
      refreshWorkEntries: jest.fn(),
    }),
  },
}));

interface FakeChatState {
  worktreeChats: Record<
    string,
    { tabs: { id: string; sharedRun?: SharedRunMetadata }[] }
  >;
  setSharedRun: jest.Mock;
}
const chatState: FakeChatState = {
  worktreeChats: {},
  setSharedRun: jest.fn(),
};
jest.mock('@/stores/chatStore', () => ({
  useChatStore: Object.assign(
    (select: (state: FakeChatState) => unknown) => select(chatState),
    { getState: (): FakeChatState => chatState },
  ),
}));
const activityState = {
  shareRun: jest.fn(),
  unshareRun: jest.fn(),
  checkShareEligibility: jest.fn(),
  worktreeSummaries: {},
};
jest.mock('@/stores/activityStore', () => ({
  useActivityStore: Object.assign(
    (select: (state: typeof activityState) => unknown) => select(activityState),
    { getState: (): typeof activityState => activityState },
  ),
}));

const TEAM = {
  kind: 'team' as const,
  target: { id: 'team-1', name: 'Design' },
};
const ORG = {
  kind: 'organization' as const,
  target: { id: 'org-1', name: 'Acme' },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  mockPanel = null;
  chatState.worktreeChats = {};
  chatState.setSharedRun.mockReset().mockResolvedValue(undefined);
  activityState.unshareRun.mockReset();
  (window as unknown as { api: unknown }).api = {
    loadCanopyCloudAccount: (): Promise<unknown> =>
      Promise.resolve({
        teams: [
          {
            id: 'team-1',
            name: 'Design',
            organization: { id: 'org-1', name: 'Acme' },
          },
        ],
        organizations: [{ id: 'org-1', name: 'Acme' }],
      }),
  };
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function render(element: JSX.Element): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(element);
    await Promise.resolve();
  });
  await settle();
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

function panel(): PanelProps {
  if (mockPanel === null) throw new Error('panel not rendered');
  return mockPanel;
}

function plan(share?: TrackedPlanData['share']): TrackedPlanData {
  const base = {
    id: 'plan-1',
    projectId: 'p',
    worktreeId: 'w',
    title: 'Launch page refresh',
  };
  return { ...base, ...(share ? { share } : {}) } as unknown as TrackedPlanData;
}

const SYNCED_TEAM_SHARE: NonNullable<TrackedPlanData['share']> = {
  serverId: 'server',
  remoteId: 'remote-1',
  shareScope: 'team',
  teamId: 'team-1',
  syncStatus: 'synced',
};

describe('share panel v2 for plans (CAN-8226)', () => {
  it('shares a plan with exactly the picked team, at once', async () => {
    const onShare = jest.fn().mockResolvedValue(plan(SYNCED_TEAM_SHARE));
    const onShared = jest.fn();
    await render(
      <SharePlanModal
        planId="plan-1"
        planTitle="Launch page refresh"
        onClose={jest.fn()}
        onShare={onShare}
        onShared={onShared}
        onUnshare={jest.fn()}
      />,
    );
    expect(panel().access).toEqual({ kind: 'none' });
    expect(panel().locked).toBeUndefined();
    let result: { readonly link: string | null } | undefined;
    await act(async () => {
      result = await panel().onChangeAccess?.(TEAM);
    });
    expect(onShare).toHaveBeenCalledWith({
      shareScope: 'team',
      teamId: 'team-1',
    });
    expect(onShared).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ link: 'https://cloud.example/plans/remote-1' });
  });

  it('locks a shared plan, even without its team id, and stops on its own', async () => {
    const onClose = jest.fn();
    const onUnshare = jest.fn().mockResolvedValue(plan());
    const props = {
      planId: 'plan-1',
      planTitle: 'Launch page refresh',
      onClose,
      onShare: jest.fn(),
      onUnshare,
    };
    await render(
      <SharePlanModal
        {...props}
        existingShare={{ ...SYNCED_TEAM_SHARE, teamId: undefined }}
      />,
    );
    expect(panel().access.kind).toBe('team');
    expect(panel().locked?.reason).toBe(
      'Stop sharing to choose a different audience.',
    );
    await act(async () => {
      await panel().stopSharing?.onStop();
    });
    expect(onUnshare).toHaveBeenCalledTimes(1);
    // The store then clears the share: this panel's own stop doesn't read
    // as another window stopping it.
    await act(async () => {
      root?.render(<SharePlanModal {...props} />);
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('share panel v2 for sessions (CAN-8226)', () => {
  it('shares a session with exactly the picked organization', async () => {
    const onShare = jest.fn().mockResolvedValue({ externalId: 'run-1' });
    const onShared = jest.fn().mockResolvedValue(undefined);
    await render(
      <ShareRunModal
        runTitle="Launch page copy"
        onClose={jest.fn()}
        onShare={onShare}
        onShared={onShared}
        onUnshare={jest.fn()}
      />,
    );
    expect(panel().access).toEqual({ kind: 'none' });
    expect(panel().stopSharing).toBeUndefined();
    let result: { readonly link: string | null } | undefined;
    await act(async () => {
      result = await panel().onChangeAccess?.(ORG);
    });
    expect(onShare).toHaveBeenCalledWith({
      shareScope: 'organization',
      organizationId: 'org-1',
    });
    expect(onShared).toHaveBeenCalledWith(
      expect.objectContaining({
        externalId: 'run-1',
        shareScope: 'organization',
        organizationId: 'org-1',
        organizationName: 'Acme',
      }),
    );
    expect(result).toEqual({ link: 'https://cloud.example/runs/run-1' });
    expect(panel().access).toEqual(
      expect.objectContaining({ kind: 'organization' }),
    );
    expect(panel().stopSharing).toBeDefined();
  });

  it('shows why a blocked session can’t be shared instead of General access', async () => {
    await render(
      <ShareRunModal
        runTitle="Launch page copy"
        onClose={jest.fn()}
        onShare={jest.fn()}
        checkEligibility={(): Promise<never> =>
          Promise.resolve({
            shareable: false,
            reason: 'blocked-by-org-policy',
            blockedByOrganizationNames: ['Acme'],
          } as never)
        }
      />,
    );
    expect(panel().blocked).toBeDefined();
  });

  it('restores the live share when stopping fails', async () => {
    const live: SharedRunMetadata = {
      externalId: 'run-2',
      shareScope: 'organization',
      organizationId: 'org-1',
      sharedAt: '2026-11-28T00:00:00.000Z',
    };
    chatState.worktreeChats['p/w'] = {
      tabs: [{ id: 'chat-1', sharedRun: live }],
    };
    activityState.unshareRun.mockRejectedValue(new Error('offline'));
    let controller: ReturnType<typeof useShareRunAction> | null = null;
    function Probe(): null {
      controller = useShareRunAction('p', 'w');
      return null;
    }
    await render(<Probe />);
    // Opened on an older team share; the session moved since.
    await act(async () => {
      controller?.open('chat-1', 'Launch page copy', undefined, {
        externalId: 'run-1',
        shareScope: 'team',
        teamId: 'team-1',
        sharedAt: '2026-11-27T00:00:00.000Z',
      });
      await Promise.resolve();
    });
    await expect(
      act(async () => {
        await controller?.unshare();
      }),
    ).rejects.toThrow('offline');
    await settle();
    expect(chatState.setSharedRun.mock.calls).toEqual([
      ['p', 'w', 'chat-1', undefined],
      ['p', 'w', 'chat-1', live],
    ]);
  });
});
