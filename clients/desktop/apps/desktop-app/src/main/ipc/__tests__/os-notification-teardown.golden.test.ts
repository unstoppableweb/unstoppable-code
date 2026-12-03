/**
 * CAN-8306: main's handle tracking for a paired computer's banners, which
 * paired teardown closes when its access ends. Main holds each banner flagged
 * `closeOnTeardown` by the window that showed it, so `os-notification:close`
 * closes only that window's flagged banners, a Windows toast timeout's `close`
 * doesn't drop the handle, and a window that reloads or goes takes its
 * flagged banners with it. A banner shown without the flag, such as a local
 * chat's, is never closed this way. The real IPC handlers run against a
 * stand-in Electron `Notification`, so this covers main's bookkeeping and its
 * calls to `close()`, not the OS removing the banner; the paired-computer chat
 * golden drives teardown from the renderer.
 */
import { EventEmitter } from 'node:events';
import {
  IPC_CHANNELS,
  OS_NOTIFICATION_CLOSE_MAX_IDS,
} from '@canopy/desktop-shared/types';
import type * as OsNotifications from '../os-notifications';

type Handler = (
  event: { sender: FakeSender; senderFrame?: null },
  request: unknown,
) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

class FakeSender extends EventEmitter {
  constructor(readonly id: number) {
    super();
  }
}

const mockShown: MockNotification[] = [];
class MockNotification extends EventEmitter {
  static isSupported(): boolean {
    return true;
  }
  readonly close = jest.fn();
  constructor(readonly options: { title: string }) {
    super();
    mockShown.push(this);
  }
  show(): void {}
}

jest.mock('electron', () => ({
  BrowserWindow: { fromWebContents: (): null => null },
  Notification: MockNotification,
  shell: { openExternal: jest.fn() },
}));
jest.mock('../../lib/preferences-store', () => ({
  projectPreferencesForRuntime: jest.fn(),
  updatePreferencesFile: jest.fn(),
}));
jest.mock('../../lib/preferences-broadcast', () => ({
  broadcastPreferencesSynced: jest.fn(),
}));
jest.mock('../../notifications/campaigns/scheduler', () => ({
  requestActivationRecompute: jest.fn(),
}));
jest.mock('../../notifications/campaigns/click-router', () => ({
  handleCampaignNotificationClick: jest.fn(),
  NOTIFICATION_ID_PREFIX: 'campaign-',
}));
jest.mock('../../lib/window-send', () => ({ sendToWindow: jest.fn() }));
jest.mock('../../lib/main-window-focus', () => ({
  noteUserActivation: jest.fn(),
}));

// Required after the stand-ins above exist.
jest
  .requireActual<typeof OsNotifications>('../os-notifications')
  .registerOsNotificationHandlers(() => null);

function handler(channel: string): Handler {
  const registered = handlers.get(channel);
  if (!registered) throw new Error(`No handler for ${channel}`);
  return registered;
}

/** Shows a banner from `sender`, flagged or not, and returns it. */
function show(
  sender: FakeSender,
  id: string,
  closeOnTeardown: boolean,
): MockNotification {
  handler(IPC_CHANNELS.osNotificationShow)(
    { sender },
    {
      id,
      title: `Banner ${id}`,
      body: 'Body',
      ...(closeOnTeardown ? { closeOnTeardown: true } : {}),
    },
  );
  const banner = mockShown.at(-1);
  if (!banner) throw new Error('No banner shown');
  return banner;
}

function close(sender: FakeSender, ids: unknown): unknown {
  return handler(IPC_CHANNELS.osNotificationClose)({ sender }, ids);
}

let nextSender = 1;
const newSender = (): FakeSender => new FakeSender(nextSender++);

describe('Main’s handle tracking for a paired computer’s banners (CAN-8306)', () => {
  beforeEach(() => {
    mockShown.length = 0;
  });

  it('closes only the sending window’s flagged banners, never another window’s or an unflagged one', () => {
    const main = newSender();
    const advisor = newSender();
    const paired = show(main, 'toast-1', true);
    const local = show(main, 'toast-2', false);
    // The other window reuses the same id for its own banner.
    const advisorBanner = show(advisor, 'toast-1', true);

    close(advisor, ['toast-2']);
    expect(local.close).not.toHaveBeenCalled();
    expect(paired.close).not.toHaveBeenCalled();

    close(main, ['toast-1', 'toast-2']);
    expect(paired.close).toHaveBeenCalledTimes(1);
    expect(local.close).not.toHaveBeenCalled();
    expect(advisorBanner.close).not.toHaveBeenCalled();
  });

  it('still closes a flagged banner after a Windows-style toast timeout close', () => {
    const main = newSender();
    const paired = show(main, 'osn-1', true);
    // A toast timeout: the banner leaves the screen but stays in Action Center.
    paired.emit('close');
    close(main, ['osn-1']);
    expect(paired.close).toHaveBeenCalledTimes(1);
  });

  it('closes a window’s flagged banners when it reloads or goes, and leaves its local ones', () => {
    const main = newSender();
    const paired = show(main, 'osn-1', true);
    const local = show(main, 'osn-2', false);

    main.emit('did-navigate-in-page');
    expect(paired.close).not.toHaveBeenCalled();

    main.emit('did-navigate');
    expect(paired.close).toHaveBeenCalledTimes(1);
    expect(local.close).not.toHaveBeenCalled();

    const later = show(main, 'osn-3', true);
    main.emit('destroyed');
    expect(later.close).toHaveBeenCalledTimes(1);
    expect(local.close).not.toHaveBeenCalled();
  });

  it('closes a flagged banner the outgoing document shows during a reload, and never shows one from a document already gone', () => {
    const main = newSender();
    main.emit('did-start-navigation', {
      isMainFrame: true,
      isSameDocument: false,
    });
    // Sent by the outgoing document before the new one commits.
    const late = show(main, 'osn-1', true);
    main.emit('did-navigate');
    expect(late.close).toHaveBeenCalledTimes(1);

    // Sent by a frame that has navigated away: Electron reports no frame.
    const before = mockShown.length;
    const response = handler(IPC_CHANNELS.osNotificationShow)(
      { sender: main, senderFrame: null },
      { id: 'osn-2', title: 'Banner', body: 'Body', closeOnTeardown: true },
    );
    expect(response).toMatchObject({ shown: false });
    expect(mockShown).toHaveLength(before);
  });

  it('keeps a flagged banner past the ten-minute retention, so a later teardown still closes it, and an old timer never drops a reloaded window’s new banner with the same id', () => {
    jest.useFakeTimers();
    try {
      const main = newSender();
      show(main, 'osn-1', true);
      jest.advanceTimersByTime(5 * 60 * 1000);
      // The window reloads and its new renderer reuses the id.
      main.emit('did-navigate');
      const replacement = show(main, 'osn-1', true);
      // The first banner's retention timer fires, then the second's.
      jest.advanceTimersByTime(11 * 60 * 1000);
      close(main, ['osn-1']);
      expect(replacement.close).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('closes the oldest flagged banner past the per-window cap, and the rest still close on teardown after ten minutes', () => {
    jest.useFakeTimers();
    try {
      const main = newSender();
      const ids = Array.from(
        { length: OS_NOTIFICATION_CLOSE_MAX_IDS + 1 },
        (_, index) => `osn-${index}`,
      );
      const banners = ids.map((id) => show(main, id, true));
      expect(banners[0]?.close).toHaveBeenCalledTimes(1);
      expect(
        banners.slice(1).every((b) => b.close.mock.calls.length === 0),
      ).toBe(true);
      jest.advanceTimersByTime(11 * 60 * 1000);
      close(main, ids.slice(1));
      expect(banners.every((b) => b.close.mock.calls.length === 1)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses an id list over the cap, or one with an invalid id, and closes nothing', () => {
    const main = newSender();
    const paired = show(main, 'osn-1', true);
    const tooMany = Array.from(
      { length: OS_NOTIFICATION_CLOSE_MAX_IDS + 1 },
      () => 'osn-1',
    );
    expect(() => close(main, tooMany)).toThrow(/at most/);
    expect(() => close(main, ['osn-1', '../escape'])).toThrow();
    expect(() => close(main, 'osn-1')).toThrow(/at most/);
    expect(paired.close).not.toHaveBeenCalled();
  });
});
