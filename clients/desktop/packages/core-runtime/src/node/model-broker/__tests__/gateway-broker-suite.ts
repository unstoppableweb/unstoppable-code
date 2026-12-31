import { createHash } from 'node:crypto';
import {
  request as httpRequest,
  Server,
  type IncomingHttpHeaders,
} from 'node:http';
import { AI_CREDITS_CORRELATION_HEADER } from '@canopy/protocol';
import type { CloudAccountAuthority } from '../../cloud-account/authority';
import type { CloudAccountHeaderAuthorization } from '../../cloud-account/gateway-authorization';
import type { CloudAccountRecord } from '../../cloud-account/record';
import { MODEL_GATEWAY_CUSTODY_PURPOSE } from '../../vault/families';
import {
  ACCOUNT_ID,
  DEVICE_ORGANIZATION_ID,
  DEVICE_URL,
  entry,
  GATEWAY_URL,
  LITELLM_ID,
  ORGANIZATION_ID,
  OTHER_ACCOUNT_ID,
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
const governed = (slug: string, organizationId = ORGANIZATION_ID): string =>
  `${slug}@${organizationId}`;
const VAULT_IDENTITY = { brandId: 'canopy', build: 'development' };
const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly live: Headers;
  readonly signal: AbortSignal | null;
}

type Answer = (sent: Sent) => Promise<Response> | Response;

interface Harness {
  readonly target: Subject;
  readonly broker: DaemonGatewayModelBroker;
  readonly proxy: CodexGatewayProxyService;
  readonly sent: Sent[];
  readonly queries: DaemonGatewayRouteQuery[];
  readonly checkpoints: DaemonModelRouteBlocker[];
  answer: Answer;
  routing: {
    refusal: DaemonGatewayRouteUnavailable | null;
    blocked: Set<string>;
    remapped: Map<string, string>;
  };
  readonly checked: Array<readonly [string, string, string]>;
  egressBlocked: boolean;
  readonly egressChecks: string[];
  egressBlockedFrom: number;
  onLease?: () => void | Promise<void>;
  onLeaseAnswered?: () => void;
  onAuthorize?: () => void | Promise<void>;
  onRead?: () => void | Promise<void>;
  onEgress?: () => void | Promise<void>;
  onCustodyChange?: (deliver: () => void) => void;
  onReject?: () => void | Promise<void>;
  signIn(record: CloudAccountRecord | null): void;
  invalidateCustody(): void;
  changeDeviceUse(): void;
  dispose(): Promise<void>;
}

function okAnswer(sent: Sent): Response {
  if (sent.url.endsWith('/chat/completions'))
    return Response.json({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 0,
      model: 'bob',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  return Response.json({ ok: true });
}

async function harness(
  options: {
    readonly reserved?: boolean;
    readonly rejectFails?: boolean;
    readonly routeAuthority?: boolean;
  } = {},
): Promise<Harness> {
  const target = await subject(
    options.reserved === undefined ? {} : { reserved: options.reserved },
  );
  const authority = createDaemonGatewayRouteAuthority({
    cloudAccount: {
      read: () =>
        Promise.resolve(
          target.cloud.record
            ? {
                kind: 'ok',
                record: target.cloud.record,
                credentialGeneration: 1,
                sessionExpired: false,
              }
            : { kind: 'inactive' },
        ),
    },
    custody: target.custody,
  });
  const accountListeners = new Set<() => void>();
  const custodyListeners = new Set<() => void>();
  const deviceUseListeners = new Set<() => void>();
  const cloudAccount: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  > = {
    onAccountChanged: (listener) => {
      accountListeners.add(listener);
      return () => accountListeners.delete(listener);
    },
    onCustodyInvalidated: (listener) => {
      custodyListeners.add(listener);
      return () => custodyListeners.delete(listener);
    },
  };
  const sent: Sent[] = [];
  const queries: DaemonGatewayRouteQuery[] = [];
  const checkpoints: DaemonModelRouteBlocker[] = [];
  const proxy = new CodexGatewayProxyService({ retryDelaysMs: [1, 1, 1] });
  const state: Omit<Harness, 'broker'> = {
    proxy,
    target,
    sent,
    queries,
    checkpoints,
    answer: okAnswer,
    routing: { refusal: null, blocked: new Set(), remapped: new Map() },
    checked: [],
    egressBlocked: false,
    egressChecks: [],
    egressBlockedFrom: Infinity,
    signIn: (record) => {
      target.cloud.record = record;
      for (const listener of [...accountListeners]) listener();
    },
    invalidateCustody: () => {
      for (const listener of [...custodyListeners]) listener();
    },
    changeDeviceUse: () => {
      for (const listener of [...deviceUseListeners]) listener();
    },
    dispose: async () => {
      fetchSpy.mockRestore();
      await broker.shutdown();
      target.dispose();
    },
  };
  const fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input, init) => {
      const live = new Headers(init?.headers);
      const body = init?.body;
      const record: Sent = {
        url:
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        headers: Object.fromEntries(live),
        body:
          typeof body === 'string'
            ? body
            : body instanceof Uint8Array
              ? Buffer.from(body).toString('utf8')
              : '',
        live: init?.headers instanceof Headers ? init.headers : live,
        signal: init?.signal ?? null,
      };
      sent.push(record);
      return state.answer(record);
    });
  const broker = createDaemonGatewayModelBroker({
    proxy,
    custody: {
      authorize: (input) => {
        const pending = state.onAuthorize?.();
        return pending instanceof Promise
          ? pending.then(() => target.custody.authorize(input))
          : target.custody.authorize(input);
      },
      lease: (input) => {
        const pending = state.onLease?.();
        const read =
          pending instanceof Promise
            ? pending.then(() => target.custody.lease(input))
            : target.custody.lease(input);
        const answered = state.onLeaseAnswered;
        if (!answered) return read;
        delete state.onLeaseAnswered;
        return new Promise((resolve, reject) => {
          void read.then((leased) => {
            resolve(leased);
            queueMicrotask(answered);
          }, reject);
        });
      },
      reject: async (input): ReturnType<Subject['custody']['reject']> => {
        await state.onReject?.();
        return options.rejectFails
          ? { kind: 'writeFailed' }
          : target.custody.reject(input);
      },
      onChange: (listener) =>
        target.custody.onChange((change) => {
          const deliver = (): void => listener(change);
          if (state.onCustodyChange) state.onCustodyChange(deliver);
          else deliver();
        }),
    },
    cloudAccount,
    onDeviceUseChange: (listener) => {
      deviceUseListeners.add(listener);
      return (): void => {
        deviceUseListeners.delete(listener);
      };
    },
    routes: {
      read: async (query) => {
        queries.push(query);
        if (options.routeAuthority) return authority.read(query);
        const { refusal, blocked, remapped } = state.routing;
        await state.onRead?.();
        return refusal
          ? { kind: 'refused', reason: refusal }
          : {
              kind: 'routed',
              modelPolicy: (
                governedModelId,
                mode,
                upstreamModel,
              ): 'allowed' | 'blocked' => {
                state.checked.push([governedModelId, mode, upstreamModel]);
                return blocked.has(governedModelId) ||
                  (remapped.get(governedModelId) ?? upstreamModel) !==
                    upstreamModel
                  ? 'blocked'
                  : 'allowed';
              },
            };
      },
    },
    blockedByEgress: (baseUrl) => {
      const index = state.egressChecks.push(baseUrl) - 1;
      const blocked = state.egressBlocked || index >= state.egressBlockedFrom;
      const pending = state.onEgress?.();
      return pending instanceof Promise ? pending.then(() => blocked) : blocked;
    },
    bobUserAgent: BOB_USER_AGENT,
  });
  return Object.assign(state, { broker });
}

async function saveAccountKey(
  target: Subject,
  apiKey: string,
): Promise<string> {
  await expect(
    target.custody.save({
      organizationId: ORGANIZATION_ID,
      gatewayId: LITELLM_ID,
      baseUrlAtSave: GATEWAY_URL,
      apiKey,
      validated: true,
    }),
  ).resolves.toEqual({ kind: 'saved' });
  const leased = await target.custody.lease({
    organizationId: ORGANIZATION_ID,
    gatewayId: LITELLM_ID,
    baseUrl: GATEWAY_URL,
  });
  if (leased.kind !== 'available') throw new Error('No account key');
  return leased.credentialVersion;
}

async function savePersonalKey(
  target: Subject,
  gatewayId: string,
  apiKey: string,
): Promise<string> {
  await expect(
    target.custody.save({
      organizationId: PERSONAL_ORGANIZATION_ID,
      gatewayId,
      baseUrlAtSave: DEVICE_URL,
      apiKey,
      validated: true,
    }),
  ).resolves.toEqual({ kind: 'saved' });
  const leased = await target.custody.lease({
    organizationId: PERSONAL_ORGANIZATION_ID,
    gatewayId,
    baseUrl: DEVICE_URL,
  });
  if (leased.kind !== 'available') throw new Error('No Personal key');
  return leased.credentialVersion;
}

async function deviceRoute(
  h: Harness,
  apiKey: string,
  withModel = false,
): Promise<{ binding: DaemonGatewayRouteBinding; revision: string }> {
  h.target.cloud.record = null;
  const updated = await h.target.custody.updateDevice({
    expectedOrganizationId: DEVICE_ORGANIZATION_ID,
    expectedRevision: 'absent',
    baseUrl: `${DEVICE_URL}/v1/v1/v1`,
    ...(withModel && {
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
      enabled: true,
    }),
  });
  if (updated.kind !== 'ok') throw new Error('No device gateway');
  expect(updated.gateway.baseUrl).toBe(DEVICE_URL);
  await expect(
    h.target.custody.save({
      organizationId: DEVICE_ORGANIZATION_ID,
      baseUrlAtSave: `${DEVICE_URL}/v1`,
      apiKey,
    }),
  ).resolves.toEqual({ kind: 'saved' });
  const leased = await h.target.custody.lease({
    organizationId: DEVICE_ORGANIZATION_ID,
    baseUrl: DEVICE_URL,
  });
  if (leased.kind !== 'available') throw new Error('No device key');
  const model = governed(
    withModel ? 'device-sonnet' : SONNET,
    DEVICE_ORGANIZATION_ID,
  );

  return {
    revision: updated.gateway.revision,
    binding: {
      ...accountBinding(h, leased.credentialVersion),
      owner: 'personal',
      gateway: { kind: 'device', organizationId: DEVICE_ORGANIZATION_ID },
      baseUrl: DEVICE_URL,
      governedModelId: model,
      requestModels: { [SONNET]: model },
    },
  };
}

async function moveDevice(h: Harness, revision: string): Promise<void> {
  const moved = `${DEVICE_URL}/moved`;
  await expect(
    h.target.custody.updateDevice({
      expectedOrganizationId: DEVICE_ORGANIZATION_ID,
      expectedRevision: revision,
      baseUrl: `${moved}/v1/v1`,
    }),
  ).resolves.toMatchObject({ gateway: { baseUrl: moved } });
  await expect(
    h.target.custody.save({
      organizationId: DEVICE_ORGANIZATION_ID,
      baseUrlAtSave: `${moved}/v1`,
      apiKey: 'dev_moved_v1_key_0054',
    }),
  ).resolves.toEqual({ kind: 'saved' });
}

function accountBinding(
  h: Harness,
  credentialVersion: string,
  overrides: Partial<DaemonGatewayRouteBinding> = {},
): DaemonGatewayRouteBinding {
  return {
    holderId: 'execution-10600',
    owner: `org:${ORGANIZATION_ID}`,
    harness: 'claude',
    gateway: {
      kind: 'account',
      accountId: ACCOUNT_ID,
      organizationId: ORGANIZATION_ID,
      gatewayId: LITELLM_ID,
    },
    baseUrl: GATEWAY_URL,
    credentialVersion,
    governedModelId: governed(SONNET),
    requestModels: {
      [SONNET]: governed(SONNET),
      [HAIKU]: governed(HAIKU),
    },
    policyScope: 'owner',
    promptCachePassthrough: true,
    checkpointBeforeRevoke: (blocker) => {
      h.checkpoints.push(blocker);
      return Promise.resolve();
    },
    ...overrides,
  };
}

async function open(
  h: Harness,
  binding: DaemonGatewayRouteBinding,
): Promise<{ readonly baseUrl: string; readonly secret: string }> {
  const opened = await h.broker.openGatewayRoute(binding);
  if (opened.kind !== 'opened')
    throw new Error(`Route refused: ${opened.reason}`);
  return { baseUrl: opened.child.baseUrl, secret: opened.child.routeSecret };
}

function decodeAsDeclared(
  body: Buffer,
  contentType: string | undefined,
): string {
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '');
  return new TextDecoder(charset?.[1] ?? 'utf-8', { fatal: true }).decode(body);
}

function post(
  route: { readonly baseUrl: string; readonly secret: string },
  path: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
  onData?: (chunk: Buffer) => void,
): Promise<{
  readonly status: number;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
}> {
  const url = new URL(`${route.baseUrl}${path}`);
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const sending = httpRequest(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          authorization: 'Bearer canopy-loopback-broker',
          [LOOPBACK_BROKER_SECRET_HEADER]: route.secret,
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          onData?.(chunk);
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
            reject(
              new Error('The relayed body is not text in its charset', {
                cause: error,
              }),
            );
          }
        });
        response.on('error', reject);
      },
    );
    sending.on('error', reject);
    sending.end(payload);
  });
}

const messages = (model: string): unknown => ({
  model,
  max_tokens: 16,
  messages: [{ role: 'user', content: 'hello' }],
});
const responses = (model: string): unknown => ({ model, input: 'hello' });

const bobAccount = (): ReturnType<typeof entry> =>
  entry({
    policies: [
      { gatewayId: LITELLM_ID, baseUrl: GATEWAY_URL, gatewayKind: 'ibm-bob' },
    ],
  });
const sendMessage = (
  route: Parameters<typeof post>[0],
): ReturnType<typeof post> => post(route, '/v1/messages', messages(SONNET));
const splitEvent = (failed: string, cut: number): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller): void => {
        for (const part of [failed.slice(0, cut), failed.slice(cut)])
          controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

async function openAccount(h: Harness, key: string): ReturnType<typeof open> {
  return open(h, accountBinding(h, await saveAccountKey(h.target, key)));
}

export function registerGatewayBrokerSuite(): void {
  describe('daemon gateway broker (CAN-10600 G-4a)', () => {
    let h: Harness;
    afterEach(async () => {
      await h.dispose();
    });

    type Route = Awaited<ReturnType<typeof open>>;
    type Reply = Awaited<ReturnType<typeof post>>;
    const accountGateway = {
      kind: 'account',
      accountId: ACCOUNT_ID,
      organizationId: ORGANIZATION_ID,
    } as const;

    const team = {
      organizationId: ORGANIZATION_ID,
      gatewayId: LITELLM_ID,
      baseUrl: GATEWAY_URL,
    };
    const invalid = (): Response =>
      Response.json({ error: 'invalid key' }, { status: 401 });
    async function stalled(route: Route, status: number): Promise<void> {
      const blocked = Promise.withResolvers<void>();
      const prefix =
        status === 401 ? '{"error":"invalid_' : '{"code":"model_policy_';
      h.answer = async (sent): Promise<Response> => {
        if (status === 401)
          await saveAccountKey(h.target, 'gw_401_stall_next_0031');
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller): void {
                controller.enqueue(Buffer.from(prefix));
                sent.signal?.addEventListener('abort', () =>
                  controller.error(sent.signal?.reason),
                );
              },
              pull: (): void => blocked.resolve(),
            },
            { highWaterMark: 0 },
          ),
          { status, headers: { 'content-type': 'application/json' } },
        );
      };
      const cut = sendMessage(route);
      await blocked.promise;
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      h.broker.releaseHolder('execution-10600');
      const answer = await cut;
      expect(answer.status).toBe(502);
      expect(answer.body).not.toContain(
        status === 401 ? 'invalid_' : 'model_policy_',
      );
      expect(h.broker.routeCount()).toBe(0);
    }
    const eventHeaders = { 'content-type': 'text/event-stream' };
    const message: unknown = expect.any(String);
    const withheld = {
      type: 'error',
      error: { type: 'api_error', message },
    };
    function checkWithheld(reply: Reply, status: number, key: string): void {
      expect(reply.status).toBe(status);
      expect(reply.headers['content-type']).toBe('application/json');
      expect(JSON.parse(reply.body)).toEqual(withheld);
      expect(JSON.stringify(reply)).not.toContain(key);
    }
    function stream(
      route: Route,
      first: string,
      rest: string[],
      cut = false,
    ): Promise<Reply | void> {
      const seen = Promise.withResolvers<void>();
      const events = [first, ...rest];
      h.answer = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller): Promise<void> {
              const next = events.shift();
              if (next === undefined) return controller.close();
              if (next !== first) await seen.promise;
              controller.enqueue(Buffer.from(next));
            },
          }),
          { headers: eventHeaders },
        );
      let received = '';
      const reply = post(
        route,
        '/v1/messages',
        messages(SONNET),
        {},
        (chunk) => {
          received += chunk.toString('utf8');
          if (received.includes(first.split('\n')[0] ?? first)) seen.resolve();
        },
      );
      if (!cut) return reply;
      return expect(reply)
        .rejects.toThrow()
        .then(() => {
          expect(received).toBe(first);
        });
    }
    it('routes an account LiteLLM Claude route with the key only in authorization, the child attribution as main forwards it, and nothing of the Cloud or the loopback', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_litellm_key_0001');
      const baseUrl = `${GATEWAY_URL}/v1/`;
      const route = await open(h, accountBinding(h, version, { baseUrl }));
      const answered = await post(
        route,
        '/v1/messages?beta=true',
        messages(SONNET),
        {
          'anthropic-version': '2023-06-01',
          'x-canopy-workspace': 'workspace-one',
          'x-api-key': 'child-supplied-key',
        },
      );
      expect(answered.status).toBe(200);
      expect(h.sent).toHaveLength(1);
      const [sent] = h.sent;
      expect(sent?.url).toBe(`${GATEWAY_URL}/v1/messages?beta=true`);
      expect(sent?.headers).toMatchObject({
        authorization: 'Bearer gw_litellm_key_0001',
        'anthropic-version': '2023-06-01',
        'x-canopy-workspace': 'workspace-one',
      });
      expect(sent?.headers).not.toHaveProperty('x-api-key');
      expect(sent?.headers).not.toHaveProperty(LOOPBACK_BROKER_SECRET_HEADER);
      expect(sent?.headers).not.toHaveProperty('x-canopy-work-owner');
      const everything = JSON.stringify(sent?.headers);
      expect(everything).not.toContain(route.secret);
      expect(everything).not.toContain('csk_account_credential');
      expect(everything).not.toContain('canopy-loopback-broker');
      expect(h.queries.at(-1)).toEqual({
        owner: { kind: 'organization', organizationId: ORGANIZATION_ID },
        gateway: accountBinding(h, version).gateway,
        baseUrl: GATEWAY_URL,
        policyScope: 'owner',
      });
      const codex = await open(
        h,
        accountBinding(h, version, {
          baseUrl,
          harness: 'codex',
          holderId: 'codex',
        }),
      );
      await expect(
        post(codex, '/responses', responses(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.at(-1)?.url).toBe(`${GATEWAY_URL}/v1/responses`);
      expect(h.sent.at(-1)?.headers.authorization).toBe(
        'Bearer gw_litellm_key_0001',
      );
      expect(new Set(h.queries.map((query) => query.baseUrl))).toEqual(
        new Set([GATEWAY_URL]),
      );
      expect(new Set(h.egressChecks)).toEqual(new Set([GATEWAY_URL]));
    });

    it.each([
      ['claude', '/v1/messages', messages(SONNET)],
      ['codex', '/responses', responses(SONNET)],
    ] as const)(
      'presents an IBM Bob key only in x-api-key on a %s route, at its Chat Completions path, with none of the child headers',
      async (harnessName, path, body) => {
        h = await harness();
        h.target.cloud.record = bobAccount();
        const version = await saveAccountKey(h.target, 'gw_bob_key_0002');
        const route = await open(
          h,
          accountBinding(h, version, {
            harness: harnessName,
            gatewayKind: 'ibm-bob',
          }),
        );
        const answered = await post(route, path, body, {
          'x-canopy-workspace': 'workspace-one',
          'anthropic-version': '2023-06-01',
        });
        expect(answered.status).toBe(200);
        const [sent] = h.sent;
        expect(sent?.url).toBe(`${GATEWAY_URL}/v1/chat/completions`);
        expect(sent?.headers).toEqual({
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'user-agent': BOB_USER_AGENT,
          'x-api-key': 'gw_bob_key_0002',
        });
        expect(sent?.live.get('x-api-key')).toBeNull();
        expect(sent?.live.get('authorization')).toBeNull();
      },
    );

    it('redacts the Bob key from an error relayed after a retirement stripped it mid-flight', async () => {
      h = await harness();
      h.target.cloud.record = bobAccount();
      const version = await saveAccountKey(h.target, 'gw_bob_secret_0003');
      const route = await open(
        h,
        accountBinding(h, version, { gatewayKind: 'ibm-bob' }),
      );
      h.answer = (sent): Response => {
        h.signIn(bobAccount());
        expect(sent.live.get('x-api-key')).toBeNull();
        return Response.json(
          { error: { message: 'Key gw_bob_secret_0003 is not valid here.' } },
          { status: 400 },
        );
      };
      const answered = await sendMessage(route);
      expect(answered.status).toBe(400);
      expect(answered.body).not.toContain('gw_bob_secret_0003');
      expect(h.sent[0]?.headers['x-api-key']).toBe('gw_bob_secret_0003');
    });

    it('scrubs the leased key from every reply before the child sees it: an error of any size or a 401, a 200 body, an error event inside a 200 stream split across chunks, a header, and any JSON or URL escape', async () => {
      h = await harness();
      const key = 'gw_echo_secret_0025';
      const version = await saveAccountKey(h.target, key);
      const claude = await open(h, accountBinding(h, version));

      const filler = 'x'.repeat(70 * 1024);
      const hexKey = 'ab_percent_key_0055';
      const encoded = 'a=[redacted]&b=[redacted]&c=1';
      const rows: [string, number, string[], string, string?][] = [
        [
          key,
          400,
          [
            '{"error":{"message":"Key gw_echo_',
            'secret_0025 is not valid for gw_echo_secret_0025."}}',
          ],
          '{"error":{"message":"Key [redacted] is not valid for [redacted]."}}',
        ],
        [
          key,
          422,
          ['{"error":"' + filler, key + '"}'],
          '{"error":"' + filler + '[redacted]"}',
        ],
        [
          key,
          200,
          [JSON.stringify({ echoed: key })],
          '{"echoed":"[redacted]"}',
        ],
        [
          'gw/echo+secret_0026',
          400,
          [
            [
              '{"a":"Key gw\\/echo+secret_0026 is not valid."',
              '"b":"gw\\u002fecho+secret_0026"',
              '"c":"\\u0067w\\u002Fecho\\u002bsecret_0026"',
              '"d":"gw%2Fecho%2Bsecret_0026"',
              '"e":"gw%2fecho%2bsecret_0026"}',
            ].join(','),
          ],
          '{"a":"Key [redacted] is not valid.","b":"[redacted]","c":"[redacted]","d":"[redacted]","e":"[redacted]"}',
        ],
        [
          'gw echo secret 0042',
          400,
          [
            'error=invalid_key&key=gw+echo+secret+0042&also=gw%20echo+secret%200042',
          ],
          'error=invalid_key&key=[redacted]&also=[redacted]',
          'application/x-www-form-urlencoded',
        ],
        [hexKey, 400, ['a=%2' + hexKey + '&b=%' + hexKey + '&c=1'], encoded],
        [hexKey, 400, ['a=%2', hexKey + '&b=%', hexKey + '&c=1'], encoded],
      ];
      async function rotate(apiKey: string): Promise<Route> {
        const saved = await saveAccountKey(h.target, apiKey);
        return open(
          h,
          accountBinding(h, saved, { holderId: 'echo-' + h.sent.length }),
        );
      }
      async function checkReplies(): Promise<void> {
        let current = key,
          route = claude;
        for (const [
          apiKey,
          status,
          parts,
          body,
          type = 'application/json',
        ] of rows) {
          if (current !== apiKey) {
            route = await rotate(apiKey);
            current = apiKey;
          }
          h.answer = (): Response =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller): void {
                  for (const part of parts)
                    controller.enqueue(Buffer.from(part));
                  controller.close();
                },
              }),
              {
                status,
                headers: {
                  'content-type': type,
                  [AI_CREDITS_CORRELATION_HEADER]:
                    'echo-' + apiKey.replaceAll(' ', '+'),
                  'retry-after': '7',
                },
              },
            );
          const reply = await sendMessage(route);
          expect(reply).toMatchObject({ status, body });
          expect(reply.headers).not.toHaveProperty(
            AI_CREDITS_CORRELATION_HEADER,
          );
          expect(JSON.stringify(reply.headers)).not.toContain(apiKey);
          if (status !== 200) expect(reply.headers['retry-after']).toBe('7');
          expect(h.sent.at(-1)?.headers.authorization).toBe('Bearer ' + apiKey);
        }
      }
      const started =
        'event: message_start\ndata: {"type":"message_start"}\n\n';
      const failed = `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Key ${key} hit its limit."}}\n\n`;
      const cut = failed.indexOf(key) + 7;

      expect(
        await stream(claude, started, [
          failed.slice(0, cut),
          failed.slice(cut),
        ]),
      ).toMatchObject({
        status: 200,
        headers: eventHeaders,
        body: started + failed.replace(key, '[redacted]'),
      });
      await checkReplies();
      const fresh = await saveAccountKey(h.target, key);
      const codex = await open(
        h,
        accountBinding(h, fresh, { harness: 'codex', holderId: 'codex' }),
      );
      h.answer = (): Response =>
        Response.json(
          { error: { message: `Incorrect API key provided: ${key}` } },
          { status: 401 },
        );
      const rejected = await post(codex, '/responses', responses(SONNET));
      expect(rejected.status).toBe(401);
      expect(JSON.parse(rejected.body)).toEqual({
        error: { message: 'Incorrect API key provided: [redacted]' },
      });
      expect(h.sent.at(-1)?.url).toBe(`${GATEWAY_URL}/v1/responses`);

      const wideKey = 'gw_utf16_echo_0051';
      const wide = await rotate(wideKey);
      const utf16le = (text: string): Buffer => Buffer.from(text, 'utf16le');
      const utf16be = (text: string): Buffer => utf16le(text).swap16();
      const replies: (readonly [string, Buffer])[] = [];
      for (const [charset, encode] of [
        ['utf-16le', utf16le],
        ['utf-16be', utf16be],
      ] as const)
        for (const echoed of [wideKey, '\\u0067w_utf16%5Fecho_0051'])
          replies.push([
            `application/json; charset=${charset}`,
            encode(`{"error":"Key ${echoed} is wrong"}`),
          ]);
      replies.push(
        [
          'application/json; charset=utf-16le',
          Buffer.from(`{"error":"Key ${wideKey} is wrong"}`),
        ],
        [
          'text/plain; note="a;charset=utf-8"; charset=utf-16le',
          Buffer.from(`Key ${wideKey}!`),
        ],
        ['text/plain; charset=euc-jp', Buffer.from(`Key ${wideKey}!`)],
        [
          'text/plain',
          Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from(`Key ${wideKey}!`),
          ]),
        ],
      );
      for (const [contentType, reply] of replies) {
        h.answer = (): Response =>
          new Response(Uint8Array.from(reply), {
            status: 400,
            headers: { 'content-type': contentType },
          });

        checkWithheld(await sendMessage(wide), 400, wideKey);
      }
      h.answer = (): Response =>
        new Response(
          Uint8Array.from(Buffer.from('Clé ' + wideKey + ' refusée', 'latin1')),
          {
            status: 400,
            headers: { 'content-type': 'text/plain; charset=iso-8859-1' },
          },
        );
      expect(await sendMessage(wide)).toMatchObject({
        status: 400,
        body: 'Clé [redacted] refusée',
      });
    });

    it('withholds a reply holding a key too short to replace: an error keeps its status, a 200 answers 502, and a stream already relaying is cut', async () => {
      h = await harness();
      const key = 'gw_k07';
      const route = await openAccount(h, key);
      for (const [status, expected] of [
        [400, 400],
        [200, 502],
      ] as const) {
        h.answer = (): Response =>
          Response.json(
            status === 400 ? { error: key + ' is wrong' } : { echoed: key },
            { status },
          );
        checkWithheld(await sendMessage(route), expected, key);
      }
      h.answer = (): Response => Response.json({ echoed: 'gw_k08' });
      expect(await sendMessage(route)).toMatchObject({
        status: 200,
        body: '{"echoed":"gw_k08"}',
      });
      await stream(
        route,
        'event: ping\ndata: {"type":"ping"}\n\n',
        ['event: error\ndata: gw_k07\n\n'],
        true,
      );
    });

    it('scrubs several keys at every split of a reply, the longer one first', () => {
      const LONG = 'sk-first-key-and-more';
      const SHORT = 'sk-first-key';
      const OTHER = 'org-second-key';
      const text = `a ${LONG} b ${SHORT} c ${OTHER} d`;
      const clean = 'a [redacted] b [redacted] c [redacted] d';
      const scrubbed = (chunks: readonly Buffer[]): string => {
        const scrubber = presentedKeysScrubber(
          [SHORT, OTHER, '', LONG, SHORT],
          'application/json',
        );
        const parts: (Buffer | null)[] = [];
        for (const chunk of chunks) {
          const slices = scrubber.push(chunk);
          for (;;) {
            const step = slices.next();
            parts.push(step.value);
            if (step.done) break;
          }
        }
        parts.push(scrubber.end());
        return parts.map((part) => part?.toString('utf8') ?? 'null').join('');
      };
      const bytes = Buffer.from(text);
      for (let at = 0; at <= bytes.length; at += 1)
        expect(scrubbed([bytes.subarray(0, at), bytes.subarray(at)])).toBe(
          clean,
        );
      expect(scrubbed(Array.from(bytes, (value) => Buffer.from([value])))).toBe(
        clean,
      );
      const scrubber = presentedKeysScrubber([SHORT, OTHER]);
      expect(scrubber.holds(`x${OTHER}`)).toBe(true);
      expect(scrubber.holds('x')).toBe(false);
    });

    it('scrubs the Bob key from a translated success, as from its errors', async () => {
      h = await harness();
      h.target.cloud.record = bobAccount();
      const key = 'gw_bob_echo_0027';
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, key), {
          gatewayKind: 'ibm-bob',
        }),
      );
      h.answer = (): Response =>
        Response.json({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'bob',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `Your key is ${key}.` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      const answered = await sendMessage(route);
      expect(answered.status).toBe(200);
      expect(answered.body).not.toContain(key);
      expect(answered.body).toContain('Your key is [redacted].');
      expect(h.sent.at(-1)?.headers['x-api-key']).toBe(key);
    });

    it('scrubs a large reply that arrives whole without stalling the daemon, and stops scrubbing it once its route is released', async () => {
      h = await harness();
      const key = 'gw_large_reply_0042';
      const route = await openAccount(h, key);
      const content = 'g'.repeat(2 * 1024 * 1024);
      for (const release of [false, true]) {
        let turns = 0,
          counting = true;
        function tick(): void {
          if (!counting) return;
          if (++turns === 8 && release)
            h.broker.releaseHolder('execution-10600');
          setImmediate(tick);
        }
        h.answer = (): Response =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller): void {
                  setImmediate(tick);
                  controller.enqueue(Buffer.from(content + ' ' + key));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          );
        try {
          const reply = await post(
            route,
            '/v1/messages',
            messages(SONNET),
            {},
            () => {
              counting = false;
            },
          );
          if (release) {
            expect(reply.status).toBe(502);
            expect(reply.body).not.toContain('ggg');
            expect(reply.body).not.toContain(key);
            expect(turns).toBeLessThan(16);
            expect(h.broker.routeCount()).toBe(0);
          } else {
            expect(reply).toMatchObject({
              status: 200,
              body: content + ' [redacted]',
            });
            expect(turns).toBeGreaterThan(64);
          }
        } finally {
          counting = false;
        }
      }
    });

    it('relays a daemon route that does not opt in byte for byte, as the Cloud broker registers it: an echoing error past the buffer cap, a 401 and a 200; and relays none of a reply on a route that opts in without a captured key', async () => {
      h = await harness();
      const key = 'csk_cloud_echo_0028';
      const daemon: GatewayDaemonRoutePolicy = {
        clientSecret: 'cloud-route-secret-0028',
        preflight: () => Promise.resolve(true),
        admitModel: () => Promise.resolve(true),
        prepare: (): Promise<CloudAccountHeaderAuthorization> =>
          Promise.resolve({
            apply: (headers): void =>
              headers.set('authorization', `Bearer ${key}`),
            release: (): void => undefined,
          }),
        current: () => true,
        settled: () => Promise.resolve(),
        onPolicyRefusal: () => Promise.resolve(),
        onCredentialRejected: () => Promise.resolve(),
      };
      const lease = await h.proxy.registerRoute({
        daemon,
        sessionId: 'daemon-run:cloud-0028',
        upstreamUrl: GATEWAY_URL,
        allowedPaths: ['/v1/messages'],
        forwardCanopyHeaders: false,
      });
      const route = { baseUrl: lease.baseUrl, secret: daemon.clientSecret };
      const filler = 'x'.repeat(70 * 1024);
      for (const [status, body] of [
        [422, `{"error":"${filler}${key}"}`],
        [401, `{"error":"${filler}${key}"}`],
        [401, `{"error":"${key}"}`],
        [200, `{"echoed":"${key}"}`],
      ] as const) {
        h.answer = (): Response =>
          new Response(body, {
            status,
            headers: {
              'content-type': 'application/json',
              [AI_CREDITS_CORRELATION_HEADER]: `echo-${key}`,
            },
          });
        const answered = await post(route, '/v1/messages', messages(SONNET));
        expect(answered.status).toBe(status);
        expect(answered.body).toBe(body);
        expect(answered.headers[AI_CREDITS_CORRELATION_HEADER]).toBe(
          `echo-${key}`,
        );
      }
      expect(h.sent.at(-1)?.headers.authorization).toBe(`Bearer ${key}`);
      h.proxy.unregisterRoute(lease.routeId);

      const unkeyed: GatewayDaemonRoutePolicy = {
        ...daemon,
        clientSecret: 'unkeyed-route-secret-0028',
        prepare: (): Promise<CloudAccountHeaderAuthorization> =>
          Promise.resolve({
            apply: (): void => undefined,
            release: (): void => undefined,
          }),
      };
      const unkeyedLease = await h.proxy.registerRoute({
        daemon: unkeyed,
        sessionId: 'daemon-run:unkeyed-0028',
        upstreamUrl: GATEWAY_URL,
        allowedPaths: ['/v1/messages'],
        forwardCanopyHeaders: false,
        scrubPresentedKey: true,
      });
      h.answer = (): Response =>
        Response.json(
          { echoed: key },
          { headers: { [AI_CREDITS_CORRELATION_HEADER]: `echo-${key}` } },
        );
      const unkeyedAnswer = await post(
        { baseUrl: unkeyedLease.baseUrl, secret: unkeyed.clientSecret },
        '/v1/messages',
        messages(SONNET),
      );
      expect(unkeyedAnswer.status).toBe(502);
      expect(JSON.stringify(unkeyedAnswer)).not.toContain(key);
      expect(JSON.parse(unkeyedAnswer.body)).toMatchObject({
        error: {
          message:
            "Couldn't show the AI gateway's response. It may contain the gateway key.",
        },
      });
      h.proxy.unregisterRoute(unkeyedLease.routeId);
    });

    it("routes Personal work on the account's Personal gateway with that gateway's own key: a named gateway its own, an unnamed one the Personal default's, and no organization key", async () => {
      h = await harness();
      const organizationId = PERSONAL_ORGANIZATION_ID;
      h.target.cloud.record = entry({
        personalGateways: [PERSONAL_DEFAULT_ID, PERSONAL_OTHER_ID],
      });
      const orgKey = 'gw_org_key_0031';
      await saveAccountKey(h.target, orgKey);
      const first = 'gw_personal_default_0031',
        second = 'gw_personal_other_0031';
      const fallback = await savePersonalKey(
        h.target,
        PERSONAL_DEFAULT_ID,
        first,
      );
      const named = await savePersonalKey(h.target, PERSONAL_OTHER_ID, second);
      const model = governed(SONNET, organizationId);
      const workspace = { 'x-canopy-workspace': 'workspace-one' };
      for (const [kind, id, version, key, path] of [
        ['claude', PERSONAL_OTHER_ID, named, second, '/v1/messages'],
        ['codex', PERSONAL_DEFAULT_ID, fallback, first, '/responses'],
      ] as const) {
        const claude = kind === 'claude';
        const gateway = { ...accountGateway, organizationId };
        const route = await open(
          h,
          accountBinding(h, version, {
            harness: kind,
            holderId: kind,
            owner: 'personal',
            gateway: claude ? { ...gateway, gatewayId: id } : gateway,
            baseUrl: DEVICE_URL,
            governedModelId: model,
            requestModels: { [SONNET]: model },
          }),
        );
        const reply = await post(
          route,
          path,
          claude ? messages(SONNET) : responses(SONNET),
          claude ? workspace : {},
        );
        expect(reply.status).toBe(200);
        expect(h.sent.at(-1)).toMatchObject({
          url: DEVICE_URL + (claude ? path : '/v1/responses'),
          headers: { authorization: 'Bearer ' + key, ...(claude && workspace) },
        });
        expect(h.queries.at(-1)).toMatchObject({
          owner: { kind: 'personal' },
          gateway: { ...gateway, gatewayId: id },
          baseUrl: DEVICE_URL,
          policyScope: 'owner',
        });
      }
      const headers = JSON.stringify(h.sent.map((sent) => sent.headers));
      expect(headers).not.toContain(orgKey);
      expect(headers).not.toContain('csk_account_credential');
      expect(h.sent).toHaveLength(2);
    });

    it('routes the device gateway while the daemon is signed out, and refuses it once a sign-in adds a Personal organization', async () => {
      h = await harness();
      const { binding } = await deviceRoute(h, 'dev_device_key_0004');
      const route = await open(h, binding);
      expect((await sendMessage(route)).status).toBe(200);
      expect(h.sent[0]?.url).toBe(`${DEVICE_URL}/v1/messages`);
      expect(h.sent[0]?.headers.authorization).toBe(
        'Bearer dev_device_key_0004',
      );
      h.signIn(entry());
      const refused = await sendMessage(route);
      expect(refused.status).toBe(404);
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('revokes an account route after its checkpoint once the account switches, and sends nothing for the other account', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_switch_key_0006');
      const counts: number[] = [];
      const route = await open(
        h,
        accountBinding(h, version, {
          checkpointBeforeRevoke: (blocker) => {
            h.checkpoints.push(blocker);
            counts.push(h.broker.routeCount());
            return Promise.resolve();
          },
        }),
      );
      h.signIn(entry({ accountId: OTHER_ACCOUNT_ID }));
      const refused = await sendMessage(route);
      expect(refused.status).toBe(404);
      expect(h.sent).toHaveLength(0);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(counts).toEqual([1]);
      expect(h.broker.routeCount()).toBe(0);
      h.signIn(entry());
      await open(h, accountBinding(h, version, { holderId: 'cleared' }));
      h.invalidateCustody();
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.broker.routeCount('cleared')).toBe(0);
    });

    it('marks only the leased key on a 401: a key saved during the request keeps the route, a rejected one pauses it', async () => {
      h = await harness();
      const first = await saveAccountKey(h.target, 'gw_401_first_0007');
      const route = await open(h, accountBinding(h, first));
      h.answer = async (): Promise<Response> => {
        await saveAccountKey(h.target, 'gw_401_second_0007');
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 401 });
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      await expect(h.target.custody.status(team)).resolves.not.toHaveProperty(
        'lastError',
      );
      h.answer = okAnswer;
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer gw_401_first_0007',
        'Bearer gw_401_second_0007',
      ]);
      const before = h.sent.length;
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, first, { holderId: 'late' }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'identity-changed' });
      expect(h.broker.routeCount('late')).toBe(0);
      expect(h.sent).toHaveLength(before);
      h.answer = invalid;
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 401 });
      await expect(h.target.custody.status(team)).resolves.toHaveProperty(
        'lastError',
      );
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('pauses on a 401 when the account switches as the newer key that would keep the route is read', async () => {
      h = await harness();
      const first = await saveAccountKey(h.target, 'gw_401_switch_0061');
      const route = await open(h, accountBinding(h, first));
      let openAtSwitch: number | undefined;
      h.answer = async (): Promise<Response> => {
        await saveAccountKey(h.target, 'gw_401_switch_next_0061');
        h.onLeaseAnswered = (): void => {
          openAtSwitch = h.broker.routeCount();
          h.signIn(entry({ accountId: OTHER_ACCOUNT_ID }));
        };
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      expect((await sendMessage(route)).status).toBe(401);
      expect(openAtSwitch).toBe(1);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      expect((await sendMessage(route)).status).toBe(404);
      expect(h.sent).toHaveLength(1);
    });

    it("cuts off a 401's stalled body once the route it left open is released", async () => {
      h = await harness();
      await stalled(await openAccount(h, 'gw_401_stall_0031'), 401);
      expect(h.sent).toHaveLength(1);
    });

    it.each(['records a failure', 'throws'] as const)(
      'pauses on a 401 whose mark custody could not record (its write %s), instead of resending the rejected key',
      async (failure) => {
        h = await harness({ rejectFails: true });
        if (failure === 'throws')
          h.onReject = (): Promise<void> =>
            Promise.reject(new Error('vault write failed'));
        const version = await saveAccountKey(h.target, 'gw_401_unmarked_0012');
        const route = await open(h, accountBinding(h, version));
        h.answer = invalid;
        await expect(sendMessage(route)).resolves.toMatchObject({
          status: 401,
        });
        expect(h.checkpoints).toEqual(['gateway']);
        expect(h.broker.routeCount()).toBe(0);
        await expect(sendMessage(route)).resolves.toMatchObject({
          status: 404,
        });
        expect(h.sent).toHaveLength(1);
      },
    );

    it("marks a Bob key and pauses on a 401 whose body can't be read, while the edge's HTML 401 marks nothing, read or not", async () => {
      h = await harness();
      h.target.cloud.record = bobAccount();
      const route = await open(
        h,
        accountBinding(
          h,
          await saveAccountKey(h.target, 'gw_bob_401_cut_0052'),
          { gatewayKind: 'ibm-bob' },
        ),
      );
      const unread = (contentType: string): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller): void =>
              controller.error(new Error('connection reset')),
          }),
          { status: 401, headers: { 'content-type': contentType } },
        );
      const marked = async (): Promise<boolean> =>
        'lastError' in (await h.target.custody.status(team));
      h.answer = (): Response =>
        new Response('<!doctype html><title>Access denied</title>', {
          status: 401,
        });
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 403 });
      h.answer = (): Response => unread('text/html; charset=utf-8');
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 502 });
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      await expect(marked()).resolves.toBe(false);

      h.answer = (): Response => unread('application/json');
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 502 });
      await expect(marked()).resolves.toBe(true);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      await expect(sendMessage(route)).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(3);
    });

    it('never presents a 401-rejected key while custody writes its mark: a request that read the key before the 401 is refused, and so is its re-read; the 401 is still relayed when the mark throws', async () => {
      h = await harness();
      const route = await openAccount(h, 'gw_401_pending_0029');
      h.answer = invalid;
      const held = Promise.withResolvers<void>(),
        ready = Promise.withResolvers<void>();
      const marking = Promise.withResolvers<void>(),
        write = Promise.withResolvers<void>();
      h.onLease = (): void => {
        delete h.onLease;
        h.onEgress = (): Promise<void> => {
          delete h.onEgress;
          ready.resolve();
          return held.promise;
        };
      };
      h.onReject = (): Promise<void> => {
        marking.resolve();
        return write.promise;
      };
      const early = sendMessage(route);
      await ready.promise;
      const rejected = sendMessage(route);
      await marking.promise;
      held.resolve();
      try {
        expect((await early).status).toBe(404);
        expect(h.sent).toHaveLength(1);
        expect(h.checkpoints).toEqual(['gateway']);
      } finally {
        write.reject(new Error('vault write failed'));
      }
      expect((await rejected).status).toBe(401);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      expect(h.sent).toHaveLength(1);
    });

    it('relays a gateway 403 without marking the key or pausing the route', async () => {
      h = await harness();
      const route = await openAccount(h, 'gw_403_key_0008');
      const body = { code: 'model_policy_blocked', error: 'no' };
      h.answer = (): Response => Response.json(body, { status: 403 });
      const reply = await sendMessage(route);
      expect(reply.status).toBe(403);
      expect(JSON.parse(reply.body)).toEqual(body);
      expect(await h.target.custody.status(team)).not.toHaveProperty(
        'lastError',
      );
      h.answer = okAnswer;
      expect((await sendMessage(route)).status).toBe(200);
      await stalled(route, 403);
    });

    it("admits only the route's models, refuses a blocked sibling locally, and pauses on a policy that blocks the bound model", async () => {
      h = await harness();
      const route = await openAccount(h, 'gw_policy_key_0009');
      await expect(
        post(route, '/v1/messages', messages('anthropic/claude-opus-5')),
      ).resolves.toMatchObject({ status: 403 });
      h.routing.blocked.add(governed(HAIKU));
      await expect(
        post(route, '/v1/messages', messages(HAIKU)),
      ).resolves.toMatchObject({ status: 403 });
      expect(h.sent).toHaveLength(0);
      expect(h.broker.routeCount()).toBe(1);
      let reads = 0;
      h.onRead = (): void => {
        reads += 1;
        if (reads === 2) h.routing.blocked.add(governed(SONNET));
      };
      await expect(
        post(route, '/v1/messages', messages(HAIKU)),
      ).resolves.toMatchObject({ status: 403 });
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      delete h.onRead;
      expect((await sendMessage(route)).status).toBe(401);
      expect(h.sent).toHaveLength(0);
      expect(h.checkpoints).toEqual(['policy']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('governs each model by the slug launch bound it to, refusing an id the catalog since remapped', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_remap_key_0040');
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, version, {
            holderId: 'unbound',
            requestModels: { [HAIKU]: governed(HAIKU) },
          }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      expect(h.checked).toEqual([]);
      const route = await open(h, accountBinding(h, version));
      expect(h.checked).toContainEqual([governed(SONNET), 'admission', SONNET]);
      h.checked.length = 0;
      await expect(
        post(route, '/v1/messages', messages(HAIKU)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.checked).toContainEqual([
        governed(HAIKU),
        'presentation',
        HAIKU,
      ]);
      expect(h.checked).toContainEqual([
        governed(SONNET),
        'presentation',
        SONNET,
      ]);
      h.routing.remapped.set(governed(HAIKU), 'anthropic/claude-haiku-6');
      await expect(
        post(route, '/v1/messages', messages(HAIKU)),
      ).resolves.toMatchObject({ status: 403 });
      expect(h.broker.routeCount()).toBe(1);
      h.routing.remapped.set(governed(SONNET), 'anthropic/claude-sonnet-6');
      expect((await sendMessage(route)).status).toBe(401);
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['policy']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('never falls back when gateway opt-outs are unknown', async () => {
      const reason = 'opt-outs-unknown';
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_refused_key_0010');
      h.routing.refusal = reason;
      await expect(
        h.broker.openGatewayRoute(accountBinding(h, version)),
      ).resolves.toEqual({ kind: 'refused', reason });
      expect(h.broker.routeCount()).toBe(0);
      expect(h.sent).toHaveLength(0);
    });
    it('refuses an egress-blocked gateway, a blocked bound model, a mid-route refusal, and a signed-out account route', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_refusals_key_0011');
      const binding = accountBinding(h, version);
      async function refused(
        reason: string,
        patch: Partial<DaemonGatewayRouteBinding> = {},
      ): Promise<void> {
        expect(
          await h.broker.openGatewayRoute({ ...binding, ...patch }),
        ).toEqual({ kind: 'refused', reason });
      }
      h.egressBlocked = true;
      await refused('egress-blocked');
      h.egressBlocked = false;
      h.routing.blocked.add(governed(SONNET));
      await refused('policy');
      h.routing.blocked.clear();
      const route = await open(h, binding);
      h.routing.refusal = 'opted-out';
      expect((await sendMessage(route)).status).toBe(401);
      expect(h.checkpoints).toEqual(['gateway']);
      h.routing.refusal = null;
      h.signIn(null);
      await refused('account-changed', { holderId: 'out' });
      await refused('gateway-unavailable', { owner: 'someone-else' });
      h.signIn(entry());
      await refused('gateway-unavailable', {
        owner: 'org:' + DEVICE_ORGANIZATION_ID,
      });
      await refused('gateway-unavailable', {
        baseUrl: 'http://gateway.example.test',
      });
      expect(h.sent).toHaveLength(0);
      expect(h.broker.routeCount()).toBe(0);
    });

    it("routes a device gateway typed with repeated /v1 segments at the one endpoint they resolve to: its key, route and egress checks at that endpoint, main's upstream one /v1 under it, and a move to another endpoint drops the route (CAN-10708)", async () => {
      h = await harness();
      const { binding, revision } = await deviceRoute(
        h,
        'dev_stored_v1_key_0053',
      );
      const stored = DEVICE_URL;
      const claude = await open(h, binding);
      const codex = await open(h, {
        ...binding,
        harness: 'codex',
        holderId: 'codex',
      });
      expect((await sendMessage(claude)).status).toBe(200);
      await expect(
        post(codex, '/responses', responses(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.url)).toEqual([
        `${stored}/v1/messages`,
        `${stored}/v1/responses`,
      ]);
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer dev_stored_v1_key_0053',
        'Bearer dev_stored_v1_key_0053',
      ]);
      expect(new Set(h.queries.map((query) => query.baseUrl))).toEqual(
        new Set([stored]),
      );
      expect(new Set(h.egressChecks)).toEqual(new Set([stored]));
      const typed = await open(h, {
        ...binding,
        baseUrl: `${stored}/v1`,
        holderId: 'typed',
      });
      expect((await sendMessage(typed)).status).toBe(200);
      expect(h.sent.at(-1)?.url).toBe(`${stored}/v1/messages`);
      await moveDevice(h, revision);
      const sent = h.sent.length;
      expect((await sendMessage(typed)).status).toBe(404);
      expect(h.sent).toHaveLength(sent);
      expect(h.checkpoints).toEqual(['gateway']);
    });

    it("opens a device route at every spelling of its endpoint through the daemon's route authority and custody, repeated trailing /v1 segments included, and refuses another endpoint as moved (CAN-10708)", async () => {
      h = await harness({ routeAuthority: true });
      const key = 'dev_route_authority_key_0055';
      const { binding } = await deviceRoute(h, key, true);
      const device = (baseUrl: string): DaemonGatewayRouteBinding => ({
        ...binding,
        holderId: 'holder:' + baseUrl,
        baseUrl,
      });
      const stored = DEVICE_URL;
      const spellings = [
        stored,
        `${stored}/`,
        `${stored}/v1`,
        `${stored}/v1/v1/`,
        ` ${stored}/v1/v1/v1 `,
      ];
      for (const spelling of spellings) {
        const route = await open(h, device(spelling));
        await expect(sendMessage(route)).resolves.toMatchObject({
          status: 200,
        });
      }
      expect(h.sent.map((sent) => sent.url)).toEqual(
        spellings.map(() => `${stored}/v1/messages`),
      );
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual(
        spellings.map(() => 'Bearer dev_route_authority_key_0055'),
      );
      expect(new Set(h.queries.map((query) => query.baseUrl))).toEqual(
        new Set([stored]),
      );
      expect(new Set(h.egressChecks)).toEqual(new Set([stored]));
      for (const elsewhere of [
        `${stored}/v1/moved`,
        `${stored}/v2`,
        'https://moved.example.test/v1/v1',
      ])
        await expect(
          h.broker.openGatewayRoute(device(elsewhere)),
        ).resolves.toEqual({ kind: 'refused', reason: 'endpoint-changed' });
      expect(h.sent).toHaveLength(spellings.length);
      expect(h.broker.routeCount()).toBe(spellings.length);
      expect(h.checkpoints).toEqual([]);
    });

    it('re-checks egress after each attempt reads its key, right before the send: a host blocked after preflight, during the key read, before a retry, or before the re-lease after a 401 gets nothing more', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_egress_key_0014');
      for (const [holderId, status, allowed] of [
        ['ordinary', 200, 1],
        ['leasing', 0, 0],
        ['retry', 503, 1],
        ['rejected', 401, 1],
      ] as const) {
        h.egressBlockedFrom = Infinity;
        h.egressBlocked = false;
        const route = await open(h, accountBinding(h, version, { holderId }));
        const before = h.sent.length;
        if (status === 0)
          h.onLease = (): void => {
            h.egressBlocked = true;
          };
        else if (status === 503) {
          h.answer = (): Response =>
            Response.json({ error: 'busy' }, { status });
          h.egressBlockedFrom = h.egressChecks.length + 2;
        } else {
          if (status === 401)
            h.answer = async (): Promise<Response> => {
              await saveAccountKey(h.target, 'gw_egress_second_0014');
              return Response.json({ error: 'invalid key' }, { status });
            };
          expect((await sendMessage(route)).status).toBe(status);
          h.answer = okAnswer;
          h.egressBlockedFrom = h.egressChecks.length + 1;
        }
        expect((await sendMessage(route)).status).toBe(404);
        expect(h.sent).toHaveLength(before + allowed);
        expect(h.broker.routeCount(holderId)).toBe(0);
        delete h.onLease;
      }
      expect(h.checkpoints).toEqual(Array(4).fill('gateway'));
      expect(h.broker.routeCount()).toBe(0);
    });

    it('refuses every route while the custody rows are reserved, over the stored key that opens one when active', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_reserved_key_0015');
      const document = await h.target.accountDocument();
      const stored = await h.target.raw.account.resolve(
        MODEL_GATEWAY_CUSTODY_PURPOSE,
      );
      if (stored.kind !== 'available') throw new Error('No stored key');
      const material = Buffer.from(stored.material);
      stored.material.fill(0);
      await open(h, accountBinding(h, version));
      await h.dispose();

      h = await harness({ reserved: true });
      h.target.legacy.account = 'cipher:reserved';
      await expect(
        h.target.raw.account.importIfAbsent({
          source: VAULT_IDENTITY,
          legacyGeneration: sha256('cipher:reserved'),
          material,
        }),
      ).resolves.toEqual({ kind: 'committed' });
      expect(await h.target.accountDocument()).toEqual(document);
      await expect(
        h.target.custody.lease({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        }),
      ).resolves.toEqual({ kind: 'notServed' });
      await expect(
        h.broker.openGatewayRoute(accountBinding(h, version)),
      ).resolves.toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      expect(h.sent).toHaveLength(0);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('re-reads a refusal when an opt-in arrives while opening a route', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_optin_key_0022');
      h.routing.refusal = 'opted-out';
      h.onRead = (): void => {
        delete h.onRead;
        h.routing.refusal = null;
        h.changeDeviceUse();
      };
      const route = await open(h, accountBinding(h, version));
      expect((await sendMessage(route)).status).toBe(200);
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
    });
    it("honors an opt-out that lands during an attempt's route check: the route is read again, and nothing is sent", async () => {
      h = await harness();
      for (const stage of ['read', 'egress']) {
        const route = await openAccount(h, 'gw_optout_key_0016');
        let calls = 0;
        const change = (): void => {
          if (++calls !== 2) return;
          h.routing.refusal = 'opted-out';
          h.changeDeviceUse();
        };
        if (stage === 'read') h.onRead = change;
        else h.onEgress = change;
        expect((await sendMessage(route)).status).toBe(404);
        expect(h.sent).toHaveLength(0);
        expect(h.broker.routeCount()).toBe(0);
        delete h.onRead;
        delete h.onEgress;
        h.routing.refusal = null;
      }
      expect(h.checkpoints).toEqual(['gateway', 'gateway']);
    });

    it('keeps an open route on the gateway its admission resolved: a moved default never lends its key, and a gateway custody no longer resolves revokes the route', async () => {
      h = await harness();
      const both = (first: string, second: string): CloudAccountRecord =>
        entry({
          policies: [
            { gatewayId: first, baseUrl: GATEWAY_URL },
            { gatewayId: second, baseUrl: GATEWAY_URL },
          ],
        });
      h.target.cloud.record = both(LITELLM_ID, SIBLING_ID);
      const version = await saveAccountKey(h.target, 'gw_pinned_first_0017');
      await expect(
        h.target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: SIBLING_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_pinned_sibling_0017',
          validated: true,
        }),
      ).resolves.toEqual({ kind: 'saved' });
      const route = await open(
        h,
        accountBinding(h, version, {
          gateway: accountGateway,
        }),
      );
      await sendMessage(route);
      h.signIn(both(SIBLING_ID, LITELLM_ID));
      expect((await sendMessage(route)).status).toBe(200);
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer gw_pinned_first_0017',
        'Bearer gw_pinned_first_0017',
      ]);
      expect(h.queries.at(-1)?.gateway).toEqual({
        kind: 'account',
        accountId: ACCOUNT_ID,
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
      });
      h.signIn(
        entry({ policies: [{ gatewayId: SIBLING_ID, baseUrl: GATEWAY_URL }] }),
      );
      expect((await sendMessage(route)).status).toBe(404);
      expect(h.sent).toHaveLength(2);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it.each([false, true])(
      'binds an unnamed key to its gateway on rotation and revokes it on account change (changed=%s)',
      async (changed) => {
        h = await harness();
        h.target.cloud.record = entry({ policies: [{ baseUrl: GATEWAY_URL }] });
        const { custody } = h.target;
        const scope = { organizationId: ORGANIZATION_ID, baseUrl: GATEWAY_URL };
        const key = 'gw_unnamed_key_0019',
          next = 'gw_unnamed_rotated_0019';
        await custody.save({
          organizationId: ORGANIZATION_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: key,
          validated: true,
        });
        const lease = await custody.lease(scope);
        if (lease.kind !== 'available') throw new Error(lease.kind);
        expect(lease.rejection.gatewayId).toBeNull();
        if (!changed) h.target.cloud.record = entry();
        const route = await open(
          h,
          accountBinding(h, lease.credentialVersion, {
            gateway: accountGateway,
          }),
        );
        await sendMessage(route);
        if (changed) h.signIn(entry());
        else h.changeDeviceUse();
        await saveAccountKey(h.target, next);
        if (changed) {
          expect((await sendMessage(route)).status).toBe(404);
          expect(h.sent).toHaveLength(1);
          expect(h.checkpoints).toEqual(['gateway']);
        } else {
          expect((await sendMessage(route)).status).toBe(200);
          expect((await sendMessage(route)).status).toBe(200);
          expect(h.sent.map((s) => s.headers.authorization)).toEqual(
            [key, next, next].map((k) => 'Bearer ' + k),
          );
          expect(h.queries.at(-1)?.gateway).toEqual({
            ...accountGateway,
            gatewayId: LITELLM_ID,
          });
          expect(h.checkpoints).toEqual([]);
        }
      },
    );

    type OpenWait = 'egress' | 'authorize' | 'read' | 'lease' | 'register';

    function registrations(
      onRegister?: () => Promise<void> | undefined,
    ): () => void {
      const ids: string[] = [];
      const register = h.proxy.registerRoute.bind(h.proxy);
      jest.spyOn(h.proxy, 'registerRoute').mockImplementation(async (input) => {
        const lease = await register(input);
        ids.push(lease.routeId);
        await onRegister?.();
        return lease;
      });
      const unregister = jest.spyOn(h.proxy, 'unregisterRoute');
      return (): void => {
        expect(unregister.mock.calls).toEqual(ids.map((id) => [id]));
        expect(h.broker.routeCount()).toBe(0);
        expect(h.sent).toHaveLength(0);
        expect(h.checkpoints).toEqual([]);
      };
    }
    it.each<[string, OpenWait, number, string?]>([
      ['its egress check', 'egress', 0],
      ['the resolve of its unnamed gateway', 'authorize', 0],
      ['its route read', 'read', 0],
      ['its key lease', 'lease', 0],
      ['its proxy registration', 'register', 0],
      ['its final route read', 'read', 1],
      ['its final key lease', 'lease', 1],
      ['its final egress check', 'egress', 1],

      [
        'a custody clear at proxy registration',
        'register',
        0,
        'gateway-unavailable',
      ],
      [
        'an egress block at proxy registration',
        'register',
        0,
        'egress-blocked',
      ],
    ])(
      'refuses a route opening across %s and withdraws any proxy registration',
      async (_wait, kind, index, reason = 'closed') => {
        h = await harness();
        const version = await saveAccountKey(h.target, 'gw_pending_key_0018');
        const release = reason === 'closed';
        const binding = accountBinding(
          h,
          version,
          release ? { gateway: accountGateway } : {},
        );
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const waits: OpenWait[] = [];
        function park(wait: OpenWait): Promise<void> | undefined {
          waits.push(wait);
          if (
            wait !== kind ||
            waits.filter((item) => item === kind).length !== index + 1
          )
            return;
          reached.resolve();
          return resume.promise;
        }
        const withdrawn = registrations(() => park('register'));
        h.onEgress = (): Promise<void> | undefined => park('egress');
        h.onAuthorize = (): Promise<void> | undefined => park('authorize');
        h.onRead = (): Promise<void> | undefined => park('read');
        h.onLease = (): Promise<void> | undefined => park('lease');
        const opening = h.broker.openGatewayRoute(binding);
        await reached.promise;
        const refused = { kind: 'refused', reason };
        if (release) {
          h.broker.releaseHolder(binding.holderId);
          expect(await opening).toEqual(refused);
          const before = waits.slice();
          resume.resolve();
          await new Promise((resolve) => setImmediate(resolve));
          expect(waits).toEqual(before);
          withdrawn();
          await open(h, binding);
          expect(h.broker.routeCount(binding.holderId)).toBe(1);
        } else {
          if (reason === 'gateway-unavailable') h.invalidateCustody();
          else h.egressBlocked = true;
          resume.resolve();
          expect(await opening).toEqual(refused);
          withdrawn();
        }
      },
    );

    it.each([
      ['its preflight egress check', 'egress', 0],
      ["custody's mark of its 401", 'mark', 1],
      ['its checkpoint', 'checkpoint', 0],
    ] as const)(
      'answers an attempt waiting on %s once the holder is released',
      async (_wait, kind, sent) => {
        h = await harness();
        const version = await saveAccountKey(h.target, 'gw_attempt_wait_0059');
        const reached = Promise.withResolvers<void>();
        const park = (): Promise<void> => {
          reached.resolve();
          return new Promise<void>(() => undefined);
        };
        const binding = accountBinding(
          h,
          version,
          kind === 'checkpoint'
            ? {
                checkpointBeforeRevoke: (blocker): Promise<void> => {
                  h.checkpoints.push(blocker);
                  return park();
                },
              }
            : {},
        );
        const route = await open(h, binding);
        if (kind === 'egress') h.onEgress = park;
        else if (kind === 'mark') {
          h.answer = invalid;
          h.onReject = park;
        } else h.routing.refusal = 'opted-out';
        const answer = sendMessage(route);
        await reached.promise;
        if (kind === 'checkpoint') expect(h.broker.routeCount()).toBe(1);
        h.broker.releaseHolder(binding.holderId);
        expect((await answer).status).toBe(401);
        expect(h.checkpoints).toEqual(kind === 'checkpoint' ? ['gateway'] : []);
        expect(h.broker.routeCount()).toBe(0);
        expect(h.sent).toHaveLength(sent);
      },
    );

    it('keeps a route after a 401 only for a newer key on the endpoint it is pinned to: a device gateway typed with repeated /v1 segments, moved with a key saved there, before a late 401 pauses the route (CAN-10708)', async () => {
      h = await harness();
      const { binding, revision } = await deviceRoute(h, 'dev_pinned_key_0056');
      const stored = DEVICE_URL;
      const route = await open(h, { ...binding, baseUrl: `${stored}/v1` });
      h.answer = async (): Promise<Response> => {
        await moveDevice(h, revision);
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      expect((await sendMessage(route)).status).toBe(401);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      h.answer = okAnswer;
      expect((await sendMessage(route)).status).toBe(404);
      expect(h.sent.map((sent) => sent.url)).toEqual([`${stored}/v1/messages`]);
    });

    it("refuses an open whose loopback listener can't start as an unavailable gateway, or as the release that ended it first, and opens once the listener starts", async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_no_listener_0043');
      const listen = jest.spyOn(Server.prototype, 'listen');
      let failed = 0;
      const failListen = (before: () => void = (): void => undefined): void => {
        listen.mockImplementationOnce(function (this: Server): Server {
          before();
          process.nextTick(() => {
            failed += 1;
            this.emit('error', new Error('listen EADDRNOTAVAIL 127.0.0.1'));
          });
          return this;
        });
      };
      try {
        failListen();
        await expect(
          h.broker.openGatewayRoute(accountBinding(h, version)),
        ).resolves.toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
        expect(h.broker.routeCount()).toBe(0);
        failListen(() => h.broker.releaseHolder('execution-10600'));
        await expect(
          h.broker.openGatewayRoute(accountBinding(h, version)),
        ).resolves.toEqual({ kind: 'refused', reason: 'closed' });
        expect(failed).toBe(1);
        expect(h.broker.routeCount()).toBe(0);
        await new Promise((resolve) => setImmediate(resolve));
        expect(failed).toBe(2);
      } finally {
        listen.mockRestore();
      }
      expect(h.sent).toHaveLength(0);
      const route = await open(h, accountBinding(h, version));
      expect((await sendMessage(route)).status).toBe(200);
    });

    it('opens a route only in the step that finds its admission current: a key rotation announced between the final admission and the open refuses it, a device-use change there is admitted again, and a rotation announced once it opened is followed', async () => {
      h = await harness();
      let lastTick = 0,
        checks = 0;
      for (const holderId of ['late', 'gap', 'plain', 'opt-in']) {
        const rotate = holderId === 'late' || holderId === 'gap';
        const baseline = holderId === 'late' || holderId === 'plain';
        const version = await saveAccountKey(
          h.target,
          'gw_before_' + holderId + '_0032',
        );
        const next = 'gw_after_' + holderId + '_0032';
        const before = h.egressChecks.length;
        const held: (() => void)[] = [];
        const announce = (): void => {
          for (const deliver of held.splice(0)) deliver();
        };
        let settled = false;
        function count(tick: number): void {
          if (settled || tick > 1000 || h.broker.routeCount(holderId)) return;
          if (baseline) lastTick = tick;
          else if (tick === lastTick) {
            announce();
            if (!rotate) h.changeDeviceUse();
          }
          queueMicrotask(() => count(tick + 1));
        }
        h.onEgress = async (): Promise<void> => {
          if (h.egressChecks.length !== before + 2) return;
          if (rotate) {
            h.onCustodyChange = (deliver): void => {
              held.push(deliver);
            };
            h.target.clock.now += 1000;
            await saveAccountKey(h.target, next);
            delete h.onCustodyChange;
          }
          count(0);
        };
        const result = await h.broker.openGatewayRoute(
          accountBinding(h, version, { holderId }),
        );
        settled = true;
        delete h.onEgress;
        if (holderId === 'gap') {
          expect(result).toEqual({
            kind: 'refused',
            reason: 'identity-changed',
          });
          expect(h.broker.routeCount(holderId)).toBe(0);
          continue;
        }
        if (result.kind !== 'opened') throw new Error(result.reason);
        if (holderId === 'late') {
          announce();
          const { baseUrl, routeSecret: secret } = result.child;
          expect((await sendMessage({ baseUrl, secret })).status).toBe(200);
          expect(h.sent.at(-1)?.headers.authorization).toBe('Bearer ' + next);
        }
        if (holderId === 'plain') checks = h.egressChecks.length - before;
        if (holderId === 'opt-in')
          expect(h.egressChecks.length - before).toBe(checks + 1);
        expect(h.broker.routeCount(holderId)).toBe(1);
        h.broker.releaseHolder(holderId);
      }
      expect(h.checkpoints).toEqual([]);
      expect(h.sent).toHaveLength(1);
    });

    it('refuses an open whose holder is released, or whose custody is cleared, after its final admission opened the route but before the open returns, and withdraws its registration', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_cancelled_open_0033');
      const withdrawn = registrations();
      for (const [holderId, reason] of [
        ['kept', null],
        ['released', 'closed'],
        ['revoked', 'gateway-unavailable'],
      ] as const) {
        const final = h.egressChecks.length + 2;
        let watching = true;
        function watch(): void {
          if (!watching) return;
          if (!h.broker.routeCount(holderId)) {
            queueMicrotask(watch);
            return;
          }
          watching = false;
          if (holderId === 'revoked') h.invalidateCustody();
          else h.broker.releaseHolder(reason ? holderId : 'other');
        }
        h.onEgress = (): void => {
          if (h.egressChecks.length === final) watch();
        };
        try {
          const result = await h.broker.openGatewayRoute(
            accountBinding(h, version, { holderId }),
          );
          if (reason) expect(result).toEqual({ kind: 'refused', reason });
          else {
            expect(result.kind).toBe('opened');
            h.broker.releaseHolder(holderId);
          }
        } finally {
          watching = false;
          delete h.onEgress;
        }
      }
      await Promise.resolve();
      withdrawn();
    });

    it('scrubs a key as long as a save allows from a reply, whole or split across stream chunks', async () => {
      h = await harness();
      const key = `gw_${'0123456789abcdef'.repeat(1024)}`.slice(0, 16_384);
      const route = await openAccount(h, key);
      expect(h.sent).toHaveLength(0);
      h.answer = (): Response =>
        Response.json({ error: `Key ${key} is invalid.` }, { status: 400 });
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 400,
        body: '{"error":"Key [redacted] is invalid."}',
      });
      expect(h.sent.at(-1)?.headers.authorization).toBe(`Bearer ${key}`);
      const failed = `event: error\ndata: {"type":"error","error":{"message":"Key ${key} hit its limit."}}\n\n`;
      const cut = failed.indexOf(key) + 9_000;
      h.answer = (): Response => splitEvent(failed, cut);
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 200,
        body: failed.replace(key, '[redacted]'),
      });
    });

    it('scrubs a key ending in a backslash from JSON replies, its escape whole or split across stream chunks, and leaves them parseable', async () => {
      h = await harness();
      const key = 'gw_trailing_backslash_0041\\';
      const visible = 'gw_trailing_backslash_0041';
      const route = await openAccount(h, key);
      const echoed = {
        error: { message: `Key ${key}` },
        detail: `${key}\\ and ${key}" and ${key}`,
      };
      const scrubbed = {
        error: { message: 'Key [redacted]' },
        detail: '[redacted]\\ and [redacted]" and [redacted]',
      };
      h.answer = (): Response => Response.json(echoed, { status: 400 });
      const error = await sendMessage(route);
      expect(error.status).toBe(400);
      expect(error.body).not.toContain(visible);
      expect(JSON.parse(error.body)).toEqual(scrubbed);

      const payload = { type: 'error', error: { message: `Key ${key}` } };
      const failed = `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
      const cut = failed.indexOf(`${visible}\\\\`) + visible.length + 1;
      h.answer = (): Response => splitEvent(failed, cut);
      const streamed = await sendMessage(route);
      expect(streamed.status).toBe(200);
      expect(streamed.body).not.toContain(visible);
      const data = /^data: (.*)$/m.exec(streamed.body)?.[1];
      expect(JSON.parse(data ?? '')).toEqual({
        type: 'error',
        error: { message: 'Key [redacted]' },
      });

      h.answer = (): Response => new Response(`"${key}`, { status: 400 });
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 400,
        body: '"[redacted]',
      });

      h.answer = (): Response =>
        new Response(`Key ${key}é is wrong`, {
          status: 400,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 400,
        body: 'Key [redacted]é is wrong',
      });
    });

    it('never redacts from inside a JSON escape: the key after the escape letter of a `\\n` or behind an escaped backslash leaves the reply parseable, whole or split at the escape, and literal escapes beside the key survive', async () => {
      h = await harness();
      const key = 'n_echo_secret_0043';
      const route = await openAccount(h, key);
      const echoed = {
        error: { message: `Key ${key}.` },
        newline: `line\n_echo_secret_0043`,
        literal: `\\u006e_echo_secret_0043`,
        survives: `a\n${key}\\b`,
      };
      const scrubbed = {
        error: { message: 'Key [redacted].' },
        newline: 'line[redacted]',
        literal: '[redacted]',
        survives: 'a\n[redacted]\\b',
      };
      h.answer = (): Response => Response.json(echoed, { status: 400 });
      const whole = await sendMessage(route);
      expect(whole.status).toBe(400);
      expect(JSON.parse(whole.body)).toEqual(scrubbed);

      const failed = `event: error\ndata: ${JSON.stringify(echoed)}\n\n`;
      for (const at of ['line\\', 'literal":"\\', 'literal":"\\\\']) {
        const cut = failed.indexOf(at) + at.length;
        h.answer = (): Response => splitEvent(failed, cut);
        const streamed = await sendMessage(route);
        expect(streamed.status).toBe(200);
        const data = /^data: (.*)$/m.exec(streamed.body)?.[1];
        expect(JSON.parse(data ?? '')).toEqual(scrubbed);
      }
    });

    it('takes no lease for a route whose authorization is disposed while its key is read: its fence is no longer current, and the read answers closed', async () => {
      h = await harness();
      await saveAccountKey(h.target, 'gw_late_read_0044');
      let deferred = true;
      let readKey = (): void => undefined;
      const port = createModelGatewayAuthorizationPort({
        custody: {
          authorize: (input) => h.target.custody.authorize(input),
          lease: async (input) => {
            if (deferred)
              await new Promise<void>((resolve) => {
                readKey = resolve;
              });
            return h.target.custody.lease(input);
          },
          reject: (input) => h.target.custody.reject(input),
          onChange: (listener) => h.target.custody.onChange(listener),
        },
      });
      const authorization = await port.bind({
        variant: 'account',
        expectedAccountId: ACCOUNT_ID,
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
        baseUrl: GATEWAY_URL,
      });
      const at = authorization.fence();
      const leasing = authorization.lease(at);
      authorization.dispose();
      expect(authorization.current(at)).toBe(false);
      readKey();
      await expect(leasing).resolves.toEqual({ kind: 'closed' });
      deferred = false;
      await expect(authorization.lease()).resolves.toEqual({ kind: 'closed' });
      expect(authorization.current(authorization.fence())).toBe(false);
      port.dispose();
    });

    it("withholds a reply it can't scrub in bounded work, whole or trickled, from a long key that overlaps itself, yet redacts that key echoed and relays a reply that only repeats a key's start", async () => {
      h = await harness();
      const key = `${'a'.repeat(16_383)}b`;
      const route = await openAccount(h, key);
      h.answer = (): Response =>
        Response.json({ error: `Key ${key} is invalid.` }, { status: 400 });
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 400,
        body: '{"error":"Key [redacted] is invalid."}',
      });
      h.answer = (): Response => Response.json({ echoed: 'a'.repeat(65_536) });
      checkWithheld(await sendMessage(route), 502, key);
      let pulled = 0;
      h.answer = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller): void => {
              pulled += 1;
              if (pulled > 8_193) return controller.close();
              controller.enqueue(
                new TextEncoder().encode(
                  pulled === 1 ? 'a'.repeat(16_383) : 'a',
                ),
              );
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      checkWithheld(await sendMessage(route), 502, key);
      expect(pulled).toBeLessThan(8_193);
      h.answer = okAnswer;
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 200,
        body: '{"ok":true}',
      });
      await saveAccountKey(h.target, 'AAgw_zero_run_key_0040');
      const zeros = JSON.stringify({ b64: 'A'.repeat(65_536) });
      h.answer = (): Response => new Response(zeros);
      await expect(sendMessage(route)).resolves.toMatchObject({
        status: 200,
        body: zeros,
      });
      expect(h.sent.at(-1)?.headers.authorization).toBe(
        'Bearer AAgw_zero_run_key_0040',
      );
      expect(h.broker.routeCount()).toBe(1);
    });
  });
}
