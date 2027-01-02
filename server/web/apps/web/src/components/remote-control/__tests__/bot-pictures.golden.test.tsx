/** @jest-environment jsdom */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { REMOTE_IPC_CHANNELS as C } from '@canopy/protocol/remote-control/channels';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator';
import { BotsLabsProvider } from '@/components/bots/bots-labs';
import { createDirectRemoteChild } from '@/lib/canopy-client/direct-remote-child';
import { RemoteControlClientProvider } from '../remote-control-client-provider';
import { useBaselineBotsSection } from '../sidebar/baseline-bots-section';

const NOW = '2026-12-30T09:00:00.000Z';
const QUILL = 'bot_01m9zvx6rrebc8brr8wr269a40';
const FIRST = 'https://storage.example/bot-avatars/p/first.png';
const SECOND = 'https://storage.example/bot-avatars/p/second.png';

function row(botId: string, fields: Record<string, unknown> = {}) {
  const custom = botId !== 'app_advisor';
  return {
    botId,
    kind: custom ? 'custom' : 'default',
    name: custom ? 'Quill' : 'Orchestrator',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: false,
    primaryChatId: `${botId}-primary`,
    primaryRevision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    revision: 2,
    deletedAt: null,
    ...fields,
  };
}

const handOff = {
  openAppAdvisor: (): void => undefined,
  openBot: (): void => undefined,
  openBotsList: (): void => undefined,
};

function Page(): JSX.Element {
  const section = useBaselineBotsSection(handOff, undefined, false);
  return (
    <>
      <nav>{section}</nav>
      <header>
        <OrchestratorGlyph size="xs" fallback={<i data-product-mark="" />} />
      </header>
    </>
  );
}

let root: Root;
let page: HTMLElement;
let bots: unknown[];
let changed: Set<(payload: unknown) => void>;
let lists: number;

const source = (image: Element): string => image.getAttribute('src') ?? '';
const drawn = (image: Element): boolean =>
  source(image).startsWith('data:image/svg+xml');
const sent = (): Element[] =>
  Array.from(page.querySelectorAll('img')).filter((image) => !drawn(image));
const pictures = (): string[] => sent().map(source);
const marks = (): string[] =>
  Array.from(page.querySelectorAll('img, [data-product-mark]'))
    .filter((mark) => mark.tagName !== 'IMG' || drawn(mark))
    .map((mark) => (mark.tagName === 'IMG' ? source(mark) : 'product'));
const ink = {
  fillStyle: '',
  clearRect: (): void => undefined,
  fillRect: (): void => undefined,
  getImageData: (): { data: number[] } => ({ data: [40, 90, 160, 255] }),
};
const realGetContext = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
);
const computerSends = async (next: unknown[], cues = 1): Promise<number> => {
  bots = next;
  const before = lists;
  await act(async () => {
    for (let cue = 0; cue < cues; cue += 1)
      for (const listener of changed) listener(undefined);
    await jest.advanceTimersByTimeAsync(1_000);
  });
  return lists - before;
};

beforeEach(async () => {
  jest.useFakeTimers();
  lists = 0;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ink,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: (): void => undefined,
      removeEventListener: (): void => undefined,
    }),
  });
  page = document.body.appendChild(document.createElement('div'));
  root = createRoot(page);
  bots = [row('app_advisor'), row(QUILL)];
  changed = new Set();
  const transport = {
    invoke: (channel: string): Promise<unknown> => {
      if (channel === C.botsList) lists += 1;
      return Promise.resolve(channel === C.botsList ? { bots } : undefined);
    },
    send: (): void => undefined,
    on: (channel: string, listener: (payload: unknown) => void) => {
      if (channel === 'bots:changed') changed.add(listener);
      return (): void => {
        changed.delete(listener);
      };
    },
  };
  const client = createDirectRemoteChild({
    transport,
    appAdvisorTransport: transport,
    uploadFile: jest.fn(),
    settleSecretRequest: jest.fn(),
    botsSupport: () => 'supported',
    subscribeConnectionStatus: (handler) => {
      handler({ status: 'active', occurredAt: NOW });
      return (): void => undefined;
    },
  });
  await act(async () => {
    root.render(
      <BotsLabsProvider enabled>
        <RemoteControlClientProvider client={client}>
          <Page />
        </RemoteControlClientProvider>
      </BotsLabsProvider>,
    );
    await Promise.resolve();
  });
});

afterEach(() => {
  act(() => root.unmount());
  page.remove();
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (realGetContext)
    Object.defineProperty(
      HTMLCanvasElement.prototype,
      'getContext',
      realGetContext,
    );
  Reflect.deleteProperty(window, 'matchMedia');
});

describe("a Bot's picture on web Remote Control", () => {
  it('appears when its first upload finishes, follows a new picture and leaves on Reset, without a reload', async () => {
    expect(page.textContent).toContain('Quill');
    expect(pictures()).toEqual([]);
    const withoutPictures = marks();
    expect(withoutPictures).toHaveLength(3);

    const listsForOneCue = await computerSends([
      row('app_advisor', { imageUrl: FIRST }),
      row(QUILL, { imageUrl: SECOND }),
    ]);
    expect(listsForOneCue).toBeGreaterThan(0);
    expect(pictures().sort()).toEqual([FIRST, FIRST, SECOND]);
    expect(marks()).toEqual([]);

    const listsForABurst = await computerSends(
      [
        row('app_advisor', { imageUrl: SECOND, revision: 3 }),
        row(QUILL, { imageUrl: FIRST, revision: 3 }),
      ],
      20,
    );
    expect(listsForABurst).toBe(listsForOneCue);
    expect(pictures().sort()).toEqual([FIRST, SECOND, SECOND]);

    await computerSends([
      row('app_advisor', { revision: 4 }),
      row(QUILL, { revision: 4 }),
    ]);
    expect(pictures()).toEqual([]);
    expect(marks()).toEqual(withoutPictures);
  });

  it('is the mark shown without one when its URL is not a safe https one or the image fails to load', async () => {
    const withoutPictures = marks();
    expect(withoutPictures).toHaveLength(3);
    for (const imageUrl of [
      'http://storage.example/a.png',
      'https://user:pw@storage.example/a.png',
      'javascript:alert(1)',
      42,
    ]) {
      await computerSends([
        row('app_advisor', { imageUrl }),
        row(QUILL, { imageUrl }),
      ]);
      expect(pictures()).toEqual([]);
      expect(marks()).toEqual(withoutPictures);
    }

    await computerSends([
      row('app_advisor', { imageUrl: FIRST }),
      row(QUILL, { imageUrl: SECOND }),
    ]);
    expect(pictures()).toHaveLength(3);
    act(() => {
      for (const image of sent()) image.dispatchEvent(new Event('error'));
    });
    expect(pictures()).toEqual([]);
    expect(marks()).toEqual(withoutPictures);

    act(() => void window.dispatchEvent(new Event('online')));
    expect(pictures()).toHaveLength(3);
  });
});
