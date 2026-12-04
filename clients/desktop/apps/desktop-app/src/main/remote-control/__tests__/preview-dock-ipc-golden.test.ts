/**
 * CAN-8744: a window that shows a paired computer drives that computer's
 * preview tabs through this computer's own browser handlers. The real
 * `registerBrowserHandlers` runs with its handlers captured; a stand-in
 * BrowserService knows which tabs are whose preview tabs. A remote window
 * reaches only its own computer's preview tabs, through the channels its
 * dispositions make local; this computer's own windows are unaffected. The
 * links such a window opens become preview URLs only for loopback hosts.
 */
import {
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type { BrowserService } from '../../browser/browser-service';
import { setRemotePreviewBrowserPort } from '../../browser/remote-preview-port';
import { registerBrowserHandlers } from '../../ipc/browser';
import { previewUrlForLink } from '../client/local-links';
import { RemoteMachineWindows } from '../client/remote-windows';
import { registerRemoteControlIpc } from '../electron-remote-control';
import type { RemoteControlService } from '../remote-control-service';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const mockHandlers = new Map<string, Handler>();

jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    mockHandlers.set(channel, handler);
  },
}));

const previewTabsOpened: Array<[string, string]> = [];
/** When set, making a preview tab fails, as when its proxy can't start. */
let previewTabFails = false;
jest.mock('../../browser/browser-service-registry', () => ({
  getBrowserService: (): unknown => ({
    openRemotePreviewTab: (deviceId: string, url: string): Promise<void> => {
      if (previewTabFails)
        return Promise.reject(new Error("Studio isn't offering web preview."));
      previewTabsOpened.push([deviceId, url]);
      return Promise.resolve();
    },
  }),
}));

/** Preview tabs by browser id: the paired computer each belongs to. */
const PREVIEW_TABS = new Map([
  ['studio-tab', 'studio'],
  ['office-tab', 'office'],
]);
const dialogsAsked: string[] = [];
/** Certificate answers that reached the browser service, with their window's computer. */
const certificateAnswers: Array<[string, string]> = [];

const service = new Proxy(
  {},
  {
    get: (_target, key): unknown => {
      if (key === 'isRemotePreviewTab')
        return (browserId: string, deviceId: string): boolean =>
          PREVIEW_TABS.get(browserId) === deviceId;
      if (key === 'getDialog')
        return (browserId: string): null => {
          dialogsAsked.push(browserId);
          return null;
        };
      if (key === 'answerRemotePreviewCertificate')
        return (
          request: { browserId: string },
          deviceId: string,
        ): { outcome: 'cancelled' } => {
          certificateAnswers.push([request.browserId, deviceId]);
          return { outcome: 'cancelled' };
        };
      if (key === 'withRuntimeTarget')
        return (_target: unknown, run: () => unknown): unknown => run();
      if (key === 'profileData')
        return { ensureReady: (): Promise<void> => Promise.resolve() };
      return jest.fn();
    },
  },
) as unknown as BrowserService;

const studioWindow = { id: 1 } as unknown as WebContents;
const localWindow = { id: 2 } as unknown as WebContents;
/** The same paired computer's App Advisor window, with the same preload. */
const studioAdvisorWindow = { id: 3 } as unknown as WebContents;

function invoke(
  sender: WebContents,
  channel: string,
  request: unknown,
): unknown {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}.`);
  return handler({ sender } as unknown as IpcMainInvokeEvent, request);
}

const REFUSED = "This window can only use the other computer's preview tabs.";

/** Whether the paired computer offers web preview now. */
let previewOffered = true;
const remoteControl = new Proxy(
  {},
  {
    get: (_target, key): unknown =>
      key === 'webPreviewAvailable'
        ? (deviceId: string): boolean => previewOffered && deviceId === 'studio'
        : jest.fn(),
  },
) as unknown as RemoteControlService;
const windows = {
  surfaceForSender: (sender: WebContents) =>
    sender === studioWindow
      ? { deviceId: 'studio', surface: 'main' }
      : sender === studioAdvisorWindow
        ? { deviceId: 'studio', surface: 'app-advisor' }
        : null,
} as unknown as RemoteMachineWindows;

beforeAll(() => {
  setRemotePreviewBrowserPort({
    partition: (): Promise<string> => Promise.reject(new Error('unused')),
    hostWindow: (): null => null,
    // The real lookup Remote Control wires, over the windows above.
    remoteSender: (sender) =>
      RemoteMachineWindows.prototype.previewSender.call(windows, sender),
    answerProxyLogin: (): boolean => false,
    session: (): null => null,
    trustCertificate: (): Promise<'unavailable'> =>
      Promise.resolve('unavailable'),
  });
  registerBrowserHandlers(() => null, service);
  // The shared Electron mock has no removeAllListeners; posts aren't used.
  Object.assign(ipcMain, { removeAllListeners: (): void => undefined });
  registerRemoteControlIpc(remoteControl, windows);
});

afterAll(() => setRemotePreviewBrowserPort(null));

describe('remote window preview tabs (CAN-8744)', () => {
  it("lets a remote window use only its own computer's preview tabs", () => {
    dialogsAsked.length = 0;
    expect(
      invoke(studioWindow, IPC_CHANNELS.browserGetDialog, {
        browserId: 'studio-tab',
      }),
    ).toBeNull();
    // Its main window still can't reach another computer's preview tab, or
    // one of this computer's own tabs.
    for (const browserId of ['office-tab', 'local-tab'])
      expect(() =>
        invoke(studioWindow, IPC_CHANNELS.browserGetDialog, { browserId }),
      ).toThrow(REFUSED);
    // A request that names no tab.
    expect(() =>
      invoke(studioWindow, IPC_CHANNELS.browserGetDialog, {}),
    ).toThrow(REFUSED);
    // Making a tab is main's alone, even for its own computer.
    expect(() =>
      invoke(studioWindow, IPC_CHANNELS.browserCreate, {
        projectId: 'remote-preview',
        worktreeId: 'studio',
        browserId: 'studio-tab',
      }),
    ).toThrow(REFUSED);
    expect(dialogsAsked).toEqual(['studio-tab']);
  });

  it("refuses a paired computer's other windows every browser tab", () => {
    dialogsAsked.length = 0;
    // Its App Advisor window shares the remote preload, but hosts no preview.
    for (const browserId of ['studio-tab', 'office-tab', 'local-tab'])
      expect(() =>
        invoke(studioAdvisorWindow, IPC_CHANNELS.browserGetDialog, {
          browserId,
        }),
      ).toThrow(REFUSED);
    expect(dialogsAsked).toEqual([]);
  });

  it("leaves this computer's own windows unaffected", () => {
    dialogsAsked.length = 0;
    for (const browserId of ['local-tab', 'studio-tab'])
      expect(
        invoke(localWindow, IPC_CHANNELS.browserGetDialog, { browserId }),
      ).toBeNull();
    expect(dialogsAsked).toEqual(['local-tab', 'studio-tab']);
  });

  it('keeps the preview channels local to this computer and tab creation blocked', () => {
    const local = [
      IPC_CHANNELS.browserDestroy,
      IPC_CHANNELS.browserSetBounds,
      IPC_CHANNELS.browserSetVisible,
      IPC_CHANNELS.browserNavigate,
      IPC_CHANNELS.browserReload,
      IPC_CHANNELS.browserGetDialog,
      IPC_CHANNELS.browserGetAuthRequest,
      IPC_CHANNELS.browserEvent,
    ];
    for (const channel of local)
      expect([channel, getRemoteChannelDisposition(channel)]).toEqual([
        channel,
        'local',
      ]);
    expect(getRemoteChannelDisposition(IPC_CHANNELS.browserCreate)).toBe(
      'blocked',
    );
  });

  it('opens only loopback links in a preview tab', () => {
    expect(previewUrlForLink('http://localhost:5173/app?x=1')).toBe(
      'http://localhost:5173/app?x=1',
    );
    expect(previewUrlForLink('https://127.0.0.1:8443/')).toBe(
      'https://127.0.0.1:8443/',
    );
    expect(previewUrlForLink('http://0.0.0.0:3000/')).toBe(
      'http://localhost:3000/',
    );
    expect(previewUrlForLink('http://[::]:3000/')).toBe(
      'http://localhost:3000/',
    );
    expect(previewUrlForLink('http://app.localhost:3000/')).toBe(
      'http://app.localhost:3000/',
    );
    for (const url of [
      'https://example.com/',
      'http://192.168.1.20:3000/',
      'http://studio.local:3000/',
      'file:///etc/hosts',
      'ftp://localhost/',
      'not a url',
    ])
      expect([url, previewUrlForLink(url)]).toEqual([url, null]);
  });

  it("opens a remote window's localhost link in its preview dock through remote-control:invoke", async () => {
    const opened = jest.spyOn(shell, 'openExternal');
    previewTabsOpened.length = 0;
    const openLink = (url: string): unknown =>
      mockHandlers.get(IPC_CHANNELS.remoteControlInvoke)?.(
        { sender: studioWindow } as unknown as IpcMainInvokeEvent,
        IPC_CHANNELS.browserOpenExternal,
        [{ url }],
      );
    previewOffered = true;
    await openLink('http://0.0.0.0:5173/');
    await openLink('https://example.com/docs');
    expect(previewTabsOpened).toEqual([['studio', 'http://localhost:5173/']]);
    expect(opened.mock.calls).toEqual([['https://example.com/docs']]);
    // A preview tab that can't be made falls back to this computer's browser.
    previewTabFails = true;
    await openLink('http://localhost:5173/fails');
    previewTabFails = false;
    expect(previewTabsOpened).toHaveLength(1);
    expect(opened.mock.calls.at(-1)).toEqual(['http://localhost:5173/fails']);
    // Once it stops offering preview, its localhost links open here as before.
    previewOffered = false;
    await openLink('http://localhost:5173/');
    expect(previewTabsOpened).toHaveLength(1);
    expect(opened.mock.calls.at(-1)).toEqual(['http://localhost:5173/']);
    opened.mockRestore();
  });

  it("takes a certificate answer only from the paired computer's main window (CAN-8745)", () => {
    certificateAnswers.length = 0;
    const answer = (browserId: string): unknown => ({
      browserId,
      certificateRequestId: 'certificate-1',
      answer: 'cancel',
    });
    const channel = IPC_CHANNELS.browserAnswerCertificateRequest;
    expect(invoke(studioWindow, channel, answer('studio-tab'))).toEqual({
      outcome: 'cancelled',
    });
    expect(certificateAnswers).toEqual([['studio-tab', 'studio']]);
    // Its App Advisor window, this computer's own window, and its window
    // naming another computer's tab are all refused before the service.
    expect(() =>
      invoke(studioAdvisorWindow, channel, answer('studio-tab')),
    ).toThrow(REFUSED);
    expect(() => invoke(localWindow, channel, answer('studio-tab'))).toThrow(
      "Only the other computer's window can answer this.",
    );
    expect(() => invoke(studioWindow, channel, answer('office-tab'))).toThrow(
      REFUSED,
    );
    expect(() =>
      invoke(studioWindow, channel, {
        ...(answer('studio-tab') as object),
        answer: 'always',
      }),
    ).toThrow('Invalid certificate answer');
    expect(certificateAnswers).toHaveLength(1);
    expect(getRemoteChannelDisposition(channel)).toBe('local');
  });
});
