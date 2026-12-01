/** @jest-environment jsdom */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';
import { SharedChatAccessLost } from '../shared-chat-access-lost';
import { SidebarFrame } from '../sidebar/SidebarFrame';
import { SidebarStoreContext } from '../sidebar/sidebar-context';
import { createSidebarStore } from '../sidebar/sidebar-store';

const mockFetch = jest.fn();
jest.mock('next/navigation', () => ({ usePathname: () => '/chat/example' }));
jest.mock('@/components/guest-gate', () => ({
  useGuestGate: () => ({ accountId: 'account', isGuest: false }),
}));
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string, init?: RequestInit) => mockFetch(path, init),
}));
jest.mock('../sidebar/AppSidebar', () => ({ AppSidebar: () => null }));
jest.mock('@canopy/ui-shared/components', () => ({
  useIsMobile: () => true,
  ...jest.requireActual('@canopy/ui-shared/components/MobileTopBarButton'),
  ...jest.requireActual('@canopy/ui-shared/primitives/Sheet'),
  ...jest.requireActual(
    '@canopy/ui-shared/components/SharedContainerOwnerDepartureNotices',
  ),
  ...jest.requireActual(
    '@canopy/ui-shared/components/SharedContainerOwnerDepartureFeedback',
  ),
}));

const containerId = 'a1111111-1111-4111-8111-111111111111';

it('retries a failed notice request after the mobile drawer closes', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  jest.useFakeTimers();
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const store = createSidebarStore({
    snapshot: null,
    contentState: 'ready',
    selection: null,
    policy: {
      kind: 'navigation-only',
      reason: 'no-session',
      capabilities: WEB_CAPABILITIES,
    },
    chatSearchHydrating: false,
    worktreeChats: [],
    onChatSearchSelect: (): void => {},
    surfaceProps: { onSelect: (): void => {} },
  });

  mockFetch.mockResolvedValue({ ok: false, status: 503 });
  try {
    await act(async () => {
      root.render(
        <SidebarStoreContext.Provider value={store}>
          <SidebarFrame>
            <SharedChatAccessLost containerId={containerId} />
          </SidebarFrame>
        </SidebarStoreContext.Provider>,
      );
    });

    const menu = element.querySelector<HTMLButtonElement>(
      '[data-testid="remote-control-mobile-menu-button"]',
    );
    expect(menu).not.toBeNull();
    await act(async () => menu?.click());
    expect(
      document.querySelector('[data-testid="remote-control-mobile-drawer"]'),
    ).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(
      document.querySelector('[data-testid="remote-control-mobile-drawer"]'),
    ).toBeNull();
    expect(element.textContent).toContain("Couldn't load notices.");

    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ [OWNER_DEPARTURE_ACCOUNT_HEADER]: 'account' }),
      json: async () => ({
        notices: [
          {
            id: 'a2222222-2222-4222-8222-222222222222',
            organizationId: 'a3333333-3333-4333-8333-333333333333',
            containerId,
            containerType: 'CLOUD_CHAT',
            title: 'Departed share',
            ownerName: 'Former teammate',
            reason: 'LEFT',
            createdAt: '2026-11-11T20:00:00.000Z',
          },
        ],
      }),
    });
    const requestsBeforeRetry = mockFetch.mock.calls.length;
    await act(async () => jest.advanceTimersByTimeAsync(15_000));
    expect(mockFetch).toHaveBeenCalledTimes(requestsBeforeRetry + 1);
    expect(element.textContent).toContain('Departed share');
    expect(element.textContent).not.toContain("Couldn't load notices.");
  } finally {
    await act(async () => root.unmount());
    element.remove();
    jest.useRealTimers();
    jest.restoreAllMocks();
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
