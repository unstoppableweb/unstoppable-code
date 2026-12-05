/**
 * CAN-8742: the controller side of web preview. A real controller
 * connection (`RemoteHostConnection`) offers web preview in its hello, a
 * real host session with the real tunnel dialer accepts it over the
 * in-memory relay, and the real preview proxy carries what a preview tab's
 * Chromium sends it (absolute-form `http://` requests and CONNECT) to real
 * HTTP and WebSocket servers in another process, as a developer's dev
 * server is. Electron's partition can't run under Jest, so the requests
 * here are the ones it sends: every one carries the proxy credential the
 * partition is warmed with.
 */
import { createHash } from 'node:crypto';
import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

jest.mock('../../observability', () => ({
  getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
    recordAppDiagnostic: (): void => undefined,
  }),
}));

import { RemoteHostConnection } from '../client/host-connection';
import {
  classifyPreviewDestination,
  parseAuthority,
  type PreviewDestinationDeps,
} from '../client/web-preview/destination';
import {
  PREVIEW_WARM_UP_URL,
  RemotePreviewProxy,
} from '../client/web-preview/preview-proxy';
import {
  allowPreviewMainFrame,
  allowPreviewRequest,
} from '../client/web-preview/request-origin';
import {
  RemoteWebPreviews,
  type WebPreviewConnection,
  type WebPreviewPartition,
  type WebPreviewProxy,
} from '../client/web-preview/web-previews';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { TunnelDialer } from '../host/tunnel-dialer';
import type { TunnelAddress } from '../host/tunnel-policy';
import { RemoteUploadStore } from '../host/uploads';
import { REMOTE_PROTOCOL_VERSION } from '../remote-protocol';
import type { SecureSession } from '../transport/session-manager';
import {
  ASSET_BYTES,
  HMR_SUBSCRIBE,
  HMR_UPDATE,
  NEXT_COOKIES,
  NEXT_PAGE,
  STREAM_GAP_MS,
  STREAM_PARTS,
  V6_PAGE,
  startDevServers,
  type DevServers,
} from './helpers/dev-servers';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, type TestDevice } from './session-pair';

jest.setTimeout(120_000);

const VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.0.0',
};

const uploadsDir = mkdtempSync(join(tmpdir(), 'can-8742-uploads-'));

/** Names the test resolver answers; everything else isn't found. */
const NAMES: Record<string, TunnelAddress[]> = {
  'public.example': [{ address: '93.184.216.34', family: 4 }],
  'sneaky.example': [{ address: '127.0.0.1', family: 4 }],
  'split.example': [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.7', family: 4 },
  ],
  'office.example': [{ address: '192.168.1.20', family: 4 }],
  // Its first address never answers; the second is the internet server.
  'multi.example': [
    { address: '198.51.100.7', family: 4 },
    { address: '93.184.216.34', family: 4 },
  ],
};

/** The public address of `multi.example` that never answers. */
const DEAD_ADDRESS = '198.51.100.7';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** `slow.example` answers only once a test releases it. */
const slowLookup = {
  asked: false,
  answer: deferred<TunnelAddress[]>(),
};

/**
 * While `gate` is set, the paired computer's opens wait for it, as a slow
 * host's dial does, or for the controller to cancel them; `signals` are
 * the opens' cancellation signals, in order.
 */
const slowOpen: { gate: Deferred<void> | null; signals: AbortSignal[] } = {
  gate: null,
  signals: [],
};

/** One interface on a public network, so on-network addresses are LAN. */
const INTERFACES = {
  en0: [
    {
      address: '203.0.113.5',
      netmask: '255.255.255.0',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: '203.0.113.5/24',
    },
  ],
};

const destinations: PreviewDestinationDeps = {
  lookup: (name) => {
    if (name === 'slow.example') {
      slowLookup.asked = true;
      return slowLookup.answer.promise;
    }
    const answers = NAMES[name];
    return answers
      ? Promise.resolve(answers)
      : Promise.reject(new Error('ENOTFOUND'));
  },
  interfaces: () => INTERFACES,
};

interface Rig {
  laptop: TestDevice;
  studio: TestDevice;
  connection: RemoteHostConnection;
  previews: RemoteWebPreviews;
  proxies: RemotePreviewProxy[];
  hosts: RemoteHostSession[];
  /** Consent and flag on the paired computer. */
  hostAllowed: { value: boolean };
  /** This computer's `canopy-remote-web-preview` flag. */
  flag: { value: boolean };
  /** Opens that reached the paired computer's dialer. */
  dialed: { count: number };
  /** Hosts given to `connectDirect`, in order. */
  direct: string[];
  closed: string[];
  hostId: string;
}

const rigs: Rig[] = [];
let dev: DevServers;
/** Stands in for an internet server; `connectDirect` dials it. */
let internet: Server;
let internetPort: number;
/** A port nothing listens on, standing in for an address that never answers. */
let deadPort: number;

beforeAll(async () => {
  dev = await startDevServers();
  internet = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`internet ${req.headers.host ?? ''} ${req.url ?? ''}`);
  });
  await new Promise<void>((resolve) =>
    internet.listen(0, '127.0.0.1', resolve),
  );
  internetPort = portOf(internet);
  deadPort = await freePort();
});

afterEach(async () => {
  slowOpen.gate?.resolve();
  slowOpen.gate = null;
  slowOpen.signals = [];
  for (const rig of rigs.splice(0)) {
    rig.connection.release();
    rig.previews.closeAll();
    for (const host of rig.hosts) host.close('closed');
    await Promise.all(rig.proxies.map((proxy) => proxy.close()));
  }
  await flushRelay();
});

afterAll(async () => {
  await dev.stop();
  await new Promise<void>((resolve) => internet.close(() => resolve()));
  await rm(uploadsDir, { recursive: true, force: true });
});

async function waitFor(
  condition: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function rig(
  options: { hostAllowed?: boolean; flag?: boolean } = {},
): Promise<Rig> {
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const hostAllowed = { value: options.hostAllowed ?? true };
  const flag = { value: options.flag ?? true };
  const dialed = { count: 0 };
  const hosts: RemoteHostSession[] = [];
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: (channel: string): Promise<unknown> =>
      Promise.resolve({ answered: channel }),
    post: (): void => undefined,
    onPush: (): (() => void) => (): void => undefined,
    onClosed: (): (() => void) => (): void => undefined,
    destroy: (): void => undefined,
  };
  // Each session the laptop opens gets its own host session, as the
  // service makes one per incoming control session.
  const serve = (responder: SecureSession): void => {
    const dialer = new TunnelDialer({
      kind: 'desktop',
      isAuthorized: (): boolean => true,
      allowed: (): boolean => hostAllowed.value,
    });
    hosts.push(
      new RemoteHostSession({
        session: responder,
        kind: 'desktop',
        attributedDeviceId: responder.peerDeviceId,
        createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
        mainWindowPushes: {
          subscribe: (): (() => void) => (): void => undefined,
        },
        uploads: new RemoteUploadStore(uploadsDir),
        readFile: (): Promise<never> =>
          Promise.reject(new Error('no reads in this test')),
        disposition: (): 'tunnel' => 'tunnel',
        isAuthorized: (): boolean => true,
        version: VERSION,
        hello: (): { name: string; platform: 'linux' } => ({
          name: 'Studio',
          platform: 'linux',
        }),
        onClose: (): void => dialer.close(),
        tunnelOpen: async (
          request,
          signal,
        ): ReturnType<TunnelDialer['open']> => {
          dialed.count += 1;
          const gate = slowOpen.gate;
          if (gate) {
            slowOpen.signals.push(signal);
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve());
              void gate.promise.then(resolve);
            });
          }
          return dialer.open(request, signal);
        },
        webPreview: { allowed: (): boolean => hostAllowed.value },
      }),
    );
  };
  const push = studio.incoming.push.bind(studio.incoming);
  studio.incoming.push = (...sessions: SecureSession[]): number => {
    for (const session of sessions) serve(session);
    return push(...sessions);
  };
  const proxies: RemotePreviewProxy[] = [];
  const direct: string[] = [];
  const closed: string[] = [];
  const hostId = studio.identity.deviceId;
  // Set below; the connection reports changes to it.
  let previews: RemoteWebPreviews | null = null;
  const connection = new RemoteHostConnection({
    version: VERSION,
    connect: (): Promise<SecureSession> =>
      laptop.manager.connect({
        peerDeviceId: hostId,
        purpose: 'control',
        pinnedPeerPublicKey: studio.identity.publicKey,
      }),
    onPush: (): void => undefined,
    onDialogOpen: (): Promise<never> => Promise.reject(new Error('no dialogs')),
    onAppAdvisorWindow: (): Promise<never> =>
      Promise.reject(new Error('no App Advisor')),
    onStatusChange: (): void => undefined,
    onReconnected: (): void => undefined,
    onSessionEnded: (reason): void => {
      if (reason === 'released') previews?.close(hostId);
    },
    webPreview: (): boolean => flag.value,
    onTunnelsChange: (): void => previews?.update(hostId),
    // Retries wait for the test, so it can see the gap between sessions.
    minRetryDelayMs: 60_000,
    maxRetryDelayMs: 60_000,
  });
  previews = new RemoteWebPreviews({
    connection: (deviceId): RemoteHostConnection | null =>
      deviceId === hostId ? connection : null,
    allowed: (): boolean => flag.value,
    startProxy: async (): Promise<RemotePreviewProxy> => {
      const proxy = await RemotePreviewProxy.start({
        hostName: () => connection.hostInfo?.name ?? 'the other computer',
        destinations,
        connectDirect: (address, port) => {
          direct.push(`${address.address}:${String(port)}`);
          return connect({
            host: '127.0.0.1',
            port: address.address === DEAD_ADDRESS ? deadPort : internetPort,
          });
        },
      });
      proxies.push(proxy);
      return proxy;
    },
    preparePartition: (deviceId): Promise<WebPreviewPartition> =>
      Promise.resolve({
        name: `canopy-browser-remote-${deviceId}`,
        close: (): Promise<void> => Promise.resolve(),
        retire: (): Promise<void> => Promise.resolve(),
      }),
  });
  previews.onClosed((deviceId) => closed.push(deviceId));
  connection.keepConnected();
  await waitFor(() => connection.status === 'connected', 'connected');
  const made: Rig = {
    laptop,
    studio,
    connection,
    previews,
    proxies,
    hosts,
    hostAllowed,
    flag,
    dialed,
    direct,
    closed,
    hostId,
  };
  rigs.push(made);
  return made;
}

/** The open preview's proxy and the credential its partition sends. */
async function openPreview(
  r: Rig,
): Promise<{ proxy: RemotePreviewProxy; auth: string }> {
  await r.previews.open(r.hostId);
  const proxy = r.proxies.at(-1);
  if (!proxy) throw new Error('No proxy.');
  const { username, password } = proxy.credentials;
  return {
    proxy,
    auth: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
  };
}

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** When each body chunk arrived, in milliseconds after the first. */
  chunkTimes: number[];
}

/** An absolute-form request through the proxy, as Chromium sends one. */
function viaProxy(
  proxy: RemotePreviewProxy,
  url: string,
  options: {
    auth?: string;
    method?: string;
    body?: string;
    /** Sends the body chunked, with no length, as a streamed upload is. */
    chunked?: boolean;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const sent = request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method: options.method ?? 'GET',
        path: url,
        agent: false,
        headers: {
          host: target.host,
          ...(options.auth ? { 'proxy-authorization': options.auth } : {}),
          'proxy-connection': 'keep-alive',
          ...(options.chunked ? { 'transfer-encoding': 'chunked' } : {}),
        },
      },
      (response) => {
        const parts: Buffer[] = [];
        const chunkTimes: number[] = [];
        let first = 0;
        response.on('data', (part: Buffer) => {
          if (parts.length === 0) first = Date.now();
          chunkTimes.push(Date.now() - first);
          parts.push(part);
        });
        response.once('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(parts),
            chunkTimes,
          }),
        );
        response.once('error', reject);
      },
    );
    sent.once('error', reject);
    if (options.chunked && options.body !== undefined) {
      sent.write(options.body);
      sent.end();
    } else sent.end(options.body);
  });
}

/** A CONNECT through the proxy: the tunnelled socket, or the refusal. */
function connectVia(
  proxy: RemotePreviewProxy,
  authority: string,
  auth?: string,
): Promise<{ status: number; socket: Socket | null }> {
  return new Promise((resolve, reject) => {
    const sent = request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      agent: false,
      headers: auth ? { 'proxy-authorization': auth } : {},
    });
    sent.once('connect', (response, socket: Socket) => {
      const status = response.statusCode ?? 0;
      if (status === 200) resolve({ status, socket });
      else {
        socket.destroy();
        resolve({ status, socket: null });
      }
    });
    sent.once('response', (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0, socket: null });
    });
    sent.once('error', reject);
    sent.end();
  });
}

/** A WebSocket over a CONNECT tunnel, as Chromium opens ws:// and HMR. */
async function webSocketVia(
  proxy: RemotePreviewProxy,
  auth: string,
  host: string,
  port: number,
): Promise<WebSocket> {
  const tunnel = await connectVia(proxy, `${host}:${String(port)}`, auth);
  const socket = tunnel.socket;
  if (!socket) throw new Error(`CONNECT answered ${String(tunnel.status)}.`);
  const ws = new WebSocket(`ws://${host}:${String(port)}/ws`, {
    createConnection: (): Socket => socket,
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return ws;
}

function nextMessage(
  ws: WebSocket,
): Promise<{ data: Buffer; binary: boolean }> {
  return new Promise((resolve) =>
    ws.once('message', (data: Buffer, binary: boolean) =>
      resolve({ data: Buffer.from(data), binary }),
    ),
  );
}

describe('controller preview proxy (CAN-8742)', () => {
  it('offers web preview only with the flag on, and carries streams only when the host accepts', async () => {
    const off = await rig({ flag: false });
    expect(off.connection.hostInfo?.features?.webPreview).toBeUndefined();
    expect(off.connection.tunnels).toBeNull();
    expect(off.previews.available(off.hostId)).toBe(false);
    await expect(off.previews.open(off.hostId)).rejects.toThrow(
      "isn't offering web preview",
    );

    const refused = await rig({ hostAllowed: false });
    expect(refused.connection.hostInfo?.features?.webPreview).toBeUndefined();
    expect(refused.connection.tunnels).toBeNull();
    await expect(refused.previews.open(refused.hostId)).rejects.toThrow(
      "isn't offering web preview",
    );
    expect(refused.proxies).toHaveLength(0);

    const on = await rig();
    expect(on.connection.hostInfo?.features?.webPreview).toMatchObject({
      version: 1,
      lan: false,
    });
    expect(on.connection.tunnels).not.toBeNull();
    expect(on.previews.available(on.hostId)).toBe(true);
    // One proxy, however many tabs ask at once.
    const names = await Promise.all([
      on.previews.open(on.hostId),
      on.previews.open(on.hostId),
    ]);
    expect(names).toEqual([
      `canopy-browser-remote-${on.hostId}`,
      `canopy-browser-remote-${on.hostId}`,
    ]);
    expect(on.proxies).toHaveLength(1);
  });

  it('answers only requests and CONNECTs that carry its credential', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const url = `http://localhost:${String(dev.port)}/next`;

    const missing = await viaProxy(proxy, url);
    expect(missing.status).toBe(407);
    expect(missing.headers['proxy-authenticate']).toMatch(/^Basic realm=/);
    const wrong = await viaProxy(proxy, url, {
      auth: `Basic ${Buffer.from('preview:guess').toString('base64')}`,
    });
    expect(wrong.status).toBe(407);
    expect(
      (await connectVia(proxy, `localhost:${String(dev.port)}`)).status,
    ).toBe(407);
    expect(r.dialed.count).toBe(0);

    // The warm-up URL is answered by the proxy itself, after the challenge.
    expect((await viaProxy(proxy, PREVIEW_WARM_UP_URL)).status).toBe(407);
    expect((await viaProxy(proxy, PREVIEW_WARM_UP_URL, { auth })).status).toBe(
      204,
    );
    expect(r.dialed.count).toBe(0);
    expect(r.direct).toEqual([]);
  });

  it("carries plain http to the paired computer's localhost byte for byte", async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const base = `http://localhost:${String(dev.port)}`;

    const next = await viaProxy(proxy, `${base}/next`, { auth });
    expect(next.status).toBe(200);
    expect(next.body.toString()).toBe(NEXT_PAGE);
    expect(next.headers['set-cookie']).toEqual(NEXT_COOKIES);

    // Redirects pass through unchanged, still naming localhost.
    const redirect = await viaProxy(proxy, `${base}/redirect`, { auth });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe(`${base}/next`);

    // A chunked body streams as the server writes it.
    const stream = await viaProxy(proxy, `${base}/stream`, { auth });
    expect(stream.body.toString()).toBe(STREAM_PARTS.join(''));
    expect(stream.chunkTimes.at(-1)).toBeGreaterThanOrEqual(
      (STREAM_PARTS.length - 1) * STREAM_GAP_MS * 0.8,
    );

    const asset = await viaProxy(proxy, `${base}/asset`, { auth });
    expect(asset.body.byteLength).toBe(ASSET_BYTES);
    expect(createHash('sha256').update(asset.body).digest('hex')).toBe(
      dev.assetSha256,
    );

    // 0.0.0.0, which dev servers print, means the paired computer too.
    const unspecified = await viaProxy(
      proxy,
      `http://0.0.0.0:${String(dev.port)}/next`,
      { auth },
    );
    expect(unspecified.body.toString()).toBe(NEXT_PAGE);
    const subdomain = await viaProxy(
      proxy,
      `http://app.localhost:${String(dev.port)}/next`,
      { auth },
    );
    expect(subdomain.body.toString()).toBe(NEXT_PAGE);
    if (dev.v6Port !== null) {
      const v6 = await viaProxy(proxy, `http://[::1]:${String(dev.v6Port)}/`, {
        auth,
      });
      expect(v6.body.toString()).toBe(V6_PAGE);
    }
    expect(r.dialed.count).toBeGreaterThanOrEqual(1);
    expect(r.direct).toEqual([]);
  });

  it('carries WebSockets over CONNECT, including a hot update the server pushes', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const ws = await webSocketVia(proxy, auth, 'localhost', dev.port);
    const text = nextMessage(ws);
    ws.send('hello');
    expect((await text).data.toString()).toBe('hello');
    const binary = nextMessage(ws);
    ws.send(Buffer.from([0, 1, 2, 250]));
    const echoed = await binary;
    expect(echoed.binary).toBe(true);
    expect([...echoed.data]).toEqual([0, 1, 2, 250]);

    // A dev server pushes a hot update to a client that subscribed.
    const subscribed = nextMessage(ws);
    ws.send(HMR_SUBSCRIBE);
    await subscribed;
    const update = nextMessage(ws);
    const posted = await viaProxy(
      proxy,
      `http://localhost:${String(dev.port)}/hmr-update`,
      { auth, method: 'POST', body: 'x' },
    );
    expect(posted.body.toString()).toBe('1');
    expect((await update).data.toString()).toBe(HMR_UPDATE);
    ws.close();
  });

  it('sends public addresses directly and refuses everything else', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const before = r.dialed.count;

    const publicName = await viaProxy(proxy, 'http://public.example/page?q=1', {
      auth,
    });
    expect(publicName.body.toString()).toBe(
      'internet public.example /page?q=1',
    );
    const publicLiteral = await viaProxy(proxy, 'http://93.184.216.34:8080/', {
      auth,
    });
    expect(publicLiteral.status).toBe(200);
    expect(r.direct).toEqual(['93.184.216.34:80', '93.184.216.34:8080']);

    const refusals: Array<[string, string]> = [
      ['http://192.168.1.10/', 'local network'],
      ['http://office.example/', 'local network'],
      ['http://printer.local/', 'local network'],
      ['http://intranet/', 'local network'],
      ['http://203.0.113.9/', 'local network'],
      ['http://169.254.169.254/latest/meta-data/', "can't open this address"],
      ['http://[fe80::1]/', "can't open this address"],
      ['http://sneaky.example:3000/', "can't open this address"],
      ['http://split.example/', 'local network'],
      ['http://missing.example/', "couldn't be found"],
    ];
    for (const [url, text] of refusals) {
      const answer = await viaProxy(proxy, url, { auth });
      expect([url, answer.status]).toEqual([url, 502]);
      expect(answer.body.toString()).toContain(text);
    }
    expect((await connectVia(proxy, '192.168.1.10:443', auth)).status).toBe(
      403,
    );
    expect((await connectVia(proxy, 'sneaky.example:443', auth)).status).toBe(
      403,
    );
    expect((await connectVia(proxy, 'nonsense', auth)).status).toBe(400);
    expect(r.dialed.count).toBe(before);
    // Only checked addresses are dialed: a name with one private answer is
    // refused outright, its public answer included.
    expect(r.direct).toEqual(['93.184.216.34:80', '93.184.216.34:8080']);
  });

  it('tries each checked address of a public name in turn', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const page = await viaProxy(proxy, 'http://multi.example/x', { auth });
    expect(page.body.toString()).toBe('internet multi.example /x');
    expect(r.direct).toEqual([`${DEAD_ADDRESS}:80`, '93.184.216.34:80']);
    const tunnel = await connectVia(proxy, 'multi.example:443', auth);
    expect(tunnel.status).toBe(200);
    tunnel.socket?.destroy();
    expect(r.direct.slice(2)).toEqual([
      `${DEAD_ADDRESS}:443`,
      '93.184.216.34:443',
    ]);
  });

  it('dials nothing for a client that left while its destination was looked up', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    slowLookup.asked = false;
    slowLookup.answer = deferred<TunnelAddress[]>();
    const plain = request({
      host: '127.0.0.1',
      port: proxy.port,
      path: 'http://slow.example/',
      agent: false,
      headers: { host: 'slow.example', 'proxy-authorization': auth },
    });
    plain.on('error', () => undefined);
    plain.end();
    await waitFor(() => slowLookup.asked, 'plain lookup');
    plain.destroy();
    slowLookup.asked = false;
    const tunnel = request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: 'slow.example:443',
      agent: false,
      headers: { 'proxy-authorization': auth },
    });
    tunnel.on('error', () => undefined);
    tunnel.end();
    await waitFor(() => slowLookup.asked, 'CONNECT lookup');
    tunnel.destroy();
    // Both clients are gone before the answer arrives.
    await new Promise((resolve) => setTimeout(resolve, 50));
    slowLookup.answer.resolve([{ address: '93.184.216.34', family: 4 }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.direct).toEqual([]);
  });

  it("cancels the paired computer's open as soon as a CONNECT or upgrade client leaves", async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const gate = deferred<void>();
    slowOpen.gate = gate;
    const tunnel = request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: `localhost:${String(dev.port)}`,
      agent: false,
      headers: { 'proxy-authorization': auth },
    });
    tunnel.on('error', () => undefined);
    tunnel.end();
    const upgrade = request({
      host: '127.0.0.1',
      port: proxy.port,
      path: `http://localhost:${String(dev.port)}/ws`,
      agent: false,
      headers: {
        host: `localhost:${String(dev.port)}`,
        'proxy-authorization': auth,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    upgrade.on('error', () => undefined);
    upgrade.end();
    await waitFor(() => slowOpen.signals.length === 2, 'both opens asked');
    tunnel.destroy();
    upgrade.destroy();
    // The host frees both places now, not when its dial gives up.
    await waitFor(
      () => slowOpen.signals.every((signal) => signal.aborted),
      'both opens cancelled',
      2_000,
    );
    gate.resolve();
    slowOpen.gate = null;
    const page = await viaProxy(
      proxy,
      `http://localhost:${String(dev.port)}/next`,
      {
        auth,
      },
    );
    expect(page.body.toString()).toBe(NEXT_PAGE);
  });

  it('frames a chunked body for every method, DELETE and OPTIONS included', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    for (const method of ['DELETE', 'OPTIONS', 'POST']) {
      const echoed = await viaProxy(
        proxy,
        `http://localhost:${String(dev.port)}/echo`,
        { auth, method, body: 'a streamed body', chunked: true },
      );
      expect(echoed.body.toString()).toBe(`${method} a streamed body`);
    }
  });

  it('never hands out the partition of a preview that closed while it was made', async () => {
    const proxyReady = deferred<WebPreviewProxy>();
    let proxyClosed = false;
    const previews = new RemoteWebPreviews({
      connection: (): WebPreviewConnection => ({
        tunnels: {
          openStream: (): never => {
            throw new Error('No streams in this case.');
          },
        },
        hasOpenSession: true,
        ended: false,
      }),
      allowed: (): boolean => true,
      startProxy: (): Promise<WebPreviewProxy> => proxyReady.promise,
      preparePartition: (deviceId): Promise<WebPreviewPartition> =>
        Promise.resolve({
          name: `canopy-browser-remote-${deviceId}`,
          close: (): Promise<void> => Promise.resolve(),
          retire: (): Promise<void> => Promise.resolve(),
        }),
    });
    const first = previews.open('studio');
    const second = previews.open('studio');
    previews.close('studio');
    proxyReady.resolve({
      proxyRules: 'http://127.0.0.1:1',
      credentials: { username: 'preview', password: 'x' },
      setTunnels: (): void => undefined,
      close: (): Promise<void> => {
        proxyClosed = true;
        return Promise.resolve();
      },
    });
    await expect(first).rejects.toThrow("isn't offering web preview");
    await expect(second).rejects.toThrow("isn't offering web preview");
    expect(proxyClosed).toBe(true);
  });

  it("names the paired computer and the port when it can't open a stream", async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    // Not a port `freePort()` just released: until the dial, any process on
    // the runner (another Jest worker, the dev servers' `::1` listener) may
    // bind that number, on either loopback family `localhost` dials. The
    // host then connects and its owner check refuses it as `policy`. Port 1
    // is outside every ephemeral range, so neither `listen(0)` nor a dial's
    // own source port lands on it, and nothing listens there.
    const closedPort = 1;
    const nothing = await viaProxy(
      proxy,
      `http://localhost:${String(closedPort)}/`,
      { auth },
    );
    expect(nothing.status).toBe(502);
    expect(nothing.body.toString()).toContain(
      `Nothing is listening on port ${String(closedPort)} on Studio.`,
    );
    expect(
      (await connectVia(proxy, `localhost:${String(closedPort)}`, auth)).status,
    ).toBe(502);
    // The proxy's own port is Canopy's: the host refuses it.
    const own = await viaProxy(
      proxy,
      `http://127.0.0.1:${String(proxy.port)}/`,
      { auth },
    );
    expect(own.status).toBe(502);
  });

  it('keeps the preview across a dropped session and closes it when the host stops offering it', async () => {
    const r = await rig();
    const { proxy, auth } = await openPreview(r);
    const url = `http://localhost:${String(dev.port)}/next`;
    expect((await viaProxy(proxy, url, { auth })).body.toString()).toBe(
      NEXT_PAGE,
    );

    // The session ends without resume; the connection waits to retry.
    r.hosts.at(-1)?.endWithoutResume();
    await waitFor(() => !r.connection.hasOpenSession, 'session closed');
    expect(r.closed).toEqual([]);
    const gap = await viaProxy(proxy, url, { auth });
    expect(gap.status).toBe(502);
    expect(gap.body.toString()).toContain(
      "This computer isn't connected to Studio right now.",
    );
    // A new tab isn't made on the open preview while no session carries it.
    await expect(r.previews.open(r.hostId)).rejects.toThrow(
      "isn't offering web preview",
    );

    // The next session negotiates preview again and carries it.
    r.connection.retryNow();
    await waitFor(() => r.connection.tunnels !== null, 'tunnels again');
    expect((await viaProxy(proxy, url, { auth })).body.toString()).toBe(
      NEXT_PAGE,
    );
    await expect(r.previews.open(r.hostId)).resolves.toBe(
      `canopy-browser-remote-${r.hostId}`,
    );
    expect(r.proxies).toHaveLength(1);

    // The paired computer turns preview off and ends the session; the next
    // hello has no preview, so the preview closes and its proxy stops.
    r.hostAllowed.value = false;
    r.hosts.at(-1)?.endWithoutResume();
    await waitFor(() => !r.connection.hasOpenSession, 'session closed');
    r.connection.retryNow();
    await waitFor(() => r.closed.length === 1, 'preview closed');
    expect(r.closed).toEqual([r.hostId]);
    expect(r.connection.hasOpenSession).toBe(true);
    expect(r.previews.available(r.hostId)).toBe(false);
    await expect(viaProxy(proxy, url, { auth })).rejects.toThrow(
      /ECONNREFUSED|ECONNRESET/,
    );
  });

  it('closes the preview when the flag turns off or the connection is released', async () => {
    const flagged = await rig();
    await openPreview(flagged);
    flagged.flag.value = false;
    flagged.previews.updateAll();
    expect(flagged.closed).toEqual([flagged.hostId]);

    const released = await rig();
    const { proxy, auth } = await openPreview(released);
    released.connection.release();
    expect(released.closed).toEqual([released.hostId]);
    await expect(
      viaProxy(proxy, `http://localhost:${String(dev.port)}/next`, { auth }),
    ).rejects.toThrow(/ECONNREFUSED|ECONNRESET/);
  });

  it('lets only loopback pages and browser-started loads reach the paired computer', () => {
    const local = 'http://localhost:5173/';
    // Browser-started (no initiator) and loopback pages may.
    expect(allowPreviewRequest({ url: local })).toBe(true);
    expect(
      allowPreviewRequest({
        url: 'ws://localhost:5173/hmr',
        initiatorOrigin: 'http://localhost:5173',
      }),
    ).toBe(true);
    expect(
      allowPreviewRequest({
        url: 'http://127.0.0.1:3000/api',
        initiatorOrigin: 'http://app.localhost:5173',
      }),
    ).toBe(true);
    expect(
      allowPreviewRequest({
        url: 'http://[::1]:3000/',
        initiatorOrigin: 'https://localhost:8443',
      }),
    ).toBe(true);
    // Public, opaque and other origins may not.
    for (const initiatorOrigin of [
      'https://example.com',
      'null',
      'http://192.168.1.10',
      'chrome-extension://abc',
    ]) {
      expect(allowPreviewRequest({ url: local, initiatorOrigin })).toBe(false);
      expect(
        allowPreviewRequest({ url: 'http://0.0.0.0:3000/', initiatorOrigin }),
      ).toBe(false);
    }
    // Anything else is the proxy's to decide.
    expect(
      allowPreviewRequest({
        url: 'https://cdn.example/x.js',
        initiatorOrigin: 'http://localhost:5173',
      }),
    ).toBe(true);
    // No files, no other schemes.
    expect(allowPreviewRequest({ url: 'file:///etc/passwd' })).toBe(false);
    expect(allowPreviewRequest({ url: 'chrome://settings' })).toBe(false);
    expect(allowPreviewRequest({ url: 'about:blank' })).toBe(true);
    expect(allowPreviewRequest({ url: 'not a url' })).toBe(false);
  });

  it("keeps a preview tab's page on the paired computer's local servers, at every hop", () => {
    // A main frame, typed or redirected, is only ever one of the paired
    // computer's local servers (CAN-8762): no public page sits in the tab,
    // so none can send it to that computer's loopback.
    for (const url of [
      'http://localhost:5173/',
      'https://127.0.0.1:8443/app',
      'http://[::1]:3000/',
      'http://app.localhost:3000/next',
    ]) {
      expect([url, allowPreviewMainFrame(url)]).toEqual([url, true]);
      expect([
        url,
        allowPreviewRequest({ url, resourceType: 'mainFrame' }),
      ]).toEqual([url, true]);
    }
    for (const url of [
      'https://example.com/',
      'http://example.com/redirect?to=http%3A%2F%2Flocalhost%3A3000%2F',
      'http://192.168.1.10:3000/',
      'http://localhost.example.com/',
      'data:text/html,<p>hi</p>',
      'file:///etc/passwd',
    ]) {
      expect([url, allowPreviewMainFrame(url)]).toEqual([url, false]);
      expect([
        url,
        allowPreviewRequest({ url, resourceType: 'mainFrame' }),
      ]).toEqual([url, false]);
    }
    // The page's own rule still applies: a main frame on the paired
    // computer's loopback needs a loopback initiator or none, so a public
    // frame can't send the tab there.
    expect(
      allowPreviewRequest({
        url: 'http://localhost:3000/admin',
        initiatorOrigin: 'https://embed.example',
        resourceType: 'mainFrame',
      }),
    ).toBe(false);
    expect(
      allowPreviewRequest({
        url: 'http://localhost:3000/admin',
        initiatorOrigin: 'http://localhost:5173',
        resourceType: 'mainFrame',
      }),
    ).toBe(true);
    // A public frame can't send itself or another frame there either.
    for (const initiatorOrigin of ['https://embed.example', 'null'])
      expect(
        allowPreviewRequest({
          url: 'http://localhost:3000/admin',
          initiatorOrigin,
          resourceType: 'subFrame',
        }),
      ).toBe(false);
    // A dev page's own public subresources and frames keep today's rules.
    expect(
      allowPreviewRequest({
        url: 'https://cdn.example/x.js',
        initiatorOrigin: 'http://localhost:5173',
        resourceType: 'script',
      }),
    ).toBe(true);
    expect(
      allowPreviewRequest({
        url: 'https://embed.example/',
        initiatorOrigin: 'http://localhost:5173',
        resourceType: 'subFrame',
      }),
    ).toBe(true);
  });

  it('classifies destinations from the name or literal and one lookup', async () => {
    const cases: Array<[string, string]> = [
      ['localhost', 'tunnel localhost'],
      ['LOCALHOST.', 'tunnel localhost'],
      ['vite.app.localhost', 'tunnel vite.app.localhost'],
      ['127.0.0.2', 'tunnel 127.0.0.2'],
      ['[::1]', 'tunnel ::1'],
      ['0.0.0.0', 'tunnel 127.0.0.1'],
      ['[::]', 'tunnel ::1'],
      ['0.0.0.1', 'refuse not-allowed'],
      ['[::ffff:127.0.0.1]', 'refuse not-allowed'],
      ['10.1.2.3', 'refuse local-network'],
      ['[fd00::1]', 'refuse local-network'],
      ['224.0.0.1', 'refuse not-allowed'],
      ['public.example', 'direct 93.184.216.34'],
      ['public.example.', 'direct 93.184.216.34'],
    ];
    for (const [host, expected] of cases) {
      const destination = await classifyPreviewDestination(
        host,
        80,
        destinations,
      );
      const summary =
        destination.kind === 'tunnel'
          ? `tunnel ${destination.host}`
          : destination.kind === 'direct'
            ? `direct ${destination.addresses.map((a) => a.address).join(',')}`
            : `refuse ${destination.reason}`;
      expect([host, summary]).toEqual([host, expected]);
    }
    expect(parseAuthority('localhost:5173')).toEqual({
      host: 'localhost',
      port: 5173,
    });
    expect(parseAuthority('[::1]:443')).toEqual({ host: '[::1]', port: 443 });
    expect(parseAuthority('localhost:0')).toBeNull();
    expect(parseAuthority('localhost:70000')).toBeNull();
    expect(parseAuthority('localhost')).toBeNull();
  });
});

function portOf(server: Server): number {
  const address: string | AddressInfo | null = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Not listening on a port.');
  return address.port;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = portOf(server);
      server.close(() => resolve(port));
    });
  });
}
