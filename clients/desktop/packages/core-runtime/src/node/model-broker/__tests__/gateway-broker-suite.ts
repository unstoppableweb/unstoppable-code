import {
  request as httpRequest,
  Server,
  type IncomingHttpHeaders,
} from 'node:http';
import { AI_CREDITS_CORRELATION_HEADER } from '@canopy/protocol';
import type { CloudAccountAuthority } from '../../cloud-account/authority';
import type { CloudAccountHeaderAuthorization } from '../../cloud-account/gateway-authorization';
import type { CloudAccountRecord } from '../../cloud-account/record';
import {
  ACCOUNT_ID,
  DEVICE_ORGANIZATION_ID,
  DEVICE_URL,
  entry,
  GATEWAY_URL,
  LITELLM_ID,
  ORGANIZATION_ID,
  OTHER_ACCOUNT_ID,
  seed,
  subject,
  type Subject,
} from '../../vault/repository/__tests__/model-gateway-custody-suite';
import { LOOPBACK_BROKER_SECRET_HEADER } from '../broker-routes';
import type { DaemonModelRouteBlocker } from '../daemon-broker';
import {
  createDaemonGatewayModelBroker,
  type DaemonGatewayModelBroker,
  type DaemonGatewayRouteBinding,
  type DaemonGatewayRouteQuery,
  type DaemonGatewayRouteUnavailable,
} from '../gateway-broker';
import {
  CodexGatewayProxyService,
  type GatewayDaemonRoutePolicy,
} from '../gateway-proxy';
import { createDaemonGatewayRouteAuthority } from '../gateway-route-authority';
import { createModelGatewayAuthorizationPort } from '../model-gateway-authorization';
import { presentedKeysScrubber } from '../presented-key-scrub';

const SIBLING_ID = '88888888-8888-4888-8888-888888888888';
const PERSONAL_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
const PERSONAL_DEFAULT_ID = '99999999-9999-4999-8999-999999999999';
const PERSONAL_OTHER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOB_USER_AGENT = 'IBM-Bob-Client (compatible; canopy-daemon-test)';
const SONNET = 'anthropic/claude-sonnet-5';
const HAIKU = 'anthropic/claude-haiku-5';
const HOLDER = 'execution-1';
const WITHHELD = {
  type: 'error',
  error: {
    type: 'api_error',
    message:
      "Couldn't show the AI gateway's response. It may contain the gateway key.",
  },
};
const governed = (slug: string, organizationId = ORGANIZATION_ID): string =>
  `${slug}@${organizationId}`;
const BOB = entry({
  policies: [
    { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL, gatewayKind: 'ibm-bob' },
  ],
});
const defaultsTo = (...gatewayIds: readonly string[]): CloudAccountRecord =>
  entry({
    policies: gatewayIds.map((gatewayId) => ({
      gatewayId,
      baseUrl: GATEWAY_URL,
    })),
  });
const TEAM = {
  organizationId: ORGANIZATION_ID,
  gatewayId: LITELLM_ID,
  baseUrl: GATEWAY_URL,
};
const UNNAMED_GATEWAY = {
  kind: 'account',
  accountId: ACCOUNT_ID,
  organizationId: ORGANIZATION_ID,
} as const;
const TEAM_GATEWAY = { ...UNNAMED_GATEWAY, gatewayId: LITELLM_ID } as const;
const PERSONAL_GATEWAY = {
  ...UNNAMED_GATEWAY,
  organizationId: PERSONAL_ORGANIZATION_ID,
} as const;
const OF_PERSONAL = {
  owner: 'personal',
  gateway: PERSONAL_GATEWAY,
  baseUrl: DEVICE_URL,
  governedModelId: governed(SONNET, PERSONAL_ORGANIZATION_ID),
  requestModels: { [SONNET]: governed(SONNET, PERSONAL_ORGANIZATION_ID) },
} as const;
const OF_DEVICE = {
  owner: 'personal',
  gateway: { kind: 'device', organizationId: DEVICE_ORGANIZATION_ID },
  baseUrl: DEVICE_URL,
  governedModelId: governed('device-sonnet', DEVICE_ORGANIZATION_ID),
  requestModels: {
    [SONNET]: governed('device-sonnet', DEVICE_ORGANIZATION_ID),
  },
} as const;

type Wait = 'authorize' | 'egress' | 'lease' | 'mark' | 'read' | 'register';

interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly live: Headers;
  readonly signal: AbortSignal | null;
}

interface Harness {
  readonly target: Subject;
  readonly broker: DaemonGatewayModelBroker;
  readonly proxy: CodexGatewayProxyService;
  readonly sent: Sent[];
  readonly queries: DaemonGatewayRouteQuery[];
  readonly checked: [string, string, string][];
  readonly checkpoints: DaemonModelRouteBlocker[];
  readonly registered: Set<string>;
  readonly egressChecks: Set<string>;
  readonly blockedModels: Set<string>;
  readonly remapped: Map<string, string>;
  answer: (sent: Sent) => Promise<Response> | Response;
  during?: (wait: Wait) => unknown;
  refusal: DaemonGatewayRouteUnavailable | null;
  egressBlocked: boolean;
  markFails: boolean;
  usesRouteAuthority: boolean;
  signIn(record: CloudAccountRecord | null): void;
  invalidateCustody(): void;
  changeDeviceUse(): void;
  dispose(): Promise<void>;
}

const okAnswerSaying = (content: string): Response =>
  Response.json({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'bob',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
function okAnswer(sent: Sent): Response {
  return sent.url.endsWith('/chat/completions')
    ? okAnswerSaying('ok')
    : Response.json({ ok: true });
}

async function harness(reserved = false): Promise<Harness> {
  const target = await subject({ reserved });
  const listeners = (): {
    readonly add: (listener: () => void) => () => void;
    readonly fire: () => void;
  } => {
    const held = new Set<() => void>();
    return {
      add: (listener) => {
        held.add(listener);
        return (): void => {
          held.delete(listener);
        };
      },
      fire: () => [...held].forEach((listener) => listener()),
    };
  };
  const [account, cloudCustody, deviceUse] = [
    listeners(),
    listeners(),
    listeners(),
  ];
  const cloudAccount: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  > = { onAccountChanged: account.add, onCustodyInvalidated: cloudCustody.add };
  const authority = createDaemonGatewayRouteAuthority({
    cloudAccount: { read: () => Promise.resolve({ kind: 'inactive' }) },
    custody: target.custody,
  });
  const proxy = new CodexGatewayProxyService({ retryDelaysMs: [1, 1, 1] });
  const state: Omit<Harness, 'broker'> = {
    proxy,
    target,
    sent: [],
    queries: [],
    checked: [],
    checkpoints: [],
    registered: new Set(),
    egressChecks: new Set(),
    blockedModels: new Set(),
    remapped: new Map(),
    answer: okAnswer,
    refusal: null,
    egressBlocked: false,
    markFails: false,
    usesRouteAuthority: false,
    signIn: (record) => {
      target.cloud.record = record;
      account.fire();
    },
    invalidateCustody: cloudCustody.fire,
    changeDeviceUse: deviceUse.fire,
    dispose: async () => {
      fetchSpy.mockRestore();
      await broker.shutdown();
      target.dispose();
    },
  };
  const register = proxy.registerRoute.bind(proxy);
  jest.spyOn(proxy, 'registerRoute').mockImplementation(async (input) => {
    const lease = await register(input);
    state.registered.add(lease.routeId);
    await state.during?.('register');
    return lease;
  });
  const unregister = proxy.unregisterRoute.bind(proxy);
  jest.spyOn(proxy, 'unregisterRoute').mockImplementation((routeId) => {
    state.registered.delete(routeId);
    return unregister(routeId);
  });
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input, init) => {
      const live =
        init?.headers instanceof Headers
          ? init.headers
          : new Headers(init?.headers);
      const sent: Sent = {
        url: input instanceof Request ? input.url : String(input),
        headers: Object.fromEntries(live),
        live,
        signal: init?.signal ?? null,
      };
      state.sent.push(sent);
      return state.answer(sent);
    });
  const broker = createDaemonGatewayModelBroker({
    proxy,
    custody: {
      authorize: async (input) => {
        await state.during?.('authorize');
        return target.custody.authorize(input);
      },
      lease: async (input) => {
        await state.during?.('lease');
        return target.custody.lease(input);
      },
      reject: async (input) => {
        await state.during?.('mark');
        return state.markFails
          ? { kind: 'writeFailed' }
          : target.custody.reject(input);
      },
      onChange: (listener) => target.custody.onChange(listener),
    },
    cloudAccount,
    onDeviceUseChange: deviceUse.add,
    routes: {
      read: async (query) => {
        state.queries.push(query);
        if (state.usesRouteAuthority) return authority.read(query);
        const { refusal, blockedModels, remapped } = state;
        await state.during?.('read');
        return refusal
          ? { kind: 'refused', reason: refusal }
          : {
              kind: 'routed',
              modelPolicy: (model, mode, upstream): 'allowed' | 'blocked' => {
                state.checked.push([model, mode, upstream]);
                return blockedModels.has(model) ||
                  (remapped.get(model) ?? upstream) !== upstream
                  ? 'blocked'
                  : 'allowed';
              },
            };
      },
    },
    blockedByEgress: async (baseUrl) => {
      state.egressChecks.add(baseUrl);
      const blocked = state.egressBlocked;
      await state.during?.('egress');
      return blocked;
    },
    bobUserAgent: BOB_USER_AGENT,
  });
  return Object.assign(state, { broker });
}

interface Route {
  readonly baseUrl: string;
  readonly secret: string;
  readonly codex?: boolean;
  readonly query?: string;
}
interface Answered {
  readonly status: number;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
}

function decodeAsDeclared(
  body: Buffer,
  contentType: string | undefined,
): string {
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '');
  return new TextDecoder(charset?.[1] ?? 'utf-8', { fatal: true }).decode(body);
}

function ask(
  route: Route,
  model = SONNET,
  headers: Readonly<Record<string, string>> = {},
  onData?: (text: string) => void,
): Promise<Answered> {
  const [path, body] = route.codex
    ? ['/responses', { model, input: 'hello' }]
    : [
        '/v1/messages',
        {
          model,
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hello' }],
        },
      ];
  return new Promise((resolve, reject) => {
    const sending = httpRequest(
      `${route.baseUrl}${path}${route.query ?? ''}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer canopy-loopback-broker',
          [LOOPBACK_BROKER_SECRET_HEADER]: route.secret,
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          onData?.(chunk.toString('utf8'));
        });
        response.on('end', () => {
          try {
            resolve({
              status: response.statusCode ?? 0,
              body: decodeAsDeclared(
                Buffer.concat(chunks),
                response.headers['content-type'],
              ),
              headers: response.headers,
            });
          } catch (error) {
            reject(new Error('Undecodable reply', { cause: error }));
          }
        });
        response.on('error', reject);
      },
    );
    sending.on('error', reject);
    sending.end(JSON.stringify(body));
  });
}

function reply(
  parts: readonly (string | Uint8Array)[],
  status = 200,
  headers: Readonly<Record<string, string>> = {
    'content-type': 'text/event-stream',
  },
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (controller): void => {
        for (const part of parts) controller.enqueue(Buffer.from(part));
        controller.close();
      },
    }),
    { status, headers },
  );
}
const refusedKey = (): Response =>
  Response.json({ error: 'invalid key' }, { status: 401 });

function signal(): {
  readonly fired: Promise<void>;
  readonly fire: () => void;
} {
  let fire = (): void => undefined;
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire: () => fire() };
}
const never = (): Promise<void> => new Promise<void>(() => undefined);
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

export function registerGatewayBrokerSuite(): void {
  describe('daemon gateway broker', () => {
    let h: Harness;
    beforeEach(async () => {
      h = await harness();
    });
    afterEach(() => h.dispose());

    const saveKey = async (
      apiKey: string,
      where: {
        readonly organizationId: string;
        readonly gatewayId?: string;
        readonly baseUrl: string;
      } = TEAM,
    ): Promise<string> => {
      const { custody } = h.target;
      const saved = await custody.save({
        ...where,
        baseUrlAtSave: where.baseUrl,
        apiKey,
      });
      const leased = await custody.lease(where);
      if (leased.kind !== 'available')
        throw new Error(`${saved.kind}, ${leased.kind}`);
      return leased.credentialVersion;
    };
    const saveDevice = async (
      apiKey: string,
      baseUrl = DEVICE_URL,
    ): Promise<string> => {
      const { custody } = h.target;
      const read = await custody.readDevice();
      if (read.kind !== 'ok') throw new Error(read.kind);
      await custody.updateDevice({
        expectedOrganizationId: DEVICE_ORGANIZATION_ID,
        expectedRevision: read.revision,
        baseUrl,
        enabled: true,
        models: [
          {
            id: 'device-sonnet',
            gatewayId: SONNET,
            label: 'Device Sonnet',
            harness: 'claude',
            contextWindow: 200_000,
            supportedThinkingLevels: [],
            toolSchemaProfile: 'standard',
          },
        ],
      });
      return saveKey(apiKey, {
        organizationId: DEVICE_ORGANIZATION_ID,
        baseUrl,
      });
    };
    const binding = (
      credentialVersion: string,
      overrides: Partial<DaemonGatewayRouteBinding> = {},
    ): DaemonGatewayRouteBinding => ({
      holderId: HOLDER,
      owner: `org:${ORGANIZATION_ID}`,
      harness: 'claude',
      gateway: TEAM_GATEWAY,
      baseUrl: GATEWAY_URL,
      credentialVersion,
      governedModelId: governed(SONNET),
      requestModels: { [SONNET]: governed(SONNET), [HAIKU]: governed(HAIKU) },
      policyScope: 'owner',
      promptCachePassthrough: true,
      checkpointBeforeRevoke: (blocker) => {
        h.checkpoints.push(blocker);
        return Promise.resolve();
      },
      ...overrides,
    });
    const refusal = async (
      ...input: Parameters<typeof binding>
    ): Promise<string> => {
      const opened = await h.broker.openGatewayRoute(binding(...input));
      return opened.kind === 'refused' ? opened.reason : opened.kind;
    };
    const open = async (
      ...input: Parameters<typeof binding>
    ): Promise<Route> => {
      const opened = await h.broker.openGatewayRoute(binding(...input));
      if (opened.kind !== 'opened') throw new Error(opened.reason);
      return {
        baseUrl: opened.child.baseUrl,
        secret: opened.child.routeSecret,
        codex: input[1]?.harness === 'codex',
      };
    };
    const status = async (route: Route, model = SONNET): Promise<number> =>
      (await ask(route, model)).status;
    const presented = (): (string | undefined)[] =>
      h.sent.map((sent) => sent.headers.authorization?.slice('Bearer '.length));
    const on = (wait: Wait, nth: number, run: () => unknown): void => {
      let seen = 0;
      h.during = (at): unknown =>
        at === wait && seen++ === nth ? run() : undefined;
    };
    const blockEgress = (): void => {
      h.egressBlocked = true;
    };
    const marked = async (): Promise<boolean> =>
      'lastError' in (await h.target.custody.status(TEAM));
    const expectOpen = (): void => {
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
    };
    const expectRevoked = (...checkpoints: DaemonModelRouteBlocker[]): void => {
      expect(h.checkpoints).toEqual(checkpoints);
      expect(h.broker.routeCount()).toBe(0);
      expect(h.registered.size).toBe(0);
    };

    it('sends a LiteLLM key only as the bearer token, with nothing of the local route or the Canopy account', async () => {
      const version = await saveKey('gw_litellm_key');
      const claude = await open(version);
      const codex = await open(version, { harness: 'codex', holderId: 'x' });
      for (const route of [{ ...claude, query: '?beta=true' }, codex])
        expect(
          await ask(route, SONNET, {
            'anthropic-version': '2023-06-01',
            'x-canopy-workspace': 'workspace-one',
            'x-api-key': 'child-supplied-key',
          }),
        ).toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.url)).toEqual([
        `${GATEWAY_URL}/v1/messages?beta=true`,
        `${GATEWAY_URL}/v1/responses`,
      ]);
      for (const { headers } of h.sent) {
        expect(headers).toMatchObject({
          authorization: 'Bearer gw_litellm_key',
          'x-canopy-workspace': 'workspace-one',
        });
        for (const name of [
          'x-api-key',
          'x-canopy-work-owner',
          LOOPBACK_BROKER_SECRET_HEADER,
        ])
          expect(headers).not.toHaveProperty(name);
        expect(JSON.stringify(headers)).not.toMatch(
          new RegExp(
            `${claude.secret}|${codex.secret}|csk_account_credential|canopy-loopback-broker`,
          ),
        );
      }
      expect(h.sent[0]?.headers['anthropic-version']).toBe('2023-06-01');
      expect(h.queries.at(-1)).toEqual({
        owner: { kind: 'organization', organizationId: ORGANIZATION_ID },
        gateway: TEAM_GATEWAY,
        baseUrl: GATEWAY_URL,
        policyScope: 'owner',
      });
    });

    it('sends an IBM Bob key only as x-api-key, and hides it in translated replies, even after the route ends mid-request', async () => {
      const key = 'gw_bob_secret_key';
      h.target.cloud.record = BOB;
      const version = await saveKey(key);
      const bob = { gatewayKind: 'ibm-bob' } as const;
      const claude = await open(version, bob);
      const codex = await open(version, {
        ...bob,
        harness: 'codex',
        holderId: 'x',
      });
      h.answer = (): Response => okAnswerSaying(`Your key is ${key}.`);
      for (const route of [claude, codex]) {
        const answered = await ask(route, SONNET, {
          'anthropic-version': '2023-06-01',
          'x-canopy-workspace': 'workspace-one',
        });
        expect(answered.status).toBe(200);
        expect(answered.body).toContain('Your key is [redacted].');
        expect(answered.body).not.toContain(key);
      }
      expect(h.sent).toHaveLength(2);
      for (const sent of h.sent) {
        expect(sent.url).toBe(`${GATEWAY_URL}/v1/chat/completions`);
        expect(sent.headers).toEqual({
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'user-agent': BOB_USER_AGENT,
          'x-api-key': key,
        });
        expect(sent.live.get('x-api-key')).toBeNull();
      }
      h.answer = (sent): Response => {
        h.signIn(BOB);
        expect(sent.live.get('x-api-key')).toBeNull();
        return Response.json({ error: { message: key } }, { status: 400 });
      };
      const answered = await ask(claude);
      expect(h.sent).toHaveLength(3);
      expect(answered.status).toBe(400);
      expect(answered.body).not.toContain(key);
    });

    it('hides the key in every reply, however it is escaped, encoded or split between chunks, and leaves the rest readable', async () => {
      const route = await open(await saveKey('gw_first'));
      const filler = 'x'.repeat(70 * 1024);
      const long = `gw_${'0123456789abcdef'.repeat(1024)}`.slice(0, 16_384);
      const backslash = 'gw_trailing_backslash\\';
      const letter = 'n_echo_secret';
      const hex = 'ab_percent_key';
      const rows: readonly (readonly [
        string,
        string | Buffer | object,
        string | object,
        string?,
      ])[] = [
        [
          'gw_echo_secret',
          { error: { message: 'Key gw_echo_secret, not gw_echo_secret.' } },
          { error: { message: 'Key [redacted], not [redacted].' } },
        ],
        [
          'gw_echo_secret',
          { error: `${filler}gw_echo_secret` },
          { error: `${filler}[redacted]` },
        ],
        [long, { error: `Key ${long}.` }, { error: 'Key [redacted].' }],
        [
          'gw/echo+secret_1',
          String.raw`{"a":"gw\/echo+secret_1","b":"\u0067w\u002Fecho\u002bsecret_1","c":"gw%2Fecho%2Bsecret_1","d":"gw%2fecho%2bsecret_1"}`,
          '{"a":"[redacted]","b":"[redacted]","c":"[redacted]","d":"[redacted]"}',
        ],
        [
          'gw echo secret 2',
          'key=gw+echo+secret+2&also=gw%20echo+secret%202',
          'key=[redacted]&also=[redacted]',
          'application/x-www-form-urlencoded',
        ],
        [
          'gw_latin_key',
          Buffer.from('Clé gw_latin_key refusée', 'latin1'),
          'Clé [redacted] refusée',
          'text/plain; charset=iso-8859-1',
        ],
        [hex, `a=%2${hex}&b=%${hex}&c=1`, 'a=[redacted]&b=[redacted]&c=1'],
        [
          backslash,
          { error: `Key ${backslash}`, detail: `${backslash}\\ ${backslash}"` },
          { error: 'Key [redacted]', detail: '[redacted]\\ [redacted]"' },
        ],
        [backslash, `"${backslash}`, '"[redacted]'],
        [backslash, `Key ${backslash}é`, 'Key [redacted]é'],
        [
          letter,
          {
            newline: 'line\n_echo_secret',
            literal: '\\u006e_echo_secret',
            survives: `a\n${letter}\\b`,
          },
          {
            newline: 'line[redacted]',
            literal: '[redacted]',
            survives: 'a\n[redacted]\\b',
          },
        ],
        [
          'AAgw_zero_run_key',
          { b64: 'A'.repeat(65_536) },
          { b64: 'A'.repeat(65_536) },
        ],
      ];
      for (const [key, echoed, expected, type] of rows) {
        await saveKey(key);
        const structured = typeof expected === 'object';
        const bytes = Buffer.isBuffer(echoed)
          ? echoed
          : Buffer.from(
              typeof echoed === 'string' ? echoed : JSON.stringify(echoed),
            );
        const step = Math.ceil(bytes.length / 200);
        const pieces = Array.from({ length: 200 }, (_, index) =>
          bytes.subarray(index * step, (index + 1) * step),
        ).filter((piece) => piece.length > 0);
        const contentType =
          type ?? (structured ? 'application/json' : 'text/plain');
        for (const [code, parts] of [
          [400, [bytes]],
          [400, pieces],
          [200, pieces],
        ] as const) {
          h.answer = (): Response =>
            reply(parts, code, {
              'content-type': contentType,
              'retry-after': '7',
              [AI_CREDITS_CORRELATION_HEADER]: `echo-${encodeURIComponent(key)}`,
            });
          const answered = await ask(route);
          expect(answered.status).toBe(code);
          expect(
            structured ? JSON.parse(answered.body) : answered.body,
          ).toEqual(expected);
          expect(answered.headers['retry-after']).toBe('7');
          expect(answered.headers).not.toHaveProperty(
            AI_CREDITS_CORRELATION_HEADER,
          );
        }
      }
      expect(new Set(presented())).toEqual(new Set(rows.map(([key]) => key)));
      const key = 'gw_stream_key';
      const version = await saveKey(key);
      const started =
        'event: message_start\ndata: {"type":"message_start"}\n\n';
      const failed = `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Key ${key} hit its limit."}}\n\n`;
      const cut = failed.indexOf(key) + 7;
      h.answer = (): Response =>
        reply([started, failed.slice(0, cut), failed.slice(cut)]);
      expect(await ask(route)).toMatchObject({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: started + failed.replace(key, '[redacted]'),
      });
      const codex = await open(version, {
        harness: 'codex',
        holderId: 'codex',
      });
      h.answer = (): Response =>
        Response.json(
          { error: { message: `Incorrect API key provided: ${key}` } },
          { status: 401 },
        );
      const rejected = await ask(codex);
      expect(rejected.status).toBe(401);
      expect(JSON.parse(rejected.body)).toEqual({
        error: { message: 'Incorrect API key provided: [redacted]' },
      });
      expect(h.sent.at(-1)?.url).toBe(`${GATEWAY_URL}/v1/responses`);
    });

    it('hides every key a reply may hold, a key that starts with another one whole, wherever the reply is split', () => {
      const keys = [
        'sk-first-key',
        'org-second-key',
        '',
        'sk-first-key-and-more',
      ];
      const text = Buffer.from(
        'a sk-first-key-and-more b sk-first-key c org-second-key d',
      );
      const cleaned = (chunks: readonly Buffer[]): string => {
        const scrubber = presentedKeysScrubber(keys, 'application/json');
        const parts: (Buffer | null)[] = [];
        for (const chunk of chunks) {
          const slices = scrubber.push(chunk);
          let step = slices.next();
          for (; !step.done; step = slices.next()) parts.push(step.value);
          parts.push(step.value);
        }
        parts.push(scrubber.end());
        return parts.map((part) => part?.toString() ?? 'withheld').join('');
      };
      for (const chunks of [
        ...Array.from(text, (_, at) => [
          text.subarray(0, at),
          text.subarray(at),
        ]),
        Array.from(text, (byte) => Buffer.from([byte])),
      ])
        expect(cleaned(chunks)).toBe(
          'a [redacted] b [redacted] c [redacted] d',
        );
      const scrubber = presentedKeysScrubber(keys);
      expect(
        ['x org-second-key', 'x'].map((part) => scrubber.holds(part)),
      ).toEqual([true, false]);
    });

    it('withholds a reply it cannot safely clean, and cuts one already streaming', async () => {
      const route = await open(await saveKey('gw_k07'));
      const wide = 'gw_utf16_echo';
      const loop = `${'a'.repeat(16_383)}b`;
      const utf16 = (text: string): Buffer => Buffer.from(text, 'utf16le');
      const trickle = Array.from({ length: 8_193 }, (_, index) =>
        index === 0 ? 'a'.repeat(16_383) : 'a',
      );
      for (const [key, parts, type] of [
        ['gw_k07', ['{"error":"gw_k07 is wrong"}'], 'application/json'],
        [wide, [utf16(`Key ${wide}`)], 'text/plain; charset=utf-16le'],
        [wide, [utf16(`Key ${wide}`).swap16()], 'text/plain; charset=utf-16be'],
        [
          wide,
          [utf16(String.raw`{"e":"\u0067w_utf16%5Fecho"}`)],
          'application/json; charset=utf-16le',
        ],
        [
          wide,
          [`Key ${wide}`],
          'text/plain; note="a;charset=utf-8"; charset=utf-16le',
        ],
        [wide, [`Key ${wide}`], 'text/plain; charset=euc-jp'],
        [wide, [Buffer.from(`\xff\xfeKey ${wide}`, 'latin1')], 'text/plain'],
        [loop, ['a'.repeat(65_536)], 'application/json'],
        [loop, trickle, 'text/event-stream'],
      ] as const) {
        await saveKey(key);
        for (const [code, relayed] of [
          [400, 400],
          [200, 502],
        ] as const) {
          h.answer = (): Response =>
            reply(parts, code, { 'content-type': type });
          const answered = await ask(route);
          expect(answered.status).toBe(relayed);
          expect(JSON.parse(answered.body)).toEqual(WITHHELD);
        }
      }
      let pulled = 0;
      h.answer = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller): void => {
              const part = trickle[pulled];
              pulled += 1;
              if (part === undefined) controller.close();
              else controller.enqueue(Buffer.from(part));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      expect((await ask(route)).status).toBe(502);
      expect(pulled).toBeLessThan(trickle.length);
      h.answer = (): Response => Response.json({ error: loop });
      expect((await ask(route)).body).toBe('{"error":"[redacted]"}');

      await saveKey('gw_k07');
      h.answer = (): Response => Response.json({ echoed: 'gw_k08' });
      expect((await ask(route)).body).toBe('{"echoed":"gw_k08"}');
      const ping = 'event: ping\ndata: {"type":"ping"}\n\n';
      const events = [ping, 'event: error\ndata: gw_k07\n\n'];
      const sawPing = signal();
      h.answer = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: async (controller): Promise<void> => {
              const next = events.shift();
              if (next === undefined) return controller.close();
              if (next !== ping) await sawPing.fired;
              controller.enqueue(Buffer.from(next));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      let received = '';
      await expect(
        ask(route, SONNET, {}, (text) => {
          received += text;
          if (received.includes('ping')) sawPing.fire();
        }),
      ).rejects.toThrow();
      expect(received).toBe(ping);
    });

    it('cleans a large reply without stalling the daemon, and stops once its route is released', async () => {
      const key = 'gw_large_reply_key';
      const route = await open(await saveKey(key));
      const content = 'g'.repeat(2 * 1024 * 1024);
      const cleaning = async (
        onTurn: (turns: number) => void,
      ): Promise<Answered & { readonly turns: number }> => {
        let turns = 0;
        let state: 'waiting' | 'cleaning' | 'done' = 'waiting';
        h.answer = (): Response =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull: (controller): void => {
                  state = 'cleaning';
                  controller.enqueue(Buffer.from(`${content} ${key}`));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          );
        const tick = (): void => {
          if (state === 'done') return;
          if (state === 'cleaning') onTurn((turns += 1));
          setImmediate(tick);
        };
        setImmediate(tick);
        try {
          const answered = await ask(route, SONNET, {}, () => {
            state = 'done';
          });
          return { ...answered, turns };
        } finally {
          state = 'done';
        }
      };
      const whole = await cleaning(() => undefined);
      expect(whole.status).toBe(200);
      expect(whole.body === `${content} [redacted]`).toBe(true);
      expect(whole.turns).toBeGreaterThan(64);
      const released = await cleaning((turns) => {
        if (turns === 8) h.broker.releaseHolder(HOLDER);
      });
      expect(released.status).toBe(502);
      expect(released.body).not.toContain('ggg');
      expect(released.turns).toBeLessThan(16);
    });

    it('relays Canopy Cloud replies byte for byte, but none on a gateway route whose key is unknown', async () => {
      const key = 'csk_cloud_echo';
      const register = async (gateway: boolean): Promise<Route> => {
        const daemon: GatewayDaemonRoutePolicy = {
          clientSecret: `route-secret-${String(gateway)}`,
          preflight: () => Promise.resolve(true),
          admitModel: () => Promise.resolve(true),
          prepare: (): Promise<CloudAccountHeaderAuthorization> =>
            Promise.resolve({
              apply: (headers): void => {
                if (!gateway) headers.set('authorization', `Bearer ${key}`);
              },
              release: (): void => undefined,
            }),
          current: () => true,
          settled: () => Promise.resolve(),
          onPolicyRefusal: () => Promise.resolve(),
          onCredentialRejected: () => Promise.resolve(),
        };
        const lease = await h.proxy.registerRoute({
          daemon,
          sessionId: daemon.clientSecret,
          upstreamUrl: GATEWAY_URL,
          allowedPaths: ['/v1/messages'],
          forwardCanopyHeaders: false,
          ...(gateway && { scrubPresentedKey: true }),
        });
        return { baseUrl: lease.baseUrl, secret: daemon.clientSecret };
      };
      const cloud = await register(false);
      const filler = 'x'.repeat(70 * 1024);
      const headers = {
        'content-type': 'application/json',
        [AI_CREDITS_CORRELATION_HEADER]: `echo-${key}`,
      };
      for (const [code, body] of [
        [422, `{"error":"${filler}${key}"}`],
        [401, `{"error":"${key}"}`],
        [200, `{"echoed":"${key}"}`],
      ] as const) {
        h.answer = (): Response =>
          new Response(body, { status: code, headers });
        expect(await ask(cloud)).toMatchObject({
          status: code,
          body,
          headers: { [AI_CREDITS_CORRELATION_HEADER]: `echo-${key}` },
        });
      }
      const unknown = await ask(await register(true));
      expect(unknown.status).toBe(502);
      expect(JSON.stringify(unknown)).not.toContain(key);
      expect(JSON.parse(unknown.body)).toMatchObject({ error: WITHHELD.error });
      for (const routeId of [...h.registered]) h.proxy.unregisterRoute(routeId);
    });

    it("uses each Personal gateway's own key for Personal work, never the organization's", async () => {
      h.target.cloud.record = entry({
        personalGateways: [PERSONAL_DEFAULT_ID, PERSONAL_OTHER_ID],
      });
      await saveKey('gw_organization');
      for (const [apiKey, gatewayId, gateway] of [
        ['gw_default', PERSONAL_DEFAULT_ID, PERSONAL_GATEWAY],
        [
          'gw_other',
          PERSONAL_OTHER_ID,
          { ...PERSONAL_GATEWAY, gatewayId: PERSONAL_OTHER_ID },
        ],
      ] as const) {
        const version = await saveKey(apiKey, {
          organizationId: PERSONAL_ORGANIZATION_ID,
          gatewayId,
          baseUrl: DEVICE_URL,
        });
        const route = await open(version, {
          ...OF_PERSONAL,
          gateway,
          holderId: apiKey,
        });
        expect(await status(route)).toBe(200);
        expect(h.queries.at(-1)).toEqual({
          owner: { kind: 'personal' },
          gateway: { ...PERSONAL_GATEWAY, gatewayId },
          baseUrl: DEVICE_URL,
          policyScope: 'owner',
        });
      }
      expect(presented()).toEqual(['gw_default', 'gw_other']);
      expect(new Set(h.sent.map((sent) => sent.url))).toEqual(
        new Set([`${DEVICE_URL}/v1/messages`]),
      );
    });

    it('serves the device gateway while signed out, and stops once an account with a Personal organization signs in', async () => {
      h.target.cloud.record = null;
      const route = await open(await saveDevice('dev_key'), OF_DEVICE);
      expect(await status(route)).toBe(200);
      h.signIn(entry());
      expect(await status(route)).toBe(404);
      expect(presented()).toEqual(['dev_key']);
      expectRevoked('gateway');
    });

    it('follows a new key on an open route, but opens only with the key it was admitted for', async () => {
      const first = await saveKey('gw_first');
      const route = await open(first);
      await status(route);
      const second = await saveKey('gw_second');
      expect(await status(route)).toBe(200);
      expect(presented()).toEqual(['gw_first', 'gw_second']);
      expect(await refusal(first, { holderId: 'late' })).toBe(
        'identity-changed',
      );
      on('egress', 1, () => saveKey('gw_third'));
      expect(await refusal(second, { holderId: 'late' })).toBe(
        'identity-changed',
      );
      expectOpen();
    });

    it('ends an account route when the account switches or its sign-in is cleared, after the work is checkpointed', async () => {
      const version = await saveKey('gw_key');
      const openAtCheckpoint: number[] = [];
      const route = await open(version, {
        checkpointBeforeRevoke: (blocker) => {
          h.checkpoints.push(blocker);
          openAtCheckpoint.push(h.broker.routeCount());
          return Promise.resolve();
        },
      });
      h.signIn(entry({ accountId: OTHER_ACCOUNT_ID }));
      expect(await status(route)).toBe(404);
      expect(openAtCheckpoint).toEqual([1]);
      expectRevoked('gateway');
      h.signIn(entry());
      const cleared = await open(version);
      h.invalidateCustody();
      await turn();
      expect(h.broker.routeCount()).toBe(0);
      expect(await status(cleared)).toBe(404);
      expect(h.sent).toEqual([]);
    });

    it('marks a key the gateway refuses with a 401 and pauses the work, unless a newer key was saved meanwhile', async () => {
      const route = await open(await saveKey('gw_first'));
      h.answer = async (): Promise<Response> => {
        await saveKey('gw_second');
        return refusedKey();
      };
      expect(await status(route)).toBe(401);
      expectOpen();
      expect(await marked()).toBe(false);
      h.answer = refusedKey;
      expect(await status(route)).toBe(401);
      expect(presented()).toEqual(['gw_first', 'gw_second']);
      expect(await marked()).toBe(true);
      expectRevoked('gateway');
    });

    it.each<[string, () => unknown]>([
      [
        'recording it fails',
        (): void => {
          h.markFails = true;
        },
      ],
      [
        'recording it throws',
        (): void =>
          on('mark', 0, () => Promise.reject(new Error('vault write failed'))),
      ],
      [
        'the account switches as a newer key is read',
        async (): Promise<void> => {
          await saveKey('gw_newer');
          on('lease', 0, () =>
            h.signIn(entry({ accountId: OTHER_ACCOUNT_ID })),
          );
        },
      ],
      [
        'the newer key is for another endpoint',
        async (): Promise<void> => {
          h.signIn(
            entry({
              policies: [
                { gatewayId: LITELLM_ID, baseUrl: `${GATEWAY_URL}/moved` },
              ],
            }),
          );
          await saveKey('gw_moved', {
            ...TEAM,
            baseUrl: `${GATEWAY_URL}/moved`,
          });
        },
      ],
    ])('pauses the work on a 401 when %s', async (_case, before) => {
      const route = await open(await saveKey('gw_refused'));
      h.answer = async (): Promise<Response> => {
        await before();
        return refusedKey();
      };
      expect(await status(route)).toBe(401);
      expectRevoked('gateway');
      expect(await status(route)).toBe(404);
      expect(presented()).toEqual(['gw_refused']);
    });

    it("keeps a Bob key when the network edge answers with an HTML 401, and marks it when the gateway's own 401 cannot be read", async () => {
      h.target.cloud.record = BOB;
      const route = await open(await saveKey('gw_bob_key'), {
        gatewayKind: 'ibm-bob',
      });
      const unread = (contentType: string): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller): void =>
              controller.error(new Error('connection reset')),
          }),
          { status: 401, headers: { 'content-type': contentType } },
        );
      h.answer = (): Response =>
        new Response('<!doctype html><title>Access denied</title>', {
          status: 401,
        });
      expect(await status(route)).toBe(403);
      h.answer = (): Response => unread('text/html; charset=utf-8');
      expect(await status(route)).toBe(502);
      expect(await marked()).toBe(false);
      expectOpen();
      h.answer = (): Response => unread('application/json');
      expect(await status(route)).toBe(502);
      expect(await marked()).toBe(true);
      expectRevoked('gateway');
    });

    it('never sends a refused key again while its refusal is being recorded', async () => {
      const route = await open(await saveKey('gw_refused'));
      h.answer = refusedKey;
      const [held, resume, marking, finish] = [
        signal(),
        signal(),
        signal(),
        signal(),
      ];
      on('egress', 1, () => {
        held.fire();
        return resume.fired;
      });
      const early = ask(route);
      await held.fired;
      on('mark', 0, () => {
        marking.fire();
        return finish.fired;
      });
      const refused = ask(route);
      await marking.fired;
      resume.fire();
      expect((await early).status).toBe(404);
      finish.fire();
      expect((await refused).status).toBe(401);
      expect(presented()).toEqual(['gw_refused']);
      expectRevoked('gateway');
    });

    it('relays a gateway 403 and keeps the key and the route', async () => {
      const route = await open(await saveKey('gw_key'));
      const body = '{"code":"model_policy_blocked","error":"no"}';
      h.answer = (): Response => new Response(body, { status: 403 });
      expect(await ask(route)).toMatchObject({ status: 403, body });
      expect(await marked()).toBe(false);
      expectOpen();
    });

    it.each([401, 403])(
      'cuts off a stalled %s reply once its work is released',
      async (code) => {
        const route = await open(await saveKey('gw_first'));
        const stalled = signal();
        h.answer = async (sent): Promise<Response> => {
          await saveKey('gw_second');
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                start: (controller): void => {
                  controller.enqueue(Buffer.from('{"error":"partial'));
                  sent.signal?.addEventListener('abort', () =>
                    controller.error(sent.signal?.reason),
                  );
                },
                pull: stalled.fire,
              },
              { highWaterMark: 0 },
            ),
            { status: code, headers: { 'content-type': 'application/json' } },
          );
        };
        const cut = ask(route);
        await stalled.fired;
        expect(h.broker.releaseHolder(HOLDER)).toBe(1);
        const answered = await cut;
        expect(answered.status).toBe(502);
        expect(answered.body).not.toContain('partial');
      },
    );

    it.each<[string, (model: string) => unknown]>([
      ['blocked', (model): unknown => h.blockedModels.add(governed(model))],
      [
        'moved to another upstream model',
        (model): unknown => h.remapped.set(governed(model), `${model}-next`),
      ],
    ])(
      "refuses a model outside the route's own, refuses a sibling once it is %s, and pauses when that happens to the main model",
      async (_case, block) => {
        const version = await saveKey('gw_key');
        const route = await open(version);
        expect(h.checked).toContainEqual([
          governed(SONNET),
          'admission',
          SONNET,
        ]);
        h.checked.length = 0;
        expect(await status(route, HAIKU)).toBe(200);
        for (const model of [HAIKU, SONNET])
          expect(h.checked).toContainEqual([
            governed(model),
            'presentation',
            model,
          ]);
        expect(await status(route, 'anthropic/claude-opus-5')).toBe(403);
        block(HAIKU);
        expect(await status(route, HAIKU)).toBe(403);
        expectOpen();
        on('read', 1, () => block(SONNET));
        expect(await status(route, HAIKU)).toBe(403);
        expectOpen();
        expect(await status(route)).toBe(401);
        expect(h.sent).toHaveLength(1);
        expectRevoked('policy');
        expect(await refusal(version)).toBe('policy');
      },
    );

    it('says why it will not open a route, and opens nothing instead', async () => {
      const version = await saveKey('gw_key');
      for (const reason of [
        'gateway-unavailable',
        'account-changed',
        'opted-out',
        'opt-outs-unknown',
        'policy',
        'endpoint-changed',
      ] as const) {
        h.refusal = reason;
        expect(await refusal(version)).toBe(reason);
      }
      h.refusal = null;
      h.egressBlocked = true;
      expect(await refusal(version)).toBe('egress-blocked');
      h.egressBlocked = false;
      for (const invalid of [
        { requestModels: { [HAIKU]: governed(HAIKU) } },
        { owner: 'someone-else' },
        { owner: `org:${DEVICE_ORGANIZATION_ID}` },
        { baseUrl: 'http://gateway.example.test' },
      ])
        expect(await refusal(version, invalid)).toBe('gateway-unavailable');
      h.signIn(null);
      expect(await refusal(version)).toBe('account-changed');
      expectRevoked();
      const stored = await h.target.accountDocument();
      await h.dispose();
      h = await harness(true);
      expect(
        await seed(h.target, 'model-gateway', JSON.stringify(stored)),
      ).toEqual({ kind: 'committed' });
      expect(await h.target.accountDocument()).toEqual(stored);
      expect(await h.target.custody.lease(TEAM)).toEqual({ kind: 'notServed' });
      expect(await refusal(version)).toBe('gateway-unavailable');
      expect(h.sent).toEqual([]);
    });

    it('reaches a device gateway at one endpoint however its URL is written, and no other', async () => {
      h.target.cloud.record = null;
      h.usesRouteAuthority = true;
      const version = await saveDevice('dev_key', `${DEVICE_URL}/v1/v1/v1`);
      const spellings = ['', '/', '/v1', '/v1/v1/'];
      for (const path of spellings)
        for (const harnessName of ['claude', 'codex'] as const) {
          const baseUrl = ` ${DEVICE_URL}${path} `;
          const holderId = `${harnessName}${path}`;
          expect(
            await status(
              await open(version, {
                ...OF_DEVICE,
                baseUrl,
                holderId,
                harness: harnessName,
              }),
            ),
          ).toBe(200);
        }
      expect(h.sent.map((sent) => sent.url)).toEqual(
        spellings.flatMap(() => [
          `${DEVICE_URL}/v1/messages`,
          `${DEVICE_URL}/v1/responses`,
        ]),
      );
      expect(new Set(presented())).toEqual(new Set(['dev_key']));
      expect(new Set(h.queries.map((query) => query.baseUrl))).toEqual(
        new Set([DEVICE_URL]),
      );
      expect(h.egressChecks).toEqual(new Set([DEVICE_URL]));
      for (const baseUrl of [`${DEVICE_URL}/v1/moved`, `${DEVICE_URL}/v2`])
        expect(await refusal(version, { ...OF_DEVICE, baseUrl })).toBe(
          'endpoint-changed',
        );
    });

    it.each([false, true])(
      'drops a device route when its gateway moves, even with a key saved there (during request: %s)',
      async (duringRequest): Promise<void> => {
        h.target.cloud.record = null;
        const route = await open(await saveDevice('dev_key'), {
          ...OF_DEVICE,
          baseUrl: `${DEVICE_URL}/v1/v1`,
        });
        const move = (): Promise<string> =>
          saveDevice('dev_moved', `${DEVICE_URL}/moved/v1/v1`);
        if (duringRequest) {
          h.answer = async (): Promise<Response> => {
            await move();
            return refusedKey();
          };
          expect(await status(route)).toBe(401);
          h.answer = okAnswer;
        } else await move();
        expect(await status(route)).toBe(404);
        expect(h.sent.map(({ url }): string => url)).toEqual(
          duringRequest ? [`${DEVICE_URL}/v1/messages`] : [],
        );
        expectRevoked('gateway');
      },
    );

    it.each<[string, number, number, () => void]>([
      [
        "while a request's route is checked",
        0,
        404,
        (): void => on('read', 1, blockEgress),
      ],
      [
        "while a request's key is read",
        0,
        404,
        (): void => on('lease', 0, blockEgress),
      ],
      [
        'before a retry',
        1,
        404,
        (): void => {
          h.answer = (): Response => {
            blockEgress();
            return Response.json({ error: 'busy' }, { status: 503 });
          };
        },
      ],
      [
        'as it refuses a key that was just replaced',
        1,
        401,
        (): void => {
          h.answer = async (): Promise<Response> => {
            await saveKey('gw_second');
            blockEgress();
            return refusedKey();
          };
        },
      ],
    ])(
      'sends nothing more to a gateway host that is blocked %s',
      async (_case, sent, code, block) => {
        const route = await open(await saveKey('gw_key'));
        block();
        expect(await status(route)).toBe(code);
        expect([401, 404]).toContain(await status(route));
        expect(h.sent).toHaveLength(sent);
        expectRevoked('gateway');
      },
    );

    it.each([
      ['its route is checked', 'read'],
      ['its key was read', 'egress'],
    ] as const)(
      'sends nothing when this device opts out of the gateway while %s',
      async (_case, wait) => {
        const route = await open(await saveKey('gw_key'));
        on(wait, 1, () => {
          h.refusal = 'opted-out';
          h.changeDeviceUse();
        });
        expect(await status(route)).toBe(404);
        expect(h.sent).toEqual([]);
        expectRevoked('gateway');
      },
    );

    it('keeps the work going when this device opts back in while a refusal is being read', async () => {
      const version = await saveKey('gw_key');
      const optIn = (): void => {
        h.refusal = null;
        h.changeDeviceUse();
      };
      h.refusal = 'opted-out';
      on('read', 0, optIn);
      const route = await open(version);
      h.refusal = 'opted-out';
      on('read', 0, optIn);
      expect(await status(route)).toBe(200);
      let reads = 0;
      h.during = (wait): void => {
        if (wait !== 'read') return;
        reads += 1;
        if (reads === 1) h.refusal = 'opted-out';
        if (reads === 2) optIn();
      };
      expect(await status(route)).toBe(200);
      expectOpen();
    });

    it('stays on the gateway it opened with when the default moves, and ends when that gateway is gone', async () => {
      h.target.cloud.record = defaultsTo(LITELLM_ID, SIBLING_ID);
      const version = await saveKey('gw_pinned');
      await saveKey('gw_sibling', { ...TEAM, gatewayId: SIBLING_ID });
      const route = await open(version, { gateway: UNNAMED_GATEWAY });
      await status(route);
      h.signIn(defaultsTo(SIBLING_ID, LITELLM_ID));
      expect(await status(route)).toBe(200);
      expect(h.queries.at(-1)?.gateway).toEqual(TEAM_GATEWAY);
      h.signIn(defaultsTo(SIBLING_ID));
      expect(await status(route)).toBe(404);
      expect(presented()).toEqual(['gw_pinned', 'gw_pinned']);
      expectRevoked('gateway');
    });

    it.each([
      ['follows', false],
      ['ends when the account changed before', true],
    ])(
      'a route on a key saved before gateways had ids %s a new key for the named gateway',
      async (_case, changed) => {
        const { baseUrl, organizationId } = TEAM;
        h.target.cloud.record = entry({ policies: [{ baseUrl }] });
        const version = await saveKey('gw_unnamed', {
          baseUrl,
          organizationId,
        });
        if (!changed) h.target.cloud.record = entry();
        const route = await open(version, { gateway: UNNAMED_GATEWAY });
        await status(route);
        if (changed) h.signIn(entry());
        await saveKey('gw_named');
        expect(await status(route)).toBe(changed ? 404 : 200);
        if (changed) {
          expect(presented()).toEqual(['gw_unnamed']);
          expectRevoked('gateway');
          return;
        }
        expect(await status(route)).toBe(200);
        expect(presented()).toEqual(['gw_unnamed', 'gw_named', 'gw_named']);
        expect(h.queries.at(-1)?.gateway).toEqual(TEAM_GATEWAY);
        expectOpen();
      },
    );

    it.each<[string, Wait, number]>([
      ['its host is checked', 'egress', 0],
      ['its gateway is resolved', 'authorize', 0],
      ['its route is checked', 'read', 0],
      ['its key is read', 'lease', 0],
      ['it is registered', 'register', 0],
      ['its route is checked again', 'read', 1],
      ['its key is read again', 'lease', 1],
      ['its host is checked again', 'egress', 1],
    ])(
      'opens nothing when the work is released while %s',
      async (_case, wait, nth) => {
        const version = await saveKey('gw_key');
        const [reached, resume] = [signal(), signal()];
        on(wait, nth, () => {
          reached.fire();
          return resume.fired;
        });
        const opening = refusal(version, { gateway: UNNAMED_GATEWAY });
        await reached.fired;
        expect(h.broker.releaseHolder(HOLDER)).toBe(1);
        expect(await opening).toBe('closed');
        const late = jest.fn();
        h.during = late;
        resume.fire();
        await turn();
        expect(late).not.toHaveBeenCalled();
        expectRevoked();
        delete h.during;
        expect(await status(await open(version))).toBe(200);
      },
    );

    it.each<[string, string, () => unknown]>([
      [
        'the work is released',
        'closed',
        (): unknown => h.broker.releaseHolder(HOLDER),
      ],
      [
        'the sign-in is cleared',
        'gateway-unavailable',
        (): unknown => h.invalidateCustody(),
      ],
    ])(
      'leaves no route behind when %s at any point as it finishes opening',
      async (_case, reason, change): Promise<void> => {
        const version = await saveKey('gw_key');
        const outcomes = new Set<string>();
        for (let delay = 0; delay < 40; delay += 1) {
          const after = (ticks: number): void =>
            queueMicrotask(() => (ticks ? after(ticks - 1) : change()));
          on('egress', 1, () => after(delay));
          outcomes.add(await refusal(version));
          await turn();
          expect(h.broker.routeCount()).toBe(0);
          expect(h.registered.size).toBe(0);
        }
        expect(outcomes).toEqual(new Set(['opened', reason]));
      },
    );

    it.each<[string, string, () => void]>([
      [
        'the sign-in is cleared',
        'gateway-unavailable',
        (): void => h.invalidateCustody(),
      ],
      ['the host is blocked', 'egress-blocked', blockEgress],
    ])(
      'refuses to open when %s while the route is registered, and withdraws it',
      async (_case, reason, change) => {
        const version = await saveKey('gw_key');
        on('register', 0, change);
        expect(await refusal(version)).toBe(reason);
        expectRevoked();
      },
    );

    it.each<[string, number, () => Wait | null]>([
      [
        'its checkpoint',
        0,
        (): null => {
          h.refusal = 'opted-out';
          return null;
        },
      ],
      ['its host check', 0, (): Wait => 'egress'],
      [
        'the record of its refused key',
        1,
        (): Wait => {
          h.answer = refusedKey;
          return 'mark';
        },
      ],
    ])(
      'answers a request stuck on %s once the work is released',
      async (_case, sent, prepare) => {
        const stuck = signal();
        const park = (): Promise<void> => {
          stuck.fire();
          return never();
        };
        const route = await open(await saveKey('gw_key'), {
          checkpointBeforeRevoke: (blocker): Promise<void> => {
            h.checkpoints.push(blocker);
            return park();
          },
        });
        const wait = prepare();
        if (wait) on(wait, 0, park);
        const answered = status(route);
        await stuck.fired;
        expect(h.broker.releaseHolder(HOLDER)).toBe(1);
        expect(await answered).toBe(401);
        expect(h.sent).toHaveLength(sent);
        if (wait) expectRevoked();
        else expectRevoked('gateway');
      },
    );

    it('refuses to open while the local listener cannot start, and opens once it can', async () => {
      const version = await saveKey('gw_key');
      const listen = jest.spyOn(Server.prototype, 'listen');
      const failOnce = (before?: () => void): void => {
        listen.mockImplementationOnce(function (this: Server): Server {
          before?.();
          process.nextTick(() =>
            this.emit('error', new Error('listen EADDRNOTAVAIL')),
          );
          return this;
        });
      };
      try {
        failOnce();
        expect(await refusal(version)).toBe('gateway-unavailable');
        failOnce(() => h.broker.releaseHolder(HOLDER));
        expect(await refusal(version)).toBe('closed');
        await turn();
      } finally {
        listen.mockRestore();
      }
      expectRevoked();
      expect(await status(await open(version))).toBe(200);
    });

    it('hands out no key once an authorization is disposed, even one already being read', async () => {
      await saveKey('gw_key');
      const { custody } = h.target;
      const reading = signal();
      const port = createModelGatewayAuthorizationPort({
        custody: {
          authorize: (input) => custody.authorize(input),
          lease: async (input) => {
            await reading.fired;
            return custody.lease(input);
          },
          reject: (input) => custody.reject(input),
          onChange: (listener) => custody.onChange(listener),
        },
      });
      try {
        const authorization = await port.bind({
          ...TEAM,
          variant: 'account',
          expectedAccountId: ACCOUNT_ID,
        });
        const at = authorization.fence();
        const leasing = authorization.lease(at);
        authorization.dispose();
        expect(authorization.current(at)).toBe(false);
        reading.fire();
        expect(await leasing).toEqual({ kind: 'closed' });
        expect(await authorization.lease()).toEqual({ kind: 'closed' });
        expect(authorization.current(authorization.fence())).toBe(false);
      } finally {
        reading.fire();
        port.dispose();
      }
    });
  });
}
