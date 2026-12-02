// CAN-4179 capture: Electron-main PostHog instrumentation as it behaves today,
// pinned before core telemetry is separated from interface instrumentation.
// The SDK is a virtual posthog-node mock and the build-time PostHog globals
// select the client, as in posthog-usage-data-gating.test.ts; every case loads
// a fresh module graph because the queues, epochs and client are module state.
import { APP_ERROR_CAP_POSTHOG_EVENT } from '../app-error-telemetry';
import type * as ElectronMainModule from '../electron/main';

type Main = typeof ElectronMainModule;

interface Capture {
  distinctId: string;
  event: string;
  properties?: Record<string, unknown>;
}

const mockCapture = jest.fn<void, [Capture]>();
const mockCaptureException = jest.fn<
  void,
  [unknown, string | undefined, Record<string, unknown>, string?]
>();
const mockFlush = jest.fn<Promise<void>, []>();
const mockShutdown = jest.fn<Promise<void>, [number]>();
const mockConstructor = jest.fn<object, [string, Record<string, unknown>]>(
  () => ({
    capture: mockCapture,
    captureException: mockCaptureException,
    flush: mockFlush,
    shutdown: mockShutdown,
    on: jest.fn(),
  }),
);
jest.mock('posthog-node', () => ({ PostHog: mockConstructor }), {
  virtual: true,
});

interface Recorded {
  readonly options: Record<string, unknown> | undefined;
  readonly captures: Capture[];
  readonly exceptions: {
    error: unknown;
    properties?: Record<string, unknown>;
  }[];
  readonly flushes: number;
  readonly shutdowns: number;
}

const recorded: Recorded = {
  get options() {
    return mockConstructor.mock.calls.at(-1)?.[1];
  },
  get captures() {
    return mockCapture.mock.calls.map(([message]) => message);
  },
  get exceptions() {
    return mockCaptureException.mock.calls.map(([error, , properties]) => ({
      error,
      properties,
    }));
  },
  get flushes() {
    return mockFlush.mock.calls.length;
  },
  get shutdowns() {
    return mockShutdown.mock.calls.length;
  },
};

const ANON = '11111111-2222-4333-8444-555555555555';
const EPOCH_KEY = '__canopy_operation_epoch';
const SENTINELS = [
  '/Users/sentinel-user/secret-project',
  'sentinel.person@example.com',
  'sk-sentinel0123456789abcdef0123456789',
  'Sentinel prompt: summarise my private notes',
  'https://example.com/callback?code=sentinel-code',
];
const ALL_ON = { events: true, errors: true, launchEvents: true };
const ALL_OFF = { events: false, errors: false, launchEvents: false };
const capEvent = APP_ERROR_CAP_POSTHOG_EVENT;

let current: Main | undefined;

beforeEach(() => {
  jest.resetModules();
  for (const mock of [mockConstructor, mockCapture, mockCaptureException])
    mock.mockClear();
  mockFlush.mockReset().mockResolvedValue(undefined);
  mockShutdown.mockReset().mockResolvedValue(undefined);
  Object.assign(globalThis, {
    __CANOPY_MAIN_BYTECODE_CHUNK_ID__: undefined,
    __CANOPY_MAIN_FALLBACK_CHUNK_ID__: undefined,
    __CANOPY_POSTHOG_ENABLED__: true,
    __CANOPY_POSTHOG_PROJECT_KEY__: 'phc_sentinel_project',
    __CANOPY_POSTHOG_HOST__: 'http://127.0.0.1:18763',
    __CANOPY_APP_VERSION__: '1.2.3',
    __CANOPY_BRAND_ID__: 'canopy',
    __CANOPY_RELEASE_FLAVOR__: 'rc',
  });
});

afterEach(() => {
  current?.disposeMainAppErrorHandler();
  current = undefined;
  jest.restoreAllMocks();
  Object.assign(globalThis, {
    __CANOPY_POSTHOG_ENABLED__: false,
    __CANOPY_POSTHOG_PROJECT_KEY__: '',
    __CANOPY_POSTHOG_HOST__: 'https://us.i.posthog.com',
    __CANOPY_APP_VERSION__: undefined,
    __CANOPY_BRAND_ID__: undefined,
    __CANOPY_RELEASE_FLAVOR__: undefined,
  });
});

async function load(): Promise<{
  main: Main;
  recorded: Recorded;
  capEvent: string;
}> {
  current = await import('../electron/main');
  return { main: current, recorded, capEvent };
}

function productOperation(main: Main): void {
  main.startDesktopOperation('canopy.git_commit');
  main.succeedDesktopOperation('canopy.git_commit');
}

function events(recorded: Recorded): string[] {
  return recorded.captures.map((capture) => capture.event);
}

function accountSource(domain: string | null): {
  getSnapshot(): Promise<string | null>;
  onSnapshotChanged(listener: (domain: string | null) => void): () => void;
} {
  return {
    getSnapshot: () => Promise.resolve(domain),
    onSnapshotChanged: () => () => undefined,
  };
}

describe('Electron-main PostHog capture (CAN-4179)', () => {
  it('refuses an anonymous id that is not a v4 UUID and starts no client', async () => {
    const { main, recorded } = await load();
    const result = await main.initializePostHogMain(() =>
      Promise.resolve('not-a-uuid'),
    );
    expect(result).toMatchObject({
      enabled: false,
      reason: 'anonymous_id_unavailable',
    });
    expect(recorded.options).toBeUndefined();
  });

  it('builds the SDK client with the pinned batching and no exception autocapture', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(recorded.options).toMatchObject({
      flushAt: 20,
      flushInterval: 5_000,
      requestTimeout: 5_000,
      disableCompression: true,
      enableExceptionAutocapture: false,
      isServer: false,
    });
  });

  it('captures with the anonymous id as distinctId and never identifies the person', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    main.captureDesktopPostHogEvent('desktop:sentinel_event');
    const captured = recorded.captures.find(
      (c) => c.event === 'desktop:sentinel_event',
    );
    expect(captured?.distinctId).toBe(ANON);
    expect(captured?.properties).toMatchObject({
      distinct_id: ANON,
      $is_identified: false,
    });
  });

  it('carries no path, email, token or prompt sentinel from the context into any SDK call', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    const secrets = SENTINELS.slice(0, 4);
    main.captureDesktopPostHogEvent('desktop:sentinel_event', {
      path: SENTINELS[0],
      email: SENTINELS[1],
      token: SENTINELS[2],
      prompt: SENTINELS[3],
    });
    main.captureDesktopInstrumentationError(new Error(secrets.join(' ')), {
      context: { path: SENTINELS[0] },
    });
    const sent = JSON.stringify([
      recorded.captures,
      recorded.exceptions.map((e) => e.properties),
    ]);
    for (const sentinel of secrets) expect(sent).not.toContain(sentinel);
  });

  it('queues at most 100 operations before the client exists, dropping the oldest', async () => {
    const { main, recorded } = await load();
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    for (let i = 0; i < 105; i += 1) productOperation(main);
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    const operations = events(recorded).filter(
      (event) => event === 'git:commit_create',
    );
    expect(operations).toHaveLength(100);
  });

  it('sends queued operations once at init when events are on, then clears the queue', async () => {
    const { main, recorded } = await load();
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    productOperation(main);
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(
      events(recorded).filter((e) => e === 'git:commit_create'),
    ).toHaveLength(1);
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(
      events(recorded).filter((e) => e === 'git:commit_create'),
    ).toHaveLength(1);
  });

  it('drops queued product operations when events narrow before init', async () => {
    const { main, recorded } = await load();
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    productOperation(main);
    main.setDesktopPostHogCapturePolicy({
      events: false,
      errors: true,
      launchEvents: true,
    });
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(events(recorded)).not.toContain('git:commit_create');
  });

  it('captures nothing for product operations while events are off', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_OFF);
    expect(main.isDesktopPostHogOperationCaptureEnabled()).toBe(false);
    mockCapture.mockClear();
    productOperation(main);
    expect(recorded.captures).toEqual([]);
  });

  it('drops a batch captured before events narrowed, at delivery, by its epoch', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    productOperation(main);
    const stale = recorded.captures.find(
      (c) => c.event === 'git:commit_create',
    );
    expect(stale?.properties?.[EPOCH_KEY]).toEqual(expect.any(Number));
    main.setDesktopPostHogCapturePolicy({
      events: false,
      errors: true,
      launchEvents: true,
    });
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}'));
    const send = recorded.options?.fetch as (
      url: string,
      init: RequestInit & { method: 'POST' },
    ) => Promise<Response>;
    await send('http://127.0.0.1:18763/batch/', {
      method: 'POST',
      body: JSON.stringify({
        batch: [{ event: stale?.event, properties: stale?.properties }],
      }),
    });
    expect(network).not.toHaveBeenCalled();
  });

  it('strips the epoch key from a current batch before it leaves', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    productOperation(main);
    const current = recorded.captures.find(
      (c) => c.event === 'git:commit_create',
    );
    const network = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}'));
    const send = recorded.options?.fetch as (
      url: string,
      init: RequestInit & { method: 'POST' },
    ) => Promise<Response>;
    await send('http://127.0.0.1:18763/batch/', {
      method: 'POST',
      body: JSON.stringify({
        batch: [{ event: current?.event, properties: current?.properties }],
      }),
    });
    expect(network).toHaveBeenCalledTimes(1);
    const init = network.mock.calls[0]?.[1];
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = JSON.parse(raw) as {
      batch: { properties: Record<string, unknown> }[];
    };
    expect(body.batch).toHaveLength(1);
    expect(body.batch[0]?.properties).not.toHaveProperty(EPOCH_KEY);
  });

  it('keeps launch events when only the events capture is off', async () => {
    const { main, recorded } = await load();
    main.setDesktopPostHogCapturePolicy({
      events: false,
      errors: false,
      launchEvents: true,
    });
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(events(recorded)).toContain('desktop:app_start');
  });

  it('buffers at most 20 exceptions before the client, oldest dropped, and drains them at init', async () => {
    const { main, recorded } = await load();
    for (let i = 0; i < 25; i += 1)
      main.captureDesktopInstrumentationError(new Error(`e${String(i)}`));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    expect(recorded.exceptions.map((e) => (e.error as Error).message)).toEqual(
      Array.from({ length: 20 }, (_, i) => `e${String(i + 5)}`),
    );
  });

  it('drains exceptions buffered before the first policy when errors turn on', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.captureDesktopInstrumentationError(new Error('early'));
    expect(recorded.exceptions).toHaveLength(0);
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    expect(recorded.exceptions.map((e) => (e.error as Error).message)).toEqual([
      'early',
    ]);
  });

  it('drops errors and clears buffered exceptions while error reports are off', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.captureDesktopInstrumentationError(new Error('buffered'));
    main.setDesktopPostHogCapturePolicy({
      events: true,
      errors: false,
      launchEvents: true,
    });
    main.captureDesktopInstrumentationError(new Error('while-off'));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    expect(recorded.exceptions).toHaveLength(0);
  });

  it('sends at most 100 exceptions per window and one cap report', async () => {
    const { main, recorded, capEvent } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    for (let i = 0; i < 105; i += 1)
      main.captureDesktopInstrumentationError(new Error(`c${String(i)}`));
    expect(recorded.exceptions).toHaveLength(100);
    const caps = recorded.captures.filter((c) => c.event === capEvent);
    expect(caps).toHaveLength(1);
    expect(caps[0]?.properties).toMatchObject({
      cap_name: 'exception',
      dropped_exception_count: 1,
    });
  });

  it('publishes the account as an email domain only, when events are on', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(
      () => Promise.resolve(ANON),
      accountSource('Example.COM'),
    );
    expect(await main.getDesktopPostHogEmailDomain()).toBe('example.com');
    expect(events(recorded)).not.toContain('$set');
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    const set = recorded.captures.find((c) => c.event === '$set');
    expect(set?.properties).toMatchObject({
      email_domain: 'example.com',
      $set: { email_domain: 'example.com' },
    });
    expect(JSON.stringify(recorded.captures)).not.toContain('@');
  });

  it('the quit flush shuts the SDK down once without a flush call, and later suspends leave it shut', async () => {
    const { main, recorded } = await load();
    await main.initializePostHogMain(() => Promise.resolve(ANON));
    main.setDesktopPostHogCapturePolicy(ALL_ON);
    await main.flushDesktopInstrumentation();
    expect(recorded.flushes).toBe(0);
    expect(recorded.shutdowns).toBe(1);
    await main.suspendPostHogMain();
    await main.suspendPostHogMain();
    expect(recorded.shutdowns).toBe(1);
  });
});
