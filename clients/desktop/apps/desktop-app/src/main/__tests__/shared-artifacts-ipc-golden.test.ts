/**
 * Golden (CAN-8018): admission for the `shared-artifacts:*` IPC channels, the
 * desktop's client of the hosted shared artifact service. Every channel
 * serves only this computer's main and Orchestrator window pages, answers
 * the gate's `capability_unavailable`
 * when the flag is off or nobody is signed in, refuses invalid input before
 * any hosted call, and is never tunneled for Remote Control. Results cross as
 * `{ ok, value } | { ok: false, kind, code? }`, never as server text.
 */
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type * as HostedClientModule from '../shared-artifacts/hosted-client';

type Handler = (event: unknown, input?: unknown) => Promise<unknown>;

const mockHandlers = new Map<string, Handler>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    mockHandlers.set(channel, handler);
  },
}));

let mockGateOpen = true;
jest.mock('../shared-artifacts/gate', () => {
  const { sharedArtifactFailure } = jest.requireActual<
    typeof HostedClientModule
  >('../shared-artifacts/hosted-client');
  return {
    requireSharedArtifactAccount: (): Promise<unknown> =>
      mockGateOpen
        ? Promise.resolve({
            accountId: 'account-1',
            credentials: { baseUrl: 'https://app.example.test' },
          })
        : Promise.reject(sharedArtifactFailure('capability_unavailable')),
  };
});

const mockHostedCalls: { method: string; params: unknown }[] = [];
jest.mock('../shared-artifacts/hosted-client', () => {
  const actual = jest.requireActual<typeof HostedClientModule>(
    '../shared-artifacts/hosted-client',
  );
  const record =
    (method: string, result: unknown) =>
    (params: unknown): Promise<unknown> => {
      mockHostedCalls.push({ method, params });
      return Promise.resolve(result);
    };
  return {
    ...actual,
    createSharedArtifactHostedClient: (): unknown => ({
      get: record('get', { artifact: { id: 'artifact' } }),
      readPoster: record('readPoster', {
        mediaType: 'image/png',
        bytes: new Uint8Array([0x89, 0x50]),
      }),
      list: record('list', { artifacts: [], nextCursor: null }),
      updateAudience: record('updateAudience', { id: 'artifact' }),
      setPublic: record('setPublic', { id: 'artifact' }),
      unshare: record('unshare', { unshared: true }),
      takedown: record('takedown', { id: 'artifact' }),
    }),
  };
});

const mockForgotten: { accountId: string; artifactId: string }[] = [];
const FILE_SOURCE_FOUND = {
  source: {
    type: 'workspaceFile',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    fileRootLocalId: 'repo',
    relativePath: 'report.md',
  },
};
let mockFoundSource: unknown = FILE_SOURCE_FOUND;
const mockPublisherCalls: { method: string; input: unknown }[] = [];
jest.mock('../shared-artifacts/publish', () => ({
  MAX_SHARED_ARTIFACT_UI_KEY_LENGTH: 256,
  createSharedArtifactPublisher: (): unknown => ({
    create: (input: { readonly title?: string }): Promise<unknown> => {
      mockPublisherCalls.push({ method: 'create', input });
      // A site folder refusal (CAN-8079), with a valid page or a bad one.
      if (
        input.title === 'refused site' ||
        input.title === 'refused bad page'
      ) {
        const { sharedArtifactSiteRefusal } = jest.requireActual<
          typeof HostedClientModule
        >('../shared-artifacts/hosted-client');
        return Promise.reject(
          sharedArtifactSiteRefusal(
            'moduleImport',
            input.title === 'refused site' ? 'docs/a.html' : '../x.html',
          ),
        );
      }
      return Promise.resolve({ id: 'artifact' });
    },
    revise: (input: unknown): Promise<unknown> => {
      mockPublisherCalls.push({ method: 'revise', input });
      return Promise.resolve({ id: 'artifact' });
    },
    findBySource: (input: unknown): Promise<unknown> => {
      mockPublisherCalls.push({ method: 'findBySource', input });
      if (mockFindBySourceFailures > 0) {
        mockFindBySourceFailures -= 1;
        return Promise.reject(new Error('source index unavailable'));
      }
      return Promise.resolve(mockFoundArtifact);
    },
    findSource: (input: unknown): Promise<unknown> => {
      mockPublisherCalls.push({ method: 'findSource', input });
      return Promise.resolve(mockFoundSource);
    },
    forgetArtifact: (accountId: string, artifactId: string): Promise<void> => {
      mockForgotten.push({ accountId, artifactId });
      return Promise.resolve();
    },
  }),
}));

const mockPageTitleReads: unknown[] = [];
// What find-by-source answers; an agent share's outcome reads it (CAN-8230).
let mockFoundArtifact: unknown = null;
// How many find-by-source reads fail before one answers (CAN-8241).
let mockFindBySourceFailures = 0;
const mockDelivered: unknown[] = [];
jest.mock('../services/watcher-chat-delivery', () => ({
  deliverGeneratedWatcherMessageToChat: (message: unknown): Promise<string> => {
    mockDelivered.push(message);
    return Promise.resolve('submitted');
  },
}));
jest.mock('../shared-artifacts/worker-sources', () => ({
  readSharedArtifactPageTitle: (source: unknown): Promise<string | null> => {
    mockPageTitleReads.push(source);
    return Promise.resolve('Masa Motor | Tacos worth chasing');
  },
}));

import { registerSharedArtifactsHandlers } from '../ipc/shared-artifacts';
import { resolveTrustedRelaySurface } from '../canopy-runtime/renderer-relay/trusted-surface';
import { getAgentShareRegistry } from '../shared-artifacts/agent-shares';

const ARTIFACT_ID = '0b6f4a8e-3c1d-4e5f-9a7b-1c2d3e4f5a6b';
const TEAM_ID = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const KEY = 'ui-key-1';
const VISUAL_SOURCE = {
  type: 'chatVisual',
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
  messageId: 'message-1',
  toolUseId: 'tool-use-1',
};

const MAIN = { sender: 'main' };
const ADVISOR = { sender: 'app-advisor' };
// A surface the relay resolver trusts but this module's list doesn't name.
const POP_OUT = { sender: 'pop-out' };

interface FakeFrame {
  readonly url: string;
  readonly detached: boolean;
  isDestroyed: () => boolean;
}
interface FakeWebContents {
  readonly id: number;
  readonly mainFrame: FakeFrame;
  getURL: () => string;
  isDestroyed: () => boolean;
}
interface FakeWindow {
  readonly window: {
    isDestroyed: () => boolean;
    readonly webContents: FakeWebContents;
  };
  readonly event: {
    readonly sender: FakeWebContents;
    readonly senderFrame: FakeFrame;
  };
  readonly childFrameEvent: {
    readonly sender: FakeWebContents;
    readonly senderFrame: FakeFrame;
  };
}

/** A window whose sender and frames the real trusted-surface resolver reads. */
function fakeWindow(id: number, url: string): FakeWindow {
  const mainFrame = { url, detached: false, isDestroyed: (): boolean => false };
  const webContents = {
    id,
    mainFrame,
    getURL: (): string => url,
    isDestroyed: (): boolean => false,
  };
  return {
    window: { isDestroyed: (): boolean => false, webContents },
    event: { sender: webContents, senderFrame: mainFrame },
    childFrameEvent: {
      sender: webContents,
      senderFrame: { url, detached: false, isDestroyed: (): boolean => false },
    },
  };
}
const MAIN_PAGE = 'file:///app/renderer/index.html';
const ADVISOR_PAGE = 'file:///app/renderer/app-advisor.html';
const MAIN_WINDOW = fakeWindow(1, MAIN_PAGE);
const ADVISOR_WINDOW = fakeWindow(2, ADVISOR_PAGE);
// A Remote Control window shows the same page but isn't an app window.
const REMOTE_WINDOW = fakeWindow(3, MAIN_PAGE);

/** A valid input for each channel, keyed by its IPC_CHANNELS name. */
const VALID_INPUTS = {
  sharedArtifactsGet: ARTIFACT_ID,
  sharedArtifactsReadPoster: ARTIFACT_ID,
  sharedArtifactsList: { view: 'mine' },
  sharedArtifactsCreate: {
    source: VISUAL_SOURCE,
    title: 'Quarterly chart',
    audience: { scope: 'team', teamId: TEAM_ID },
    idempotencyKey: KEY,
  },
  sharedArtifactsRevise: {
    artifactId: ARTIFACT_ID,
    source: VISUAL_SOURCE,
    idempotencyKey: KEY,
  },
  sharedArtifactsFindBySource: VISUAL_SOURCE,
  sharedArtifactsPageTitle: VISUAL_SOURCE,
  sharedArtifactsAgentShareSettled: {
    agentShareId: '3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
  },
  sharedArtifactsFindSource: ARTIFACT_ID,
  sharedArtifactsUpdateAudience: {
    artifactId: ARTIFACT_ID,
    audience: { scope: 'team', teamId: TEAM_ID },
    idempotencyKey: KEY,
  },
  sharedArtifactsSetPublic: {
    artifactId: ARTIFACT_ID,
    public: true,
    idempotencyKey: KEY,
  },
  sharedArtifactsUnshare: { artifactId: ARTIFACT_ID, idempotencyKey: KEY },
  sharedArtifactsTakedown: {
    artifactId: ARTIFACT_ID,
    action: { type: 'take_down', reason: 'spam' },
    idempotencyKey: KEY,
  },
} as const;
const CHANNEL_NAMES = Object.keys(
  VALID_INPUTS,
) as (keyof typeof VALID_INPUTS)[];

function handler(name: keyof typeof VALID_INPUTS): Handler {
  const registered = mockHandlers.get(IPC_CHANNELS[name]);
  if (!registered) throw new Error(`No handler for ${IPC_CHANNELS[name]}`);
  return registered;
}

beforeAll(() => {
  // Senders stand in for Electron events: the main window, the Orchestrator
  // window, a surface the resolver trusts but this module doesn't, or
  // anything the relay can't resolve. Events that carry a frame go through
  // the real trusted-surface resolver.
  registerSharedArtifactsHandlers((event) => {
    if (Object.is(event, MAIN))
      return { surface: 'main', caller: { kind: 'host' } } as never;
    if (Object.is(event, ADVISOR))
      return { surface: 'app-advisor', caller: { kind: 'host' } } as never;
    if (Object.is(event, POP_OUT))
      return { surface: 'pop-out', caller: { kind: 'host' } } as never;
    if (typeof event === 'object' && event !== null && 'senderFrame' in event)
      return resolveTrustedRelaySurface(
        event,
        [
          { surface: 'main', window: MAIN_WINDOW.window, url: MAIN_PAGE },
          {
            surface: 'app-advisor',
            window: ADVISOR_WINDOW.window,
            url: ADVISOR_PAGE,
          },
        ] as never,
        [],
      );
    throw new Error('Unknown sender');
  });
});

beforeEach(() => {
  mockGateOpen = true;
  mockHostedCalls.length = 0;
  mockPublisherCalls.length = 0;
  mockForgotten.length = 0;
  mockPageTitleReads.length = 0;
  mockFoundArtifact = null;
  mockFoundSource = FILE_SOURCE_FOUND;
  mockFindBySourceFailures = 0;
  mockDelivered.length = 0;
});

describe('shared-artifacts IPC admission', () => {
  it('registers exactly the thirteen channels, none tunneled for Remote Control', () => {
    expect(
      [...mockHandlers.keys()].filter((channel) =>
        channel.startsWith('shared-artifacts:'),
      ),
    ).toEqual([
      'shared-artifacts:get',
      'shared-artifacts:read-poster',
      'shared-artifacts:list',
      'shared-artifacts:create',
      'shared-artifacts:revise',
      'shared-artifacts:find-by-source',
      'shared-artifacts:find-source',
      'shared-artifacts:page-title',
      'shared-artifacts:agent-share-settled',
      'shared-artifacts:update-audience',
      'shared-artifacts:set-public',
      'shared-artifacts:unshare',
      'shared-artifacts:takedown',
    ]);
    expect(CHANNEL_NAMES.map((name) => IPC_CHANNELS[name])).toEqual([
      IPC_CHANNELS.sharedArtifactsGet,
      IPC_CHANNELS.sharedArtifactsReadPoster,
      IPC_CHANNELS.sharedArtifactsList,
      IPC_CHANNELS.sharedArtifactsCreate,
      IPC_CHANNELS.sharedArtifactsRevise,
      IPC_CHANNELS.sharedArtifactsFindBySource,
      IPC_CHANNELS.sharedArtifactsPageTitle,
      IPC_CHANNELS.sharedArtifactsAgentShareSettled,
      IPC_CHANNELS.sharedArtifactsFindSource,
      IPC_CHANNELS.sharedArtifactsUpdateAudience,
      IPC_CHANNELS.sharedArtifactsSetPublic,
      IPC_CHANNELS.sharedArtifactsUnshare,
      IPC_CHANNELS.sharedArtifactsTakedown,
    ]);
    for (const name of CHANNEL_NAMES)
      expect(IPC_REMOTE_DISPOSITIONS[name]).toBe('blocked');
  });

  it('refuses every channel from a sender that is not an app window before the gate', async () => {
    // Anything the resolver can't place, a surface it trusts that this
    // module doesn't name, a child frame of the main window, and a Remote
    // Control window showing the same page.
    const refused = [
      { sender: 'unknown' },
      POP_OUT,
      MAIN_WINDOW.childFrameEvent,
      REMOTE_WINDOW.event,
    ];
    for (const name of CHANNEL_NAMES)
      for (const event of refused)
        await expect(handler(name)(event, VALID_INPUTS[name])).resolves.toEqual(
          { ok: false, kind: 'permission_denied' },
        );
    expect(mockHostedCalls).toEqual([]);
    expect(mockPublisherCalls).toEqual([]);
    expect(mockPageTitleReads).toEqual([]);
  });

  it('admits the main and Orchestrator window pages through the real resolver', async () => {
    mockGateOpen = false;
    for (const name of CHANNEL_NAMES)
      for (const event of [MAIN_WINDOW.event, ADVISOR_WINDOW.event])
        await expect(
          handler(name)(event, VALID_INPUTS[name]),
        ).resolves.not.toEqual({ ok: false, kind: 'permission_denied' });
  });

  it('admits the Orchestrator window exactly as the main window', async () => {
    mockGateOpen = false;
    for (const name of CHANNEL_NAMES) {
      const fromMain = await handler(name)(MAIN, VALID_INPUTS[name]);
      await expect(handler(name)(ADVISOR, VALID_INPUTS[name])).resolves.toEqual(
        fromMain,
      );
      expect(fromMain).not.toEqual({ ok: false, kind: 'permission_denied' });
    }
    // Past the gate too: the reads answer the same for both windows.
    mockGateOpen = true;
    for (const name of [
      'sharedArtifactsGet',
      'sharedArtifactsList',
      'sharedArtifactsFindSource',
    ] as const) {
      const fromMain = await handler(name)(MAIN, VALID_INPUTS[name]);
      expect(fromMain).toMatchObject({ ok: true });
      await expect(handler(name)(ADVISOR, VALID_INPUTS[name])).resolves.toEqual(
        fromMain,
      );
    }
  });

  it('answers capability_unavailable when the gate is closed', async () => {
    mockGateOpen = false;
    for (const name of [
      'sharedArtifactsGet',
      'sharedArtifactsReadPoster',
      'sharedArtifactsList',
      'sharedArtifactsPageTitle',
      'sharedArtifactsAgentShareSettled',
      'sharedArtifactsUpdateAudience',
      'sharedArtifactsSetPublic',
      'sharedArtifactsUnshare',
      'sharedArtifactsTakedown',
    ] as const)
      await expect(handler(name)(MAIN, VALID_INPUTS[name])).resolves.toEqual({
        ok: false,
        kind: 'capability_unavailable',
      });
    expect(mockHostedCalls).toEqual([]);
    expect(mockPageTitleReads).toEqual([]);
  });

  it('refuses invalid input before any hosted or publish call', async () => {
    const invalid: Record<keyof typeof VALID_INPUTS, unknown> = {
      sharedArtifactsGet: 'not-a-uuid',
      sharedArtifactsReadPoster: '../poster',
      sharedArtifactsList: { view: 'everything' },
      sharedArtifactsCreate: {
        ...VALID_INPUTS.sharedArtifactsCreate,
        source: { type: 'workspaceFile', absolutePath: '/etc/passwd' },
      },
      sharedArtifactsRevise: {
        ...VALID_INPUTS.sharedArtifactsRevise,
        bytes: 'AA==',
      },
      sharedArtifactsFindBySource: { type: 'hostPath', path: '/etc/passwd' },
      sharedArtifactsPageTitle: {
        type: 'workspaceFile',
        absolutePath: '/etc/passwd',
      },
      sharedArtifactsAgentShareSettled: {
        agentShareId: 'not-a-uuid',
        chatId: 'chat-1',
      },
      sharedArtifactsFindSource: '/etc/passwd',
      sharedArtifactsUpdateAudience: {
        ...VALID_INPUTS.sharedArtifactsUpdateAudience,
        audience: { scope: 'team' },
      },
      sharedArtifactsSetPublic: {
        ...VALID_INPUTS.sharedArtifactsSetPublic,
        idempotencyKey: '',
      },
      sharedArtifactsUnshare: { artifactId: ARTIFACT_ID },
      sharedArtifactsTakedown: {
        ...VALID_INPUTS.sharedArtifactsTakedown,
        action: { type: 'take_down' },
      },
    };
    for (const name of CHANNEL_NAMES)
      await expect(handler(name)(MAIN, invalid[name])).resolves.toEqual({
        ok: false,
        kind: 'invalid_argument',
      });
    expect(mockHostedCalls).toEqual([]);
    expect(mockPublisherCalls).toEqual([]);
    expect(mockPageTitleReads).toEqual([]);
  });

  it('serves the main window and forgets the source index entry on unshare', async () => {
    await expect(
      handler('sharedArtifactsGet')(MAIN, ARTIFACT_ID),
    ).resolves.toEqual({ ok: true, value: { artifact: { id: 'artifact' } } });
    await expect(
      handler('sharedArtifactsSetPublic')(
        MAIN,
        VALID_INPUTS.sharedArtifactsSetPublic,
      ),
    ).resolves.toEqual({ ok: true, value: { id: 'artifact' } });
    await expect(
      handler('sharedArtifactsUnshare')(
        MAIN,
        VALID_INPUTS.sharedArtifactsUnshare,
      ),
    ).resolves.toEqual({ ok: true, value: { unshared: true } });
    await expect(
      handler('sharedArtifactsCreate')(
        MAIN,
        VALID_INPUTS.sharedArtifactsCreate,
      ),
    ).resolves.toEqual({ ok: true, value: { id: 'artifact' } });
    expect(mockHostedCalls).toEqual([
      { method: 'get', params: { artifactId: ARTIFACT_ID } },
      {
        method: 'setPublic',
        params: {
          artifactId: ARTIFACT_ID,
          public: true,
          _meta: { idempotencyKey: KEY },
        },
      },
      {
        method: 'unshare',
        params: { artifactId: ARTIFACT_ID, _meta: { idempotencyKey: KEY } },
      },
    ]);
    expect(mockForgotten).toEqual([
      { accountId: 'account-1', artifactId: ARTIFACT_ID },
    ]);
    expect(mockPublisherCalls).toEqual([
      { method: 'create', input: VALID_INPUTS.sharedArtifactsCreate },
    ]);
  });
});

describe('posters (CAN-8231)', () => {
  it('answers the poster bytes for a valid artifact id through the hosted client', async () => {
    await expect(
      handler('sharedArtifactsReadPoster')(MAIN, ARTIFACT_ID),
    ).resolves.toEqual({
      ok: true,
      value: { mediaType: 'image/png', bytes: new Uint8Array([0x89, 0x50]) },
    });
    expect(mockHostedCalls).toEqual([
      { method: 'readPoster', params: ARTIFACT_ID },
    ]);
    expect(mockPublisherCalls).toEqual([]);
  });

  it('reads only the poster path with the key, and refuses another media type or an oversized body', async () => {
    const actual = jest.requireActual<typeof HostedClientModule>(
      '../shared-artifacts/hosted-client',
    );
    const requests: { path: string; init: unknown }[] = [];
    type Answer = { status: number; headers?: Headers; bytes?: Uint8Array };
    let answer: Answer = { status: 200 };
    /** Answers taken before `answer`, one per request. */
    const queued: Answer[] = [];
    const waits: number[] = [];
    const client = actual.createSharedArtifactHostedClient(
      { baseUrl: 'https://cloud.test', apiKey: 'key' },
      (path, init) => {
        requests.push({ path, init });
        // A bytes-only read never carries the body as text.
        return Promise.resolve({
          contentType: 'application/octet-stream',
          text: null,
          ...(queued.shift() ?? answer),
        });
      },
      (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      () => 0.5,
    );
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    answer = {
      status: 200,
      headers: new Headers({ 'x-canopy-artifact-media-type': 'image/png' }),
      bytes: png,
    };
    await expect(client.readPoster(ARTIFACT_ID.toUpperCase())).resolves.toEqual(
      { mediaType: 'image/png', bytes: png },
    );
    expect(requests[0]).toMatchObject({
      path: `/api/v1/shared-artifacts/${ARTIFACT_ID}/poster`,
      init: {
        method: 'GET',
        maxResponseBytes: 512 * 1024,
        responseAs: 'bytes',
      },
    });
    for (const mediaType of ['text/html', 'image/svg+xml', 'image/jpeg']) {
      answer = {
        status: 200,
        headers: new Headers({ 'x-canopy-artifact-media-type': mediaType }),
        bytes: png,
      };
      await expect(client.readPoster(ARTIFACT_ID)).rejects.toMatchObject({
        kind: 'unavailable',
      });
    }
    // Over the cap the raw request answers no bytes.
    answer = {
      status: 200,
      headers: new Headers({ 'x-canopy-artifact-media-type': 'image/png' }),
    };
    await expect(client.readPoster(ARTIFACT_ID)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    for (const [status, kind] of [
      [404, 'not_found'],
      [401, 'unauthenticated'],
      [429, 'resource_exhausted'],
      [503, 'unavailable'],
    ] as const) {
      answer = { status };
      await expect(client.readPoster(ARTIFACT_ID)).rejects.toMatchObject({
        kind,
      });
    }
    expect(waits).toEqual([]);
    const before = requests.length;
    await expect(client.readPoster('../../etc')).rejects.toMatchObject({
      kind: 'invalid_argument',
    });
    expect(requests).toHaveLength(before);
  });

  it('retries a poster read refused with 429 once, after the wait Retry-After asks (CAN-8238)', async () => {
    const actual = jest.requireActual<typeof HostedClientModule>(
      '../shared-artifacts/hosted-client',
    );
    type Answer = { status: number; headers?: Headers; bytes?: Uint8Array };
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const ok: Answer = {
      status: 200,
      headers: new Headers({ 'x-canopy-artifact-media-type': 'image/png' }),
      bytes: png,
    };
    const limited = (retryAfter?: string): Answer => ({
      status: 429,
      headers: new Headers(
        retryAfter === undefined ? {} : { 'retry-after': retryAfter },
      ),
    });
    type Run = {
      result: { value: unknown } | { error: unknown };
      waits: number[];
      requests: number;
    };
    const run = async (answers: readonly Answer[]): Promise<Run> => {
      const waits: number[] = [];
      let requests = 0;
      const client = actual.createSharedArtifactHostedClient(
        { baseUrl: 'https://cloud.test', apiKey: 'key' },
        () => {
          const next = answers[Math.min(requests, answers.length - 1)];
          requests += 1;
          return Promise.resolve({
            contentType: 'application/octet-stream',
            text: null,
            ...(next ?? { status: 500 }),
          });
        },
        (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
        () => 0.5,
      );
      const result = await client.readPoster(ARTIFACT_ID).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      return { result, waits, requests };
    };

    // Two seconds asked: waited, with jitter up to half (here a quarter),
    // then read.
    const retried = await run([limited('2'), ok]);
    expect(retried.result).toEqual({
      value: { mediaType: 'image/png', bytes: png },
    });
    expect(retried.waits).toEqual([2_500]);
    expect(retried.requests).toBe(2);
    // A shorter ask still waits at least a second.
    expect((await run([limited('0'), ok])).waits).toEqual([1_250]);
    // Only once: a second 429 fails.
    const twice = await run([limited('1'), limited('1')]);
    expect(twice.result).toMatchObject({
      error: { kind: 'resource_exhausted' },
    });
    expect(twice.requests).toBe(2);
    // No Retry-After, one past ten seconds, a bad one, or another status:
    // no retry.
    for (const answers of [
      [limited()],
      [limited('11')],
      [limited('soon')],
      [{ status: 503, headers: new Headers({ 'retry-after': '1' }) }],
    ]) {
      const once = await run(answers);
      expect(once.requests).toBe(1);
      expect(once.waits).toEqual([]);
    }

    // The default wait is one setTimeout for the computed delay.
    jest.useFakeTimers();
    const timeouts = jest.spyOn(globalThis, 'setTimeout');
    try {
      const answers = [limited('1'), ok];
      let requests = 0;
      const client = actual.createSharedArtifactHostedClient(
        { baseUrl: 'https://cloud.test', apiKey: 'key' },
        () =>
          Promise.resolve({
            contentType: 'application/octet-stream',
            text: null,
            ...(answers[requests++] ?? { status: 500 }),
          }),
        undefined,
        () => 0,
      );
      const reading = client.readPoster(ARTIFACT_ID);
      await jest.advanceTimersByTimeAsync(999);
      expect(requests).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      await expect(reading).resolves.toEqual({
        mediaType: 'image/png',
        bytes: png,
      });
      expect(requests).toBe(2);
      expect(timeouts).toHaveBeenCalledWith(expect.any(Function), 1_000);
    } finally {
      timeouts.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('public creates (CAN-8225)', () => {
  it('passes a boolean public to the publish flow and refuses any other value', async () => {
    const create = handler('sharedArtifactsCreate');
    const input = {
      ...VALID_INPUTS.sharedArtifactsCreate,
      audience: {
        scope: 'organization',
        organizationId: '55555555-5555-4555-8555-555555555555',
      },
      public: true,
    };
    await expect(create(MAIN, input)).resolves.toEqual({
      ok: true,
      value: { id: 'artifact' },
    });
    expect(mockPublisherCalls).toEqual([{ method: 'create', input }]);
    for (const value of ['yes', 1, null])
      await expect(create(MAIN, { ...input, public: value })).resolves.toEqual({
        ok: false,
        kind: 'invalid_argument',
      });
    expect(mockPublisherCalls).toHaveLength(1);
  });
});

describe('agent shares (CAN-8230)', () => {
  const FILE_SOURCE = {
    type: 'workspaceFile' as const,
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    fileRootLocalId: 'repo',
    relativePath: 'report.html',
  };
  const DESTINATION = {
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
  const settle = (agentShareId: string): Promise<unknown> =>
    handler('sharedArtifactsAgentShareSettled')(MAIN, { agentShareId });

  it("posts a settled share's audience and main's link to the asking chat, once", async () => {
    const id = getAgentShareRegistry().register({
      destination: DESTINATION,
      source: FILE_SOURCE,
      title: 'report.html',
    });
    mockFoundArtifact = {
      id: ARTIFACT_ID,
      title: 'Q3 report',
      shareScope: 'team',
      owner: { type: 'team', teamId: TEAM_ID, name: 'Design' },
      public: { enabled: false },
      publicSharingAllowed: true,
    };
    await expect(settle(id)).resolves.toEqual({ ok: true, value: true });
    expect(mockPublisherCalls).toEqual([
      { method: 'findBySource', input: FILE_SOURCE },
    ]);
    const linkPayload: unknown = expect.stringContaining(
      `"link": "https://app.example.test/share/artifacts/${ARTIFACT_ID}"`,
    );
    expect(mockDelivered).toEqual([
      expect.objectContaining({
        ...DESTINATION,
        userMessageId: `agent-share-${id}`,
        text: `Shared “Q3 report” with Design: https://app.example.test/share/artifacts/${ARTIFACT_ID}`,
        watcherFired: { kind: 'Artifact share' },
        hiddenContextText: linkPayload,
      }),
    ]);
    // The id is spent: a second report, and an id main never minted, post
    // nothing.
    await expect(settle(id)).resolves.toEqual({ ok: true, value: false });
    await expect(
      settle(VALID_INPUTS.sharedArtifactsAgentShareSettled.agentShareId),
    ).resolves.toEqual({ ok: true, value: false });
    expect(mockDelivered).toHaveLength(1);
    expect(mockPublisherCalls).toHaveLength(1);
  });

  it('says a stopped share stopped, with no link, and keeps the id while the gate is closed', async () => {
    const id = getAgentShareRegistry().register({
      destination: DESTINATION,
      source: { ...VISUAL_SOURCE, type: 'chatVisual' },
      title: 'Quarterly chart',
    });
    mockGateOpen = false;
    await expect(settle(id)).resolves.toEqual({
      ok: false,
      kind: 'capability_unavailable',
    });
    mockGateOpen = true;
    await expect(settle(id)).resolves.toEqual({ ok: true, value: true });
    expect(mockDelivered).toEqual([
      expect.objectContaining({ text: 'Stopped sharing “Quarterly chart”' }),
    ]);
    expect(JSON.stringify(mockDelivered)).not.toContain('/share/artifacts/');
  });

  it('retries a failed read before spending the id, and keeps the id when every read fails (CAN-8241)', async () => {
    const id = getAgentShareRegistry().register({
      destination: DESTINATION,
      source: FILE_SOURCE,
      title: 'report.html',
    });
    mockFoundArtifact = {
      id: ARTIFACT_ID,
      title: 'Q3 report',
      shareScope: 'team',
      owner: { type: 'team', teamId: TEAM_ID, name: 'Design' },
      public: { enabled: false },
      publicSharingAllowed: true,
    };
    // Every read fails: main pauses 250 ms and then 1 s between the three
    // reads, posts nothing and keeps the id.
    const timers = jest.spyOn(global, 'setTimeout');
    mockFindBySourceFailures = 3;
    try {
      await expect(settle(id)).resolves.toMatchObject({ ok: false });
      expect(
        timers.mock.calls
          .map(([, ms]) => ms)
          .filter((ms) => ms === 250 || ms === 1_000),
      ).toEqual([250, 1_000]);
    } finally {
      timers.mockRestore();
    }
    expect(mockDelivered).toEqual([]);
    expect(mockPublisherCalls).toHaveLength(3);
    // One read fails, the retry answers, and the share posts once.
    mockFindBySourceFailures = 1;
    await expect(settle(id)).resolves.toEqual({ ok: true, value: true });
    expect(mockPublisherCalls).toHaveLength(5);
    expect(mockDelivered).toEqual([
      expect.objectContaining({
        text: `Shared “Q3 report” with Design: https://app.example.test/share/artifacts/${ARTIFACT_ID}`,
      }),
    ]);
    await expect(settle(id)).resolves.toEqual({ ok: true, value: false });
    expect(mockDelivered).toHaveLength(1);
  });
});

describe("finding an artifact's source (CAN-8227)", () => {
  it("answers the publisher's locator for a valid artifact id", async () => {
    await expect(
      handler('sharedArtifactsFindSource')(MAIN, ARTIFACT_ID),
    ).resolves.toEqual({ ok: true, value: FILE_SOURCE_FOUND });
    expect(mockPublisherCalls).toEqual([
      { method: 'findSource', input: ARTIFACT_ID },
    ]);
    expect(mockHostedCalls).toEqual([]);
  });

  it.each(['chatVisual', 'notFound'])(
    'answers why there is no source: %s (CAN-8323)',
    async (reason) => {
      mockFoundSource = { source: null, reason };
      await expect(
        handler('sharedArtifactsFindSource')(MAIN, ARTIFACT_ID),
      ).resolves.toEqual({ ok: true, value: { source: null, reason } });
      expect(mockHostedCalls).toEqual([]);
    },
  );
});

describe('site folders (CAN-8079)', () => {
  const FOLDER_SOURCE = {
    type: 'workspaceFolder',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    fileRootLocalId: 'repo',
    relativePath: 'site',
  };
  const create = (overrides: Record<string, unknown>): Promise<unknown> =>
    handler('sharedArtifactsCreate')(MAIN, {
      ...VALID_INPUTS.sharedArtifactsCreate,
      source: FOLDER_SOURCE,
      ...overrides,
    });

  it('accepts a folder locator and refuses the root or extra fields', async () => {
    await expect(create({})).resolves.toEqual({
      ok: true,
      value: { id: 'artifact' },
    });
    await expect(
      handler('sharedArtifactsFindBySource')(MAIN, FOLDER_SOURCE),
    ).resolves.toEqual({ ok: true, value: null });
    // The folder's entry page names a new site (CAN-8219).
    await expect(
      handler('sharedArtifactsPageTitle')(MAIN, FOLDER_SOURCE),
    ).resolves.toEqual({ ok: true, value: 'Masa Motor | Tacos worth chasing' });
    expect(mockPageTitleReads).toEqual([FOLDER_SOURCE]);
    for (const source of [
      { ...FOLDER_SOURCE, relativePath: '' },
      { ...FOLDER_SOURCE, absolutePath: '/etc' },
      { ...FOLDER_SOURCE, type: 'hostFolder' },
    ])
      await expect(create({ source })).resolves.toEqual({
        ok: false,
        kind: 'invalid_argument',
      });
    expect(mockPublisherCalls.map((call) => call.method)).toEqual([
      'create',
      'findBySource',
    ]);
  });

  it('carries a site refusal detail and page, and drops a page that is not a page path', async () => {
    await expect(create({ title: 'refused site' })).resolves.toEqual({
      ok: false,
      kind: 'invalid_argument',
      code: 'core.sharedArtifact.unsupportedContent',
      detail: 'moduleImport',
      page: 'docs/a.html',
    });
    await expect(create({ title: 'refused bad page' })).resolves.toEqual({
      ok: false,
      kind: 'invalid_argument',
      code: 'core.sharedArtifact.unsupportedContent',
      detail: 'moduleImport',
    });
    expect(mockHostedCalls).toEqual([]);
  });
});
