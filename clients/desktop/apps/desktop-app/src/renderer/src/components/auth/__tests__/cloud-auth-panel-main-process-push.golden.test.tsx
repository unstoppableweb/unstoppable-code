/** @jest-environment jsdom */
/**
 * CAN-8160: main tells every window when the signed-in account changes in
 * the main process. That push reaches consumers that opt in to it, never
 * the shared account notice, whose listeners (the sign-in panel, the app's
 * gates, the model library) keep develop's behavior.
 */
import { act, createElement } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { createRoot, type Root } from 'react-dom/client';
import {
  announceCanopyCloudAccountChanged,
  followMainProcessAccountChanges,
  subscribeMainProcessAccountChanges,
} from '@/lib/canopyCloudAccountChange';
import { CloudAuthPanel } from '../CloudAuthPanel';

const SIGNED_OUT = {
  read: 'ok',
  hasApiKey: false,
  account: null,
  storageAvailable: true,
};

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe('an account change made in the main process reaches only consumers that opt in (CAN-8160)', () => {
  let root: Root;
  let host: HTMLDivElement;
  let push: (() => void) | undefined;
  let accountReads = 0;
  let stopFollowing: () => void = () => undefined;

  beforeEach(() => {
    push = undefined;
    accountReads = 0;
    Object.defineProperty(window, 'api', {
      value: {
        loadCanopyCloudAccount: (): Promise<unknown> => {
          accountReads += 1;
          return Promise.resolve(SIGNED_OUT);
        },
        loadCanopyCloudApiKey: (): Promise<string> => Promise.resolve(''),
        onCanopyCloudAccountChanged: (callback: () => void): (() => void) => {
          push = callback;
          return (): void => {
            push = undefined;
          };
        },
      },
      configurable: true,
      writable: true,
    });
    stopFollowing = followMainProcessAccountChanges(() => true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    stopFollowing();
  });

  it("reaches an opted-in consumer and leaves the sign-in panel as it was, while a screen's own notice still refreshes it", async () => {
    const onReadyToContinue = jest.fn();
    act(() => {
      root.render(createElement(CloudAuthPanel, { onReadyToContinue }));
    });
    await settle();
    const readsAtMount = accountReads;
    const shown = host.textContent;
    expect(readsAtMount).toBeGreaterThan(0);

    // Main's push reaches a consumer that opted in, not the shared notice.
    const shared: Event[] = [];
    const listener = (event: Event): void => {
      shared.push(event);
    };
    let optedIn = 0;
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, listener);
    const stopOptIn = subscribeMainProcessAccountChanges(() => {
      optedIn += 1;
    });
    act(() => {
      if (push === undefined) throw new Error('the push was never followed');
      push();
    });
    await settle();
    window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, listener);
    stopOptIn();
    expect(optedIn).toBe(1);
    expect(shared).toEqual([]);
    // The panel, a listener of the shared notice, neither rereads nor changes.
    expect(accountReads).toBe(readsAtMount);
    expect(host.textContent).toBe(shown);
    expect(onReadyToContinue).not.toHaveBeenCalled();

    // A screen's own announcement still reaches it.
    act(() => {
      announceCanopyCloudAccountChanged('identity');
    });
    await settle();
    expect(accountReads).toBeGreaterThan(readsAtMount);
  });
});
