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
  type DaemonGatewayRouteOpen,
  type DaemonGatewayRouteQuery,
  type DaemonGatewayRouteUnavailable,
} from '../gateway-broker';
import {
  CodexGatewayProxyService,
  type GatewayDaemonRoutePolicy,
} from '../gateway-proxy';
import { createModelGatewayAuthorizationPort } from '../model-gateway-authorization';

/*
 * CAN-10600 (G-4a): the daemon's gateway broker over the real proxy and G-1's
 * custody, composed active over a real vault store. The child leg is
 * `node:http`; the gateway is a spy on the global `fetch` the proxy calls, so
 * every upstream URL and header set is captured as sent. Registered as a
 * fixture of the vault conformance golden, which calls it.
 */

/** A second gateway of the organization, routed at the same URL. */
const SIBLING_ID = '88888888-8888-4888-8888-888888888888';
/** The custody fixture's Personal organization, as its `entry` names it. */
const PERSONAL_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
/** Two Personal gateways, routed at the fixture's device URL. */
const PERSONAL_DEFAULT_ID = '99999999-9999-4999-8999-999999999999';
const PERSONAL_OTHER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BOB_USER_AGENT = 'IBM-Bob-Client (compatible; canopy-daemon-test)';
const SONNET = 'anthropic/claude-sonnet-5';
const HAIKU = 'anthropic/claude-haiku-5';
const governed = (slug: string, organizationId = ORGANIZATION_ID): string =>
  `${slug}@${organizationId}`;
/** The custody subject's composition identity and legacy-file generation, to seed its store. */
const VAULT_IDENTITY = { brandId: 'canopy', build: 'development' };
const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** The live header object, to see what a retirement left in it. */
  readonly live: Headers;
  /** The send's signal, for a reply body that a real fetch would cut off. */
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
  /** What the gateway answers next; a 200 by default. */
  answer: Answer;
  routing: {
    refusal: DaemonGatewayRouteUnavailable | null;
    blocked: Set<string>;
    /** The slug the catalog now maps a governed id to, where it moved. */
    remapped: Map<string, string>;
  };
  /** Each governed check the broker asked for: id, mode and bound slug. */
  readonly checked: Array<readonly [string, string, string]>;
  egressBlocked: boolean;
  /** Each egress check's URL, in order. */
  readonly egressChecks: string[];
  /** Blocks egress from this check (an index into `egressChecks`) on. */
  egressBlockedFrom: number;
  /** Runs as the broker reads a gateway key from custody; the read awaits it. */
  onLease?: () => void | Promise<void>;
  /**
   * Runs once, right after the port's step on the next custody read (its
   * fence check and answer), before the broker resumes on that answer.
   */
  onLeaseAnswered?: () => void;
  /** Runs as the broker resolves an unnamed gateway; the resolve awaits it. */
  onAuthorize?: () => void | Promise<void>;
  /** Runs during each route read, after its answer is taken. */
  onRead?: () => void | Promise<void>;
  /** Runs during each egress check, after its answer is taken; the check awaits it. */
  onEgress?: () => void | Promise<void>;
  /** Takes each custody change announcement in place of the broker's listener. */
  onCustodyChange?: (deliver: () => void) => void;
  /** Runs as the broker asks custody to mark a 401; the mark awaits it. */
  onReject?: () => void | Promise<void>;
  /** Replaces the daemon's account and announces it, as the authority does. */
  signIn(record: CloudAccountRecord | null): void;
  invalidateCustody(): void;
  /** Announces a change to this computer's gateway opt-outs. */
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
    /** Custody can't record a 401's mark (its vault write fails). */
    readonly rejectFails?: boolean;
  } = {},
): Promise<Harness> {
  const target = await subject(
    options.reserved === undefined ? {} : { reserved: options.reserved },
  );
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
            // Settled first, so the hook queues behind the port's step on it.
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

async function saveDeviceKey(target: Subject, apiKey: string): Promise<string> {
  await target.custody.updateDevice({
    expectedOrganizationId: DEVICE_ORGANIZATION_ID,
    expectedRevision: 'absent',
    baseUrl: DEVICE_URL,
  });
  await expect(
    target.custody.save({
      organizationId: DEVICE_ORGANIZATION_ID,
      baseUrlAtSave: DEVICE_URL,
      apiKey,
    }),
  ).resolves.toEqual({ kind: 'saved' });
  const leased = await target.custody.lease({
    organizationId: DEVICE_ORGANIZATION_ID,
    baseUrl: DEVICE_URL,
  });
  if (leased.kind !== 'available') throw new Error('No device key');
  return leased.credentialVersion;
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

/** A relayed body, as a child reads it: in its declared charset, UTF-8 by default. */
function decodeAsDeclared(
  body: Buffer,
  contentType: string | undefined,
): string {
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '');
  return new TextDecoder(charset?.[1] ?? 'utf-8', { fatal: true }).decode(body);
}

/** The harness child's request, over plain `node:http` (the gateway is the fetch spy). */
function post(
  route: { readonly baseUrl: string; readonly secret: string },
  path: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
  /** Each chunk as the child receives it. */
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

export function registerGatewayBrokerSuite(): void {
  describe('daemon gateway broker (CAN-10600 G-4a)', () => {
    let h: Harness;
    afterEach(async () => {
      await h.dispose();
    });

    it('routes an account LiteLLM Claude route with the key only in authorization, the child attribution as main forwards it, and nothing of the Cloud or the loopback', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_litellm_key_0001');
      const route = await open(h, accountBinding(h, version));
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
      // The route check ran for the owner, the gateway and its endpoint.
      expect(h.queries.at(-1)).toEqual({
        owner: { kind: 'organization', organizationId: ORGANIZATION_ID },
        gateway: accountBinding(h, version).gateway,
        baseUrl: GATEWAY_URL,
        policyScope: 'owner',
      });
      // The Codex route takes `/responses` under the gateway's `/v1`.
      const codex = await open(
        h,
        accountBinding(h, version, { harness: 'codex', holderId: 'codex' }),
      );
      await expect(
        post(codex, '/responses', responses(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.at(-1)?.url).toBe(`${GATEWAY_URL}/v1/responses`);
      expect(h.sent.at(-1)?.headers.authorization).toBe(
        'Bearer gw_litellm_key_0001',
      );
    });

    it.each([
      ['claude', '/v1/messages', messages(SONNET)],
      ['codex', '/responses', responses(SONNET)],
    ] as const)(
      'presents an IBM Bob key only in x-api-key on a %s route, at its Chat Completions path, with none of the child headers',
      async (harnessName, path, body) => {
        h = await harness();
        h.target.cloud.record = entry({
          policies: [
            {
              gatewayId: LITELLM_ID,
              baseUrl: GATEWAY_URL,
              gatewayKind: 'ibm-bob',
            },
          ],
        });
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
        // Settled: the request's headers no longer hold the key.
        expect(sent?.live.get('x-api-key')).toBeNull();
        expect(sent?.live.get('authorization')).toBeNull();
      },
    );

    it('redacts the Bob key from an error relayed after a retirement stripped it mid-flight', async () => {
      h = await harness();
      h.target.cloud.record = entry({
        policies: [
          {
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            gatewayKind: 'ibm-bob',
          },
        ],
      });
      const version = await saveAccountKey(h.target, 'gw_bob_secret_0003');
      const route = await open(
        h,
        accountBinding(h, version, { gatewayKind: 'ibm-bob' }),
      );
      h.answer = (sent): Response => {
        // The account changes while Bob answers: the lease is retired.
        h.signIn(
          entry({
            policies: [
              {
                gatewayId: LITELLM_ID,
                baseUrl: GATEWAY_URL,
                gatewayKind: 'ibm-bob',
              },
            ],
          }),
        );
        expect(sent.live.get('x-api-key')).toBeNull();
        return Response.json(
          { error: { message: 'Key gw_bob_secret_0003 is not valid here.' } },
          { status: 400 },
        );
      };
      const answered = await post(route, '/v1/messages', messages(SONNET));
      expect(answered.status).toBe(400);
      expect(answered.body).not.toContain('gw_bob_secret_0003');
      expect(h.sent[0]?.headers['x-api-key']).toBe('gw_bob_secret_0003');
    });

    it('scrubs the leased key from every reply before the child sees it: an error of any size or a 401, a 200 body, an error event inside a 200 stream split across chunks, a header, and any JSON or URL escape', async () => {
      h = await harness();
      const key = 'gw_echo_secret_0025';
      const version = await saveAccountKey(h.target, key);
      const claude = await open(h, accountBinding(h, version));
      const chunked = (status: number, parts: readonly string[]): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller): void => {
              for (const part of parts)
                controller.enqueue(new TextEncoder().encode(part));
              controller.close();
            },
          }),
          {
            status,
            headers: {
              'content-type': 'application/json',
              [AI_CREDITS_CORRELATION_HEADER]: `echo-${key}`,
              'retry-after': '7',
            },
          },
        );
      h.answer = (): Response =>
        chunked(400, [
          '{"error":{"message":"Key gw_echo_',
          'secret_0025 is not valid for gw_echo_secret_0025."}}',
        ]);
      const split = await post(claude, '/v1/messages', messages(SONNET));
      expect(split.status).toBe(400);
      expect(split.body).not.toContain(key);
      expect(JSON.parse(split.body)).toEqual({
        error: { message: 'Key [redacted] is not valid for [redacted].' },
      });
      // A header that echoes the key is dropped; the others are relayed.
      expect(split.headers).not.toHaveProperty(AI_CREDITS_CORRELATION_HEADER);
      expect(split.headers['retry-after']).toBe('7');
      expect(h.sent.at(-1)?.headers.authorization).toBe(`Bearer ${key}`);

      // An error past any buffer is scrubbed as it streams, the rest intact.
      const filler = 'x'.repeat(70 * 1024);
      h.answer = (): Response =>
        chunked(422, [`{"error":"${filler}`, `${key}"}`]);
      const large = await post(claude, '/v1/messages', messages(SONNET));
      expect(large.status).toBe(422);
      expect(large.body).toBe(`{"error":"${filler}[redacted]"}`);
      expect(large.headers['retry-after']).toBe('7');
      expect(JSON.stringify(large.headers)).not.toContain(key);

      // A success is scrubbed too.
      h.answer = (): Response => Response.json({ echoed: key });
      await expect(
        post(claude, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({
        status: 200,
        body: '{"echoed":"[redacted]"}',
      });

      // An error event inside a 200 stream, the key split across chunks. The
      // stream stays a stream: its first event reaches the child before the
      // gateway sends the next.
      const started =
        'event: message_start\ndata: {"type":"message_start"}\n\n';
      const failed = `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Key ${key} hit its limit."}}\n\n`;
      const cut = failed.indexOf(key) + 7;
      let childSawStart = (): void => undefined;
      const sawStart = new Promise<void>((resolve) => {
        childSawStart = resolve;
      });
      const events = [started, failed.slice(0, cut), failed.slice(cut)];
      h.answer = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: async (controller): Promise<void> => {
              const next = events.shift();
              if (next === undefined) return controller.close();
              if (next !== started) await sawStart;
              controller.enqueue(new TextEncoder().encode(next));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      let received = '';
      const streamed = await post(
        claude,
        '/v1/messages',
        messages(SONNET),
        {},
        (chunk) => {
          received += chunk.toString('utf8');
          if (received.includes('message_start')) childSawStart();
        },
      );
      expect(streamed.status).toBe(200);
      expect(streamed.headers['content-type']).toBe('text/event-stream');
      expect(streamed.body).toBe(
        `${started}${failed.replace(key, '[redacted]')}`,
      );

      // A Codex 401 that echoes the key: relayed scrubbed, and the key marked.
      const codex = await open(
        h,
        accountBinding(h, version, { harness: 'codex', holderId: 'codex' }),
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

      // Any JSON string escape of any of its characters, or percent-encoding
      // in either case, is still the key.
      const escapedKey = 'gw/echo+secret_0026';
      const escaped = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, escapedKey), {
          holderId: 'escaped',
        }),
      );
      h.answer = (): Response =>
        new Response(
          [
            '{"a":"Key gw\\/echo+secret_0026 is not valid."',
            '"b":"gw\\u002fecho+secret_0026"',
            '"c":"\\u0067w\\u002Fecho\\u002bsecret_0026"',
            '"d":"gw%2Fecho%2Bsecret_0026"',
            '"e":"gw%2fecho%2bsecret_0026"}',
          ].join(','),
          { status: 400 },
        );
      await expect(
        post(escaped, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({
        status: 400,
        body: '{"a":"Key [redacted] is not valid.","b":"[redacted]","c":"[redacted]","d":"[redacted]","e":"[redacted]"}',
      });

      // Form-encoded, a space is `+`: a key with spaces echoed in a form
      // body or a header is still the key.
      const spacedKey = 'gw echo secret 0042';
      const spaced = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, spacedKey), {
          holderId: 'spaced',
        }),
      );
      h.answer = (): Response =>
        new Response(
          'error=invalid_key&key=gw+echo+secret+0042&also=gw%20echo+secret%200042',
          {
            status: 400,
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              [AI_CREDITS_CORRELATION_HEADER]: 'echo-gw+echo+secret+0042',
              'retry-after': '7',
            },
          },
        );
      const form = await post(spaced, '/v1/messages', messages(SONNET));
      expect(form.status).toBe(400);
      expect(form.body).toBe(
        'error=invalid_key&key=[redacted]&also=[redacted]',
      );
      expect([...new URLSearchParams(form.body).values()]).not.toContain(
        spacedKey,
      );
      expect(form.headers).not.toHaveProperty(AI_CREDITS_CORRELATION_HEADER);
      expect(form.headers['retry-after']).toBe('7');
      expect(h.sent.at(-1)?.headers.authorization).toBe(`Bearer ${spacedKey}`);

      // `[redacted]` is text only for a UTF-8 form of the key in a UTF-8 or
      // single-byte reply: any other echo withholds the reply.
      const wideKey = 'gw_utf16_echo_0051';
      const wide = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, wideKey), {
          holderId: 'wide',
        }),
      );
      const withheld = {
        type: 'error',
        error: {
          type: 'api_error',
          message:
            "Couldn't show the AI gateway's response. It may contain the gateway key.",
        },
      };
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
      // The key's UTF-8 bytes in a reply that isn't UTF-8 or single-byte,
      // by any charset it names or its mark.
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
        const answered = await post(wide, '/v1/messages', messages(SONNET));
        expect(answered.status).toBe(400);
        expect(answered.headers['content-type']).toBe('application/json');
        expect(JSON.parse(answered.body)).toEqual(withheld);
      }
      // A single-byte reply is still redacted in place.
      h.answer = (): Response =>
        new Response(
          Uint8Array.from(Buffer.from(`Clé ${wideKey} refusée`, 'latin1')),
          {
            status: 400,
            headers: { 'content-type': 'text/plain; charset=iso-8859-1' },
          },
        );
      await expect(
        post(wide, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 400, body: 'Clé [redacted] refusée' });

      // A key starting inside a percent escape takes the whole escape, so
      // the form stays decodable, whole or split at the escape.
      const hexKey = 'ab_percent_key_0055';
      const hex = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, hexKey), {
          holderId: 'hex',
        }),
      );
      for (const parts of [
        [`a=%2${hexKey}&b=%${hexKey}&c=1`],
        ['a=%2', `${hexKey}&b=%`, `${hexKey}&c=1`],
      ]) {
        h.answer = (): Response => chunked(400, parts);
        const answered = await post(hex, '/v1/messages', messages(SONNET));
        expect(answered.body).toBe('a=[redacted]&b=[redacted]&c=1');
        expect(() => decodeURIComponent(answered.body)).not.toThrow();
      }
    });

    it('withholds a reply holding a key too short to replace: an error keeps its status, a 200 answers 502, and a stream already relaying is cut', async () => {
      h = await harness();
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, 'gw_k07')),
      );
      const withheld = {
        type: 'error',
        error: {
          type: 'api_error',
          message:
            "Couldn't show the AI gateway's response. It may contain the gateway key.",
        },
      };
      h.answer = (): Response =>
        Response.json({ error: 'gw_k07 is wrong' }, { status: 400 });
      const error = await post(route, '/v1/messages', messages(SONNET));
      expect(error.status).toBe(400);
      expect(JSON.parse(error.body)).toEqual(withheld);
      h.answer = (): Response => Response.json({ echoed: 'gw_k07' });
      const success = await post(route, '/v1/messages', messages(SONNET));
      expect(success.status).toBe(502);
      expect(JSON.parse(success.body)).toEqual(withheld);
      // A reply without the key is relayed as it came.
      h.answer = (): Response => Response.json({ echoed: 'gw_k08' });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200, body: '{"echoed":"gw_k08"}' });

      const ping = 'event: ping\ndata: {"type":"ping"}\n\n';
      let childSawPing = (): void => undefined;
      const sawPing = new Promise<void>((resolve) => {
        childSawPing = resolve;
      });
      const events = [ping, 'event: error\ndata: gw_k07\n\n'];
      h.answer = (): Response =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: async (controller): Promise<void> => {
              const next = events.shift();
              if (next === undefined) return controller.close();
              if (next !== ping) await sawPing;
              controller.enqueue(new TextEncoder().encode(next));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      let received = '';
      await expect(
        post(route, '/v1/messages', messages(SONNET), {}, (chunk) => {
          received += chunk.toString('utf8');
          if (received.includes('ping')) childSawPing();
        }),
      ).rejects.toThrow();
      expect(received).toBe(ping);
    });

    it('scrubs the Bob key from a translated success, as from its errors', async () => {
      h = await harness();
      h.target.cloud.record = entry({
        policies: [
          {
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            gatewayKind: 'ibm-bob',
          },
        ],
      });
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
      const answered = await post(route, '/v1/messages', messages(SONNET));
      expect(answered.status).toBe(200);
      expect(answered.body).not.toContain(key);
      expect(answered.body).toContain('Your key is [redacted].');
      expect(h.sent.at(-1)?.headers['x-api-key']).toBe(key);
    });

    it('scrubs a large reply that arrives whole without stalling the daemon, and stops scrubbing it once its route is released', async () => {
      h = await harness();
      const key = 'gw_large_reply_0042';
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, key)),
      );
      // Every byte could begin the key, the scrubber's costliest text, in one
      // chunk, as a translated Bob reply arrives.
      const content = 'g'.repeat(2 * 1024 * 1024);
      /**
       * Event-loop turns from the proxy reading the reply to the child's
       * first byte, the scrub between them; `onTurn` runs on each.
       */
      const scrubTurns = async (
        onTurn: (turns: number) => void = (): void => undefined,
      ): Promise<{
        readonly turns: number;
        readonly answered: Awaited<ReturnType<typeof post>>;
      }> => {
        let read = false;
        let turns = 0;
        let counting = true;
        h.answer = (): Response =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull: (controller): void => {
                  read = true;
                  controller.enqueue(Buffer.from(`${content} ${key}`));
                  controller.close();
                },
              },
              // Pulled by the proxy's read, not when the reply is made.
              { highWaterMark: 0 },
            ),
          );
        const tick = (): void => {
          if (!counting) return;
          if (read) {
            turns += 1;
            onTurn(turns);
          }
          setImmediate(tick);
        };
        setImmediate(tick);
        try {
          const answered = await post(
            route,
            '/v1/messages',
            messages(SONNET),
            {},
            (): void => {
              counting = false;
            },
          );
          return { turns, answered };
        } finally {
          counting = false;
        }
      };
      const whole = await scrubTurns();
      expect(whole.answered.status).toBe(200);
      expect(whole.answered.body).not.toContain(key);
      expect(whole.answered.body).toBe(`${content} [redacted]`);
      // A slice of the reply per turn; scrubbed at once, it takes a handful.
      expect(whole.turns).toBeGreaterThan(64);

      // Released while its reply is scrubbed: the rest isn't scrubbed or
      // relayed. As any reply read cut short before its headers, the child
      // gets the proxy's error.
      const released = await scrubTurns((turns) => {
        if (turns === 8) h.broker.releaseHolder('execution-10600');
      });
      expect(released.answered.status).toBe(502);
      expect(released.answered.body).not.toContain('ggg');
      expect(released.turns).toBeLessThan(16);
      expect(h.broker.routeCount()).toBe(0);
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

      // A route that opts in but captured no key relays none of the reply.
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
      h.target.cloud.record = entry({
        personalGateways: [PERSONAL_DEFAULT_ID, PERSONAL_OTHER_ID],
      });
      await saveAccountKey(h.target, 'gw_org_key_0031');
      const defaultVersion = await savePersonalKey(
        h.target,
        PERSONAL_DEFAULT_ID,
        'gw_personal_default_0031',
      );
      const otherVersion = await savePersonalKey(
        h.target,
        PERSONAL_OTHER_ID,
        'gw_personal_other_0031',
      );
      const personal = (
        credentialVersion: string,
        overrides: Partial<DaemonGatewayRouteBinding> = {},
      ): DaemonGatewayRouteBinding =>
        accountBinding(h, credentialVersion, {
          owner: 'personal',
          gateway: {
            kind: 'account',
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
          },
          baseUrl: DEVICE_URL,
          governedModelId: governed(SONNET, PERSONAL_ORGANIZATION_ID),
          requestModels: {
            [SONNET]: governed(SONNET, PERSONAL_ORGANIZATION_ID),
          },
          ...overrides,
        });
      const named = await open(
        h,
        personal(otherVersion, {
          holderId: 'named',
          gateway: {
            kind: 'account',
            accountId: ACCOUNT_ID,
            organizationId: PERSONAL_ORGANIZATION_ID,
            gatewayId: PERSONAL_OTHER_ID,
          },
        }),
      );
      await expect(
        post(named, '/v1/messages', messages(SONNET), {
          'x-canopy-workspace': 'workspace-one',
        }),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.at(-1)?.url).toBe(`${DEVICE_URL}/v1/messages`);
      expect(h.sent.at(-1)?.headers).toMatchObject({
        authorization: 'Bearer gw_personal_other_0031',
        'x-canopy-workspace': 'workspace-one',
      });
      expect(h.queries.at(-1)).toEqual({
        owner: { kind: 'personal' },
        gateway: {
          kind: 'account',
          accountId: ACCOUNT_ID,
          organizationId: PERSONAL_ORGANIZATION_ID,
          gatewayId: PERSONAL_OTHER_ID,
        },
        baseUrl: DEVICE_URL,
        policyScope: 'owner',
      });
      // Unnamed: pinned to the Personal default the account resolves.
      const unnamed = await open(
        h,
        personal(defaultVersion, { harness: 'codex', holderId: 'unnamed' }),
      );
      await expect(
        post(unnamed, '/responses', responses(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.at(-1)?.url).toBe(`${DEVICE_URL}/v1/responses`);
      expect(h.sent.at(-1)?.headers.authorization).toBe(
        'Bearer gw_personal_default_0031',
      );
      expect(h.queries.at(-1)?.gateway).toEqual({
        kind: 'account',
        accountId: ACCOUNT_ID,
        organizationId: PERSONAL_ORGANIZATION_ID,
        gatewayId: PERSONAL_DEFAULT_ID,
      });
      const everything = JSON.stringify(h.sent.map((sent) => sent.headers));
      expect(everything).not.toContain('gw_org_key_0031');
      expect(everything).not.toContain('csk_account_credential');
      expect(h.sent).toHaveLength(2);
    });

    it('routes the device gateway while the daemon is signed out, and refuses it once a sign-in adds a Personal organization', async () => {
      h = await harness();
      h.target.cloud.record = null;
      const version = await saveDeviceKey(h.target, 'dev_device_key_0004');
      const route = await open(h, {
        ...accountBinding(h, version),
        owner: 'personal',
        gateway: { kind: 'device', organizationId: DEVICE_ORGANIZATION_ID },
        baseUrl: DEVICE_URL,
        governedModelId: governed(SONNET, DEVICE_ORGANIZATION_ID),
        requestModels: { [SONNET]: governed(SONNET, DEVICE_ORGANIZATION_ID) },
      });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent[0]?.url).toBe(`${DEVICE_URL}/v1/messages`);
      expect(h.sent[0]?.headers.authorization).toBe(
        'Bearer dev_device_key_0004',
      );
      // The sign-in moves the device key out of reach: the step checkpoints.
      h.signIn(entry());
      const refused = await post(route, '/v1/messages', messages(SONNET));
      expect(refused.status).toBe(404);
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('follows a same-gateway key rotation mid-route, as main does, but opens only at the admitted generation', async () => {
      h = await harness();
      const first = await saveAccountKey(h.target, 'gw_rotate_first_0005');
      const route = await open(h, accountBinding(h, first));
      await post(route, '/v1/messages', messages(SONNET));
      const second = await saveAccountKey(h.target, 'gw_rotate_second_0005');
      expect(second).not.toBe(first);
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer gw_rotate_first_0005',
        'Bearer gw_rotate_second_0005',
      ]);
      // A launch admitted at the first key no longer opens.
      const before = h.sent.length;
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, first, { holderId: 'late' }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'identity-changed' });
      expect(h.broker.routeCount('late')).toBe(0);
      expect(h.sent).toHaveLength(before);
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
            // Still held while the step records its pause.
            counts.push(h.broker.routeCount());
            return Promise.resolve();
          },
        }),
      );
      h.signIn(entry({ accountId: OTHER_ACCOUNT_ID }));
      const refused = await post(route, '/v1/messages', messages(SONNET));
      expect(refused.status).toBe(404);
      expect(h.sent).toHaveLength(0);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(counts).toEqual([1]);
      expect(h.broker.routeCount()).toBe(0);
      // A Cloud custody clear withdraws account routes too.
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
      // The user saves a new key while the old one's 401 is on its way.
      h.answer = async (): Promise<Response> => {
        await saveAccountKey(h.target, 'gw_401_second_0007');
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      await expect(
        h.target.custody.status({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        }),
      ).resolves.not.toHaveProperty('lastError');
      h.answer = okAnswer;
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.at(-1)?.headers.authorization).toBe(
        'Bearer gw_401_second_0007',
      );
      // Now the current key is refused: it is marked and the step pauses.
      h.answer = (): Response =>
        Response.json({ error: 'invalid key' }, { status: 401 });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      await expect(
        h.target.custody.status({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        }),
      ).resolves.toHaveProperty('lastError');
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
        // The port leases the 401's re-read of the newer key, then the
        // account switches before the broker acts on that lease.
        h.onLeaseAnswered = (): void => {
          openAtSwitch = h.broker.routeCount();
          h.signIn(entry({ accountId: OTHER_ACCOUNT_ID }));
        };
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      // Landed while the 401's decision was still open.
      expect(openAtSwitch).toBe(1);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(1);
    });

    it("cuts off a 401's stalled body once the route it left open is released", async () => {
      h = await harness();
      const first = await saveAccountKey(h.target, 'gw_401_stall_0031');
      const route = await open(h, accountBinding(h, first));
      let stalled: (() => void) | undefined;
      const stalling = new Promise<void>((resolve) => {
        stalled = resolve;
      });
      // A key saved before the 401 keeps the route; its body then stalls.
      h.answer = async (sent): Promise<Response> => {
        await saveAccountKey(h.target, 'gw_401_stall_next_0031');
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              start: (controller): void => {
                controller.enqueue(Buffer.from('{"error":"invalid_'));
                sent.signal?.addEventListener('abort', () =>
                  controller.error(sent.signal?.reason),
                );
              },
              pull: (): void => stalled?.(),
            },
            // Pulled only once the proxy waits for the rest.
            { highWaterMark: 0 },
          ),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      };
      const cut = post(route, '/v1/messages', messages(SONNET));
      await stalling;
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      expect(h.broker.releaseHolder('execution-10600')).toBe(1);
      const answered = await cut;
      expect(answered.status).toBe(502);
      expect(answered.body).not.toContain('invalid_');
      expect(h.broker.routeCount()).toBe(0);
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
        h.answer = (): Response =>
          Response.json({ error: 'invalid key' }, { status: 401 });
        await expect(
          post(route, '/v1/messages', messages(SONNET)),
        ).resolves.toMatchObject({ status: 401 });
        expect(h.checkpoints).toEqual(['gateway']);
        expect(h.broker.routeCount()).toBe(0);
        await expect(
          post(route, '/v1/messages', messages(SONNET)),
        ).resolves.toMatchObject({ status: 404 });
        expect(h.sent).toHaveLength(1);
      },
    );

    it("marks a Bob key and pauses on a 401 whose body can't be read, while the edge's HTML 401 marks nothing, read or not", async () => {
      h = await harness();
      h.target.cloud.record = entry({
        policies: [
          {
            gatewayId: LITELLM_ID,
            baseUrl: GATEWAY_URL,
            gatewayKind: 'ibm-bob',
          },
        ],
      });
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
        'lastError' in
        (await h.target.custody.status({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        }));
      h.answer = (): Response =>
        new Response('<!doctype html><title>Access denied</title>', {
          status: 401,
        });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 403 });
      h.answer = (): Response => unread('text/html; charset=utf-8');
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 502 });
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      await expect(marked()).resolves.toBe(false);

      h.answer = (): Response => unread('application/json');
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 502 });
      await expect(marked()).resolves.toBe(true);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(3);
    });

    it('never presents a 401-rejected key while custody writes its mark: a request that read the key before the 401 is refused, and so is its re-read; the 401 is still relayed when the mark throws', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_401_pending_0029');
      const route = await open(h, accountBinding(h, version));
      h.answer = (): Response =>
        Response.json({ error: 'invalid key' }, { status: 401 });
      // The first request has read the key; its last egress check is held.
      let leased = false;
      let resumeEarly: (() => void) | undefined;
      const earlyHeld = new Promise<void>((held) => {
        h.onLease = (): void => {
          leased = true;
        };
        h.onEgress = (): Promise<void> | undefined =>
          leased && !resumeEarly
            ? new Promise<void>((resume) => {
                resumeEarly = resume;
                held();
              })
            : undefined;
      });
      // Another request's 401 arrives; custody's write of its mark is held,
      // then throws.
      let failMark: ((error: Error) => void) | undefined;
      const marking = new Promise<void>((started) => {
        h.onReject = (): Promise<void> | undefined =>
          failMark
            ? undefined
            : new Promise<void>((_finish, fail) => {
                failMark = fail;
                started();
              });
      });
      const early = post(route, '/v1/messages', messages(SONNET));
      let rejected: ReturnType<typeof post> | undefined;
      try {
        await earlyHeld;
        delete h.onLease;
        rejected = post(route, '/v1/messages', messages(SONNET));
        await marking;
        expect(h.sent).toHaveLength(1);
        resumeEarly?.();
        // Its lease was withdrawn, and the key it reads again is fenced: the
        // route pauses before anything more is sent.
        await expect(early).resolves.toMatchObject({ status: 404 });
        expect(h.sent).toHaveLength(1);
        expect(h.checkpoints).toEqual(['gateway']);
        failMark?.(new Error('vault write failed'));
        await expect(rejected).resolves.toMatchObject({ status: 401 });
        expect(h.checkpoints).toEqual(['gateway']);
        expect(h.broker.routeCount()).toBe(0);
        expect(h.sent).toHaveLength(1);
      } finally {
        // A failed expectation leaves nothing held for the teardown to cut.
        resumeEarly?.();
        failMark?.(new Error('vault write failed'));
        await Promise.allSettled([early, rejected]);
      }
    });

    it('relays a gateway 403 without marking the key or pausing the route', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_403_key_0008');
      const route = await open(h, accountBinding(h, version));
      h.answer = (): Response =>
        Response.json(
          { code: 'model_policy_blocked', error: 'no' },
          { status: 403 },
        );
      const refused = await post(route, '/v1/messages', messages(SONNET));
      expect(refused.status).toBe(403);
      expect(JSON.parse(refused.body)).toEqual({
        code: 'model_policy_blocked',
        error: 'no',
      });
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
      await expect(
        h.target.custody.status({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrl: GATEWAY_URL,
        }),
      ).resolves.not.toHaveProperty('lastError');
      h.answer = okAnswer;
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });

      // Released while a 403's body stalls: its read is cut off, as a real
      // fetch's is, rather than left open on the child and the gateway.
      let stalled: (() => void) | undefined;
      const stalling = new Promise<void>((resolve) => {
        stalled = resolve;
      });
      h.answer = (sent): Response =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start: (controller): void => {
                controller.enqueue(Buffer.from('{"code":"model_policy_'));
                sent.signal?.addEventListener('abort', () =>
                  controller.error(sent.signal?.reason),
                );
              },
              pull: (): void => stalled?.(),
            },
            // Pulled only once the proxy waits for the rest.
            { highWaterMark: 0 },
          ),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      const cut = post(route, '/v1/messages', messages(SONNET));
      await stalling;
      expect(h.broker.releaseHolder('execution-10600')).toBe(1);
      const answered = await cut;
      expect(answered.status).toBe(502);
      expect(answered.body).not.toContain('model_policy_');
      expect(h.broker.routeCount()).toBe(0);
    });

    it("admits only the route's models, refuses a blocked sibling locally, and pauses on a policy that blocks the bound model", async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_policy_key_0009');
      const route = await open(h, accountBinding(h, version));
      await expect(
        post(route, '/v1/messages', messages('anthropic/claude-opus-5')),
      ).resolves.toMatchObject({ status: 403 });
      h.routing.blocked.add(governed(HAIKU));
      await expect(
        post(route, '/v1/messages', messages(HAIKU)),
      ).resolves.toMatchObject({ status: 403 });
      expect(h.sent).toHaveLength(0);
      expect(h.broker.routeCount()).toBe(1);
      // The bound model blocked after preflight: the sibling's request is
      // still refused locally, and the route kept.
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
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      expect(h.sent).toHaveLength(0);
      expect(h.checkpoints).toEqual(['policy']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('governs each model by the slug launch bound it to, refusing an id the catalog since remapped', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_remap_key_0040');
      // A binding with no slug for its own model has nothing to govern it by.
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
      // A sibling remapped: refused locally, the route kept.
      h.routing.remapped.set(governed(HAIKU), 'anthropic/claude-haiku-6');
      await expect(
        post(route, '/v1/messages', messages(HAIKU)),
      ).resolves.toMatchObject({ status: 403 });
      expect(h.broker.routeCount()).toBe(1);
      // The bound model remapped: the route pauses on policy.
      h.routing.remapped.set(governed(SONNET), 'anthropic/claude-sonnet-6');
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['policy']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it.each([
      'gateway-unavailable',
      'account-changed',
      'opted-out',
      'opt-outs-unknown',
      'policy',
      'endpoint-changed',
    ] as const)(
      'refuses to open when the gateway no longer routes the work (%s), and never falls back',
      async (reason) => {
        h = await harness();
        const version = await saveAccountKey(h.target, 'gw_refused_key_0010');
        h.routing.refusal = reason;
        await expect(
          h.broker.openGatewayRoute(accountBinding(h, version)),
        ).resolves.toEqual({ kind: 'refused', reason });
        expect(h.broker.routeCount()).toBe(0);
        expect(h.sent).toHaveLength(0);
      },
    );

    it('refuses an egress-blocked gateway, a blocked bound model, a mid-route refusal, and a signed-out account route', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_refusals_key_0011');
      h.egressBlocked = true;
      await expect(
        h.broker.openGatewayRoute(accountBinding(h, version)),
      ).resolves.toEqual({ kind: 'refused', reason: 'egress-blocked' });
      h.egressBlocked = false;
      h.routing.blocked.add(governed(SONNET));
      await expect(
        h.broker.openGatewayRoute(accountBinding(h, version)),
      ).resolves.toEqual({ kind: 'refused', reason: 'policy' });
      h.routing.blocked.clear();
      const route = await open(h, accountBinding(h, version));
      h.routing.refusal = 'opted-out';
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      expect(h.checkpoints).toEqual(['gateway']);
      h.routing.refusal = null;
      h.signIn(null);
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, version, { holderId: 'out' }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'account-changed' });
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, version, { owner: 'someone-else' }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      // Another organization's work never runs on this organization's gateway.
      h.signIn(entry());
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, version, {
            owner: `org:${DEVICE_ORGANIZATION_ID}`,
          }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      await expect(
        h.broker.openGatewayRoute(
          accountBinding(h, version, {
            baseUrl: 'http://gateway.example.test',
          }),
        ),
      ).resolves.toEqual({ kind: 'refused', reason: 'gateway-unavailable' });
      expect(h.sent).toHaveLength(0);
      expect(h.broker.routeCount()).toBe(0);
    });

    it("routes a device gateway stored at a URL ending in /v1 as stored: its key, route and egress checks at that URL, and main's upstream under it", async () => {
      h = await harness();
      h.target.cloud.record = null;
      // Normalized once by the update's schema and once as it is written.
      const stored = `${DEVICE_URL}/v1`;
      const updated = await h.target.custody.updateDevice({
        expectedOrganizationId: DEVICE_ORGANIZATION_ID,
        expectedRevision: 'absent',
        baseUrl: `${DEVICE_URL}/v1/v1/v1`,
      });
      if (updated.kind !== 'ok') throw new Error('No device gateway');
      expect(updated.gateway.baseUrl).toBe(stored);
      await expect(
        // As typed: the save normalizes it once, to the stored URL.
        h.target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: `${stored}/v1`,
          apiKey: 'dev_stored_v1_key_0053',
        }),
      ).resolves.toEqual({ kind: 'saved' });
      const leased = await h.target.custody.lease({
        organizationId: DEVICE_ORGANIZATION_ID,
        baseUrl: stored,
      });
      if (leased.kind !== 'available') throw new Error('No device key');
      const device = (
        overrides: Partial<DaemonGatewayRouteBinding>,
      ): DaemonGatewayRouteBinding => ({
        ...accountBinding(h, leased.credentialVersion),
        owner: 'personal',
        gateway: { kind: 'device', organizationId: DEVICE_ORGANIZATION_ID },
        baseUrl: stored,
        governedModelId: governed(SONNET, DEVICE_ORGANIZATION_ID),
        requestModels: { [SONNET]: governed(SONNET, DEVICE_ORGANIZATION_ID) },
        ...overrides,
      });
      const claude = await open(h, device({}));
      const codex = await open(
        h,
        device({ harness: 'codex', holderId: 'codex' }),
      );
      await expect(
        post(claude, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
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
      // A URL that only normalizes to the stored one is sent under it too.
      const typed = await open(
        h,
        device({ baseUrl: `${stored}/v1`, holderId: 'typed' }),
      );
      await expect(
        post(typed, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.at(-1)?.url).toBe(`${stored}/v1/messages`);
      // Moved to the URL that route names, the device's key is saved for
      // another endpoint than the route sends under: it pauses instead.
      const moved = `${stored}/v1`;
      await expect(
        h.target.custody.updateDevice({
          expectedOrganizationId: DEVICE_ORGANIZATION_ID,
          expectedRevision: updated.gateway.revision,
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
      const sent = h.sent.length;
      await expect(
        post(typed, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(sent);
      expect(h.checkpoints).toEqual(['gateway']);
    });

    it('routes a gateway saved with its /v1/ at the normalized endpoint: one /v1 upstream, and the route, key and egress checks on the base', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_v1_base_key_0013');
      const base = `${GATEWAY_URL}/v1/`;
      const claude = await open(
        h,
        accountBinding(h, version, { baseUrl: base }),
      );
      const codex = await open(
        h,
        accountBinding(h, version, {
          baseUrl: base,
          harness: 'codex',
          holderId: 'codex',
        }),
      );
      await expect(
        post(claude, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      await expect(
        post(codex, '/responses', responses(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.url)).toEqual([
        `${GATEWAY_URL}/v1/messages`,
        `${GATEWAY_URL}/v1/responses`,
      ]);
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer gw_v1_base_key_0013',
        'Bearer gw_v1_base_key_0013',
      ]);
      expect(new Set(h.queries.map((query) => query.baseUrl))).toEqual(
        new Set([GATEWAY_URL]),
      );
      expect(new Set(h.egressChecks)).toEqual(new Set([GATEWAY_URL]));
    });

    it('re-checks egress after each attempt reads its key, right before the send: a host blocked after preflight, during the key read, before a retry, or before the re-lease after a 401 gets nothing more', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_egress_key_0014');
      const route = await open(h, accountBinding(h, version));
      // A request checks twice: in its preflight, then before its attempt.
      const opened = h.egressChecks.length;
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.egressChecks).toHaveLength(opened + 2);
      // Preflight passes; the attempt's check withdraws the route.
      h.egressBlockedFrom = h.egressChecks.length + 1;
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);

      // Blocked while the attempt's key is read: the check follows the lease.
      h.egressBlockedFrom = Infinity;
      const leasing = await open(
        h,
        accountBinding(h, version, { holderId: 'leasing' }),
      );
      h.onLease = (): void => {
        h.egressBlocked = true;
      };
      await expect(
        post(leasing, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['gateway', 'gateway']);
      expect(h.broker.routeCount('leasing')).toBe(0);
      delete h.onLease;
      h.egressBlocked = false;

      // A 503 is retried, but not to a host blocked since the first attempt.
      const retried = await open(
        h,
        accountBinding(h, version, { holderId: 'retried' }),
      );
      h.answer = (): Response =>
        Response.json({ error: 'busy' }, { status: 503 });
      h.egressBlockedFrom = h.egressChecks.length + 2;
      await expect(
        post(retried, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(2);
      expect(h.checkpoints).toEqual(['gateway', 'gateway', 'gateway']);
      expect(h.broker.routeCount('retried')).toBe(0);

      // A key saved during a 401 keeps the route; its next request's
      // re-lease still goes nowhere once the host is blocked.
      h.egressBlockedFrom = Infinity;
      const rejected = await open(
        h,
        accountBinding(h, version, { holderId: 'rejected' }),
      );
      h.answer = async (): Promise<Response> => {
        await saveAccountKey(h.target, 'gw_egress_second_0014');
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      await expect(
        post(rejected, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      expect(h.broker.routeCount('rejected')).toBe(1);
      h.answer = okAnswer;
      h.egressBlockedFrom = h.egressChecks.length + 1;
      await expect(
        post(rejected, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(3);
      expect(h.checkpoints).toEqual([
        'gateway',
        'gateway',
        'gateway',
        'gateway',
      ]);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('refuses every route while the custody rows are reserved, as production ships them, over the stored key that opens one when active', async () => {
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

      // The same stored document under the reserved rows.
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

    it("honors an opt-out that lands during an attempt's route check: the route is read again, and nothing is sent", async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_optout_key_0016');
      const route = await open(h, accountBinding(h, version));
      // The preflight's read passes; the opt-out lands during the attempt's.
      let reads = 0;
      h.onRead = (): void => {
        reads += 1;
        if (reads !== 2) return;
        h.routing.refusal = 'opted-out';
        h.changeDeviceUse();
      };
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(reads).toBe(3);
      expect(h.sent).toHaveLength(0);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('honors an opt-out that lands after the attempt leased its key: the lease is not applied, and the route is checked again', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_optout_key_0021');
      const route = await open(h, accountBinding(h, version));
      // Open's two checks, then the preflight's; the opt-out lands in the
      // attempt's.
      h.onEgress = (): void => {
        if (h.egressChecks.length !== 4) return;
        h.routing.refusal = 'opted-out';
        h.changeDeviceUse();
      };
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(0);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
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
      // Bound to the account's default gateway, unnamed.
      const route = await open(
        h,
        accountBinding(h, version, {
          gateway: {
            kind: 'account',
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
          },
        }),
      );
      await post(route, '/v1/messages', messages(SONNET));
      h.signIn(both(SIBLING_ID, LITELLM_ID));
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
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
      // The admitted gateway leaves the account: no other gateway's key.
      h.signIn(
        entry({ policies: [{ gatewayId: SIBLING_ID, baseUrl: GATEWAY_URL }] }),
      );
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(2);
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
    });

    it('follows a rotation of an unnamed key by its own gateway: the route is then checked as that gateway', async () => {
      h = await harness();
      // A key saved before the account named its gateways holds no id.
      h.target.cloud.record = entry({ policies: [{ baseUrl: GATEWAY_URL }] });
      await expect(
        h.target.custody.save({
          organizationId: ORGANIZATION_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_unnamed_key_0019',
          validated: true,
        }),
      ).resolves.toEqual({ kind: 'saved' });
      const leased = await h.target.custody.lease({
        organizationId: ORGANIZATION_ID,
        baseUrl: GATEWAY_URL,
      });
      if (leased.kind !== 'available') throw new Error('No account key');
      expect(leased.rejection.gatewayId).toBeNull();
      h.target.cloud.record = entry();
      const unnamed = accountBinding(h, leased.credentialVersion, {
        gateway: {
          kind: 'account',
          accountId: ACCOUNT_ID,
          organizationId: ORGANIZATION_ID,
        },
      });
      const rotate = async (apiKey: string): Promise<void> => {
        await expect(
          h.target.custody.save({
            organizationId: ORGANIZATION_ID,
            gatewayId: LITELLM_ID,
            baseUrlAtSave: GATEWAY_URL,
            apiKey,
            validated: true,
          }),
        ).resolves.toEqual({ kind: 'saved' });
      };
      const route = await open(h, unnamed);
      await post(route, '/v1/messages', messages(SONNET));
      // An unrelated opt-out change doesn't make the rotation another gateway's.
      h.changeDeviceUse();
      // The default's own key, re-saved under its now-known id.
      await rotate('gw_unnamed_rotated_0019');
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer gw_unnamed_key_0019',
        'Bearer gw_unnamed_rotated_0019',
        'Bearer gw_unnamed_rotated_0019',
      ]);
      expect(h.queries.at(-1)?.gateway).toEqual({
        kind: 'account',
        accountId: ACCOUNT_ID,
        organizationId: ORGANIZATION_ID,
        gatewayId: LITELLM_ID,
      });
      expect(h.checkpoints).toEqual([]);
    });

    it('revokes a route bound to an unnamed key when a named key replaces it after the account changed', async () => {
      h = await harness();
      h.target.cloud.record = entry({ policies: [{ baseUrl: GATEWAY_URL }] });
      await expect(
        h.target.custody.save({
          organizationId: ORGANIZATION_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_unnamed_key_0020',
          validated: true,
        }),
      ).resolves.toEqual({ kind: 'saved' });
      const leased = await h.target.custody.lease({
        organizationId: ORGANIZATION_ID,
        baseUrl: GATEWAY_URL,
      });
      if (leased.kind !== 'available') throw new Error('No account key');
      const route = await open(
        h,
        accountBinding(h, leased.credentialVersion, {
          gateway: {
            kind: 'account',
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
          },
        }),
      );
      await post(route, '/v1/messages', messages(SONNET));
      // The account now names its gateways: whose the unnamed key was is unknown.
      h.signIn(entry());
      await expect(
        h.target.custody.save({
          organizationId: ORGANIZATION_ID,
          gatewayId: LITELLM_ID,
          baseUrlAtSave: GATEWAY_URL,
          apiKey: 'gw_named_key_0020',
          validated: true,
        }),
      ).resolves.toEqual({ kind: 'saved' });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent).toHaveLength(1);
      expect(h.checkpoints).toEqual(['gateway']);
    });

    type OpenWait = 'egress' | 'authorize' | 'read' | 'lease' | 'register';
    it.each<[string, OpenWait, number]>([
      ['its egress check', 'egress', 0],
      ['the resolve of its unnamed gateway', 'authorize', 0],
      ['its route read', 'read', 0],
      ['its key lease', 'lease', 0],
      ['its proxy registration', 'register', 0],
      ['its final route read', 'read', 1],
      ['its final key lease', 'lease', 1],
      ['its final egress check', 'egress', 1],
    ])(
      'cancels a route still opening at %s when its holder is released: the open refuses at once, and what finishes later leaves no proxy route or read behind',
      async (_wait, kind, index) => {
        h = await harness();
        const version = await saveAccountKey(h.target, 'gw_pending_key_0018');
        const binding = accountBinding(h, version, {
          gateway: {
            kind: 'account',
            accountId: ACCOUNT_ID,
            organizationId: ORGANIZATION_ID,
          },
        });
        const waits: Record<OpenWait, number> = {
          egress: 0,
          authorize: 0,
          read: 0,
          lease: 0,
          register: 0,
        };
        let resume = (): void => undefined;
        let paused = (): void => undefined;
        const reached = new Promise<void>((resolve) => {
          paused = resolve;
        });
        const park = (wait: OpenWait): Promise<void> | undefined => {
          const seen = waits[wait];
          waits[wait] += 1;
          if (wait !== kind || seen !== index) return undefined;
          paused();
          return new Promise<void>((resolve) => {
            resume = resolve;
          });
        };
        const registered: string[] = [];
        const register = h.proxy.registerRoute.bind(h.proxy);
        jest
          .spyOn(h.proxy, 'registerRoute')
          .mockImplementation(async (input) => {
            const lease = await register(input);
            registered.push(lease.routeId);
            await park('register');
            return lease;
          });
        const unregister = jest.spyOn(h.proxy, 'unregisterRoute');
        h.onEgress = (): Promise<void> | undefined => park('egress');
        h.onAuthorize = (): Promise<void> | undefined => park('authorize');
        h.onRead = (): Promise<void> | undefined => park('read');
        h.onLease = (): Promise<void> | undefined => park('lease');

        const opening = h.broker.openGatewayRoute(binding);
        await reached;
        expect(h.broker.releaseHolder('execution-10600')).toBe(1);
        expect(h.broker.releaseHolder('execution-10600')).toBe(0);
        // Answered at the release, while the wait is still parked.
        await expect(opening).resolves.toEqual({
          kind: 'refused',
          reason: 'closed',
        });
        expect(h.broker.routeCount()).toBe(0);
        const before = { ...waits };
        resume();
        await new Promise((resolve) => setImmediate(resolve));
        // The parked wait settles into nothing: no further check, and a
        // registration that finished late is withdrawn.
        expect(waits).toEqual(before);
        expect(unregister.mock.calls).toEqual(registered.map((id) => [id]));
        expect(h.broker.routeCount()).toBe(0);
        expect(h.sent).toHaveLength(0);
        // The holder's next open is its own.
        delete h.onEgress;
        delete h.onAuthorize;
        delete h.onRead;
        delete h.onLease;
        await open(h, binding);
        expect(h.broker.routeCount('execution-10600')).toBe(1);
      },
    );

    it("answers an attempt waiting on its step's checkpoint once the holder is released", async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_checkpoint_key_0057');
      let checkpointed = (): void => undefined;
      const checkpointing = new Promise<void>((resolve) => {
        checkpointed = resolve;
      });
      const route = await open(
        h,
        accountBinding(h, version, {
          // Records its pause, then never settles.
          checkpointBeforeRevoke: (blocker) => {
            h.checkpoints.push(blocker);
            checkpointed();
            return new Promise<void>(() => undefined);
          },
        }),
      );
      h.routing.refusal = 'opted-out';
      const refused = post(route, '/v1/messages', messages(SONNET));
      await checkpointing;
      expect(h.broker.routeCount()).toBe(1);
      expect(h.broker.releaseHolder('execution-10600')).toBe(1);
      // Its preflight's refusal: `credentials_unavailable`.
      await expect(refused).resolves.toMatchObject({ status: 401 });
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      expect(h.sent).toHaveLength(0);
    });

    it.each([
      ['its preflight egress check', 'egress', 0],
      ["custody's mark of its 401", 'mark', 1],
    ] as const)(
      'answers an attempt waiting on %s once the holder is released',
      async (_wait, kind, sent) => {
        h = await harness();
        const version = await saveAccountKey(h.target, 'gw_attempt_wait_0059');
        const route = await open(h, accountBinding(h, version));
        let parked = (): void => undefined;
        const parking = new Promise<void>((resolve) => {
          parked = resolve;
        });
        // Never settles.
        const park = (): Promise<void> => {
          parked();
          return new Promise<void>(() => undefined);
        };
        if (kind === 'egress') h.onEgress = park;
        else {
          h.answer = (): Response =>
            Response.json({ error: 'invalid key' }, { status: 401 });
          h.onReject = park;
        }
        const answered = post(route, '/v1/messages', messages(SONNET));
        await parking;
        expect(h.broker.releaseHolder('execution-10600')).toBe(1);
        // A preflight refusal (`credentials_unavailable`), or the 401 itself.
        await expect(answered).resolves.toMatchObject({ status: 401 });
        expect(h.checkpoints).toEqual([]);
        expect(h.broker.routeCount()).toBe(0);
        expect(h.sent).toHaveLength(sent);
      },
    );

    it('keeps a route after a 401 only for a newer key on the endpoint it is pinned to: a device gateway moved, with a key saved there, before a late 401 pauses the route', async () => {
      h = await harness();
      h.target.cloud.record = null;
      // Stored at a URL ending in /v1; the route names one that normalizes
      // to it, so its key reads follow the device to that URL.
      const stored = `${DEVICE_URL}/v1`;
      const updated = await h.target.custody.updateDevice({
        expectedOrganizationId: DEVICE_ORGANIZATION_ID,
        expectedRevision: 'absent',
        baseUrl: `${stored}/v1/v1`,
      });
      if (updated.kind !== 'ok') throw new Error('No device gateway');
      expect(updated.gateway.baseUrl).toBe(stored);
      await expect(
        h.target.custody.save({
          organizationId: DEVICE_ORGANIZATION_ID,
          baseUrlAtSave: `${stored}/v1`,
          apiKey: 'dev_pinned_key_0056',
        }),
      ).resolves.toEqual({ kind: 'saved' });
      const leased = await h.target.custody.lease({
        organizationId: DEVICE_ORGANIZATION_ID,
        baseUrl: stored,
      });
      if (leased.kind !== 'available') throw new Error('No device key');
      const route = await open(h, {
        ...accountBinding(h, leased.credentialVersion),
        owner: 'personal',
        gateway: { kind: 'device', organizationId: DEVICE_ORGANIZATION_ID },
        baseUrl: `${stored}/v1`,
        governedModelId: governed(SONNET, DEVICE_ORGANIZATION_ID),
        requestModels: { [SONNET]: governed(SONNET, DEVICE_ORGANIZATION_ID) },
      });
      // While the request is out, the device moves to the URL the route
      // names and a key is saved there; then the 401 for the pinned key.
      const moved = `${stored}/v1`;
      h.answer = async (): Promise<Response> => {
        await expect(
          h.target.custody.updateDevice({
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: updated.gateway.revision,
            baseUrl: `${moved}/v1/v1`,
          }),
        ).resolves.toMatchObject({ gateway: { baseUrl: moved } });
        await expect(
          h.target.custody.save({
            organizationId: DEVICE_ORGANIZATION_ID,
            baseUrlAtSave: `${moved}/v1`,
            apiKey: 'dev_moved_key_0056',
          }),
        ).resolves.toEqual({ kind: 'saved' });
        return Response.json({ error: 'invalid key' }, { status: 401 });
      };
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 401 });
      expect(h.checkpoints).toEqual(['gateway']);
      expect(h.broker.routeCount()).toBe(0);
      h.answer = okAnswer;
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 404 });
      expect(h.sent.map((sent) => sent.url)).toEqual([`${stored}/v1/messages`]);
    });

    it('reads a refusal again when an opt-in lands during its read: at open, in preflight and in an attempt, the route is kept', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_optin_key_0022');
      const optInDuringRead = (which: number): void => {
        let reads = 0;
        h.onRead = (): void => {
          reads += 1;
          if (reads !== which) return;
          h.routing.refusal = null;
          h.changeDeviceUse();
        };
      };
      h.routing.refusal = 'opted-out';
      optInDuringRead(1);
      const route = await open(h, accountBinding(h, version));
      // The preflight's read.
      h.routing.refusal = 'opted-out';
      optInDuringRead(1);
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      // The attempt's read: an opt-out read before its notice, then the
      // opt-in lands during the read that refuses.
      let reads = 0;
      h.onRead = (): void => {
        reads += 1;
        if (reads === 1) h.routing.refusal = 'opted-out';
        if (reads !== 2) return;
        h.routing.refusal = null;
        h.changeDeviceUse();
      };
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent).toHaveLength(2);
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.routeCount()).toBe(1);
    });

    it('refuses an account route whose open spans a Cloud custody clear, and withdraws the proxy route it registered', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_custody_key_0023');
      const registered: string[] = [];
      const register = h.proxy.registerRoute.bind(h.proxy);
      let resume = (): void => undefined;
      let paused = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        paused = resolve;
      });
      // Registered with the proxy, but not yet handed back to the open.
      jest.spyOn(h.proxy, 'registerRoute').mockImplementation(async (input) => {
        const lease = await register(input);
        registered.push(lease.routeId);
        paused();
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
        return lease;
      });
      const unregister = jest.spyOn(h.proxy, 'unregisterRoute');
      const opening = h.broker.openGatewayRoute(accountBinding(h, version));
      await reached;
      h.invalidateCustody();
      resume();
      await expect(opening).resolves.toEqual({
        kind: 'refused',
        reason: 'gateway-unavailable',
      });
      expect(registered).toHaveLength(1);
      expect(unregister.mock.calls).toEqual(registered.map((id) => [id]));
      expect(h.broker.routeCount()).toBe(0);
      expect(h.checkpoints).toEqual([]);
      expect(h.sent).toHaveLength(0);
    });

    it('refuses an open whose gateway host is blocked while its proxy route registers, and withdraws that registration', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_late_egress_0024');
      const registered: string[] = [];
      const register = h.proxy.registerRoute.bind(h.proxy);
      jest.spyOn(h.proxy, 'registerRoute').mockImplementation(async (input) => {
        const lease = await register(input);
        registered.push(lease.routeId);
        // The guarded-build allowlist starts blocking the host meanwhile.
        h.egressBlocked = true;
        return lease;
      });
      const unregister = jest.spyOn(h.proxy, 'unregisterRoute');
      await expect(
        h.broker.openGatewayRoute(accountBinding(h, version)),
      ).resolves.toEqual({ kind: 'refused', reason: 'egress-blocked' });
      expect(registered).toHaveLength(1);
      expect(unregister.mock.calls).toEqual(registered.map((id) => [id]));
      expect(h.broker.routeCount()).toBe(0);
      expect(h.checkpoints).toEqual([]);
      expect(h.sent).toHaveLength(0);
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
        // A release that ended the open first keeps its own reason.
        failListen(() => h.broker.releaseHolder('execution-10600'));
        await expect(
          h.broker.openGatewayRoute(accountBinding(h, version)),
        ).resolves.toEqual({ kind: 'refused', reason: 'closed' });
        // Answered at the release, before the listen it waited on failed.
        expect(failed).toBe(1);
        expect(h.broker.routeCount()).toBe(0);
        await new Promise((resolve) => setImmediate(resolve));
        expect(failed).toBe(2);
      } finally {
        listen.mockRestore();
      }
      expect(h.sent).toHaveLength(0);
      const route = await open(h, accountBinding(h, version));
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200 });
    });

    it('opens a route only in the step that finds its admission current: a key rotation announced between the final admission and the open refuses it, a device-use change there is admitted again, and a rotation announced once it opened is followed', async () => {
      h = await harness();
      /**
       * Opens a route whose final admission, once its key is leased, may
       * rotate that key with custody's announcement held. Microtasks are
       * counted from there: at `at`, the held announcement and `change` land.
       * Answers the last count at which the route was still opening, so a
       * second open of the same kind can land a change in the gap before its
       * open, whatever an await costs.
       */
      const openCounted = async (
        binding: DaemonGatewayRouteBinding,
        options: {
          readonly rotateTo?: string;
          readonly at?: number;
          readonly change?: () => void;
        } = {},
      ): Promise<{
        readonly opened: DaemonGatewayRouteOpen;
        readonly lastOpening: number;
        /** The first count that saw it open, if the count lasted that long. */
        readonly opensAt: number | undefined;
        readonly openingAtChange: boolean | undefined;
        /** The egress checks the open ran. */
        readonly egressChecks: number;
        readonly announce: () => void;
      }> => {
        const egressAtOpen = h.egressChecks.length;
        const held: (() => void)[] = [];
        const announce = (): void => {
          for (const deliver of held.splice(0)) deliver();
        };
        let settled = false;
        let lastOpening = -1;
        let opensAt: number | undefined;
        let openingAtChange: boolean | undefined;
        const count = (tick: number): void => {
          // Bounded: a count still running has crossed I/O it would starve.
          if (settled || tick > 1_000) return;
          const opening = h.broker.routeCount(binding.holderId) === 0;
          if (opening) lastOpening = tick;
          else opensAt ??= tick;
          if (tick === options.at) {
            openingAtChange = opening;
            announce();
            options.change?.();
          }
          queueMicrotask(() => count(tick + 1));
        };
        h.onEgress = async (): Promise<void> => {
          if (h.egressChecks.length !== egressAtOpen + 2) return;
          if (options.rotateTo !== undefined) {
            h.onCustodyChange = (deliver): void => {
              held.push(deliver);
            };
            h.target.clock.now += 1000;
            await saveAccountKey(h.target, options.rotateTo);
            delete h.onCustodyChange;
          }
          count(0);
        };
        const opened = await h.broker.openGatewayRoute(binding);
        settled = true;
        delete h.onEgress;
        return {
          opened,
          lastOpening,
          opensAt,
          openingAtChange,
          egressChecks: h.egressChecks.length - egressAtOpen,
          announce,
        };
      };

      // A rotation announced once the route opened: the route follows it.
      const first = await saveAccountKey(h.target, 'gw_fence_key_0032_0');
      const late = await openCounted(
        accountBinding(h, first, { holderId: 'late' }),
        { rotateTo: 'gw_fence_key_0032_1' },
      );
      expect(late.opened).toMatchObject({ kind: 'opened' });
      expect(late.opensAt).toBe(late.lastOpening + 1);
      late.announce();
      if (late.opened.kind !== 'opened') throw new Error('Not opened');
      await expect(
        post(
          {
            baseUrl: late.opened.child.baseUrl,
            secret: late.opened.child.routeSecret,
          },
          '/v1/messages',
          messages(SONNET),
        ),
      ).resolves.toMatchObject({ status: 200 });
      expect(h.sent.map((sent) => sent.headers.authorization)).toEqual([
        'Bearer gw_fence_key_0032_1',
      ]);
      expect(h.checkpoints).toEqual([]);
      expect(h.broker.releaseHolder('late')).toBe(1);

      // The same open, its rotation announced in the last step before it
      // would open: admitted again, the rotated key refuses it.
      const second = await saveAccountKey(h.target, 'gw_fence_key_0032_2');
      const gap = await openCounted(
        accountBinding(h, second, { holderId: 'gap' }),
        { rotateTo: 'gw_fence_key_0032_3', at: late.lastOpening },
      );
      expect(gap.openingAtChange).toBe(true);
      expect(gap.opened).toEqual({
        kind: 'refused',
        reason: 'identity-changed',
      });
      expect(h.broker.routeCount('gap')).toBe(0);
      expect(h.broker.releaseHolder('gap')).toBe(0);

      // A device-use change there retires the admission's lease, but not
      // its key: admitted again, the route opens.
      const third = await saveAccountKey(h.target, 'gw_fence_key_0032_4');
      const plain = await openCounted(
        accountBinding(h, third, { holderId: 'plain' }),
      );
      expect(plain.opened).toMatchObject({ kind: 'opened' });
      expect(plain.opensAt).toBe(plain.lastOpening + 1);
      expect(h.broker.releaseHolder('plain')).toBe(1);
      const optIn = await openCounted(
        accountBinding(h, third, { holderId: 'opt-in' }),
        { at: plain.lastOpening, change: () => h.changeDeviceUse() },
      );
      expect(optIn.openingAtChange).toBe(true);
      expect(optIn.opened).toMatchObject({ kind: 'opened' });
      // Its open, its final admission and the one more.
      expect(optIn.egressChecks).toBe(plain.egressChecks + 1);
      expect(h.broker.routeCount('opt-in')).toBe(1);
      expect(h.sent).toHaveLength(1);
    });

    it('refuses an open whose holder is released, or whose custody is cleared, after its final admission opened the route but before the open returns, and withdraws its registration', async () => {
      h = await harness();
      const version = await saveAccountKey(h.target, 'gw_cancelled_open_0033');
      const registered: string[] = [];
      const register = h.proxy.registerRoute.bind(h.proxy);
      jest.spyOn(h.proxy, 'registerRoute').mockImplementation(async (input) => {
        const lease = await register(input);
        registered.push(lease.routeId);
        return lease;
      });
      const unregister = jest.spyOn(h.proxy, 'unregisterRoute');
      /**
       * Opens with `change` landing in the first microtask that sees the
       * route open: its final admission opened it, and the open has not
       * returned yet. Watched from that admission's egress check, the
       * open's last await.
       */
      const openWith = async <T>(
        holderId: string,
        change: () => T,
      ): Promise<{
        readonly opened: DaemonGatewayRouteOpen;
        readonly changed: T[];
      }> => {
        const egressAtOpen = h.egressChecks.length;
        const changed: T[] = [];
        let watching = true;
        const watch = (): void => {
          if (!watching) return;
          if (h.broker.routeCount(holderId) === 0) {
            queueMicrotask(watch);
            return;
          }
          watching = false;
          changed.push(change());
        };
        h.onEgress = (): void => {
          if (h.egressChecks.length === egressAtOpen + 2) watch();
        };
        try {
          const opened = await h.broker.openGatewayRoute(
            accountBinding(h, version, { holderId }),
          );
          return { opened, changed };
        } finally {
          watching = false;
          delete h.onEgress;
        }
      };

      // Another holder's release there: the route opens.
      const kept = await openWith('kept', () =>
        h.broker.releaseHolder('other'),
      );
      expect(kept.opened).toMatchObject({ kind: 'opened' });
      expect(kept.changed).toEqual([0]);
      expect(h.broker.releaseHolder('kept')).toBe(1);

      // The holder's own: refused, its registration withdrawn.
      const released = await openWith('released', () =>
        h.broker.releaseHolder('released'),
      );
      expect(released).toEqual({
        opened: { kind: 'refused', reason: 'closed' },
        changed: [1],
      });
      expect(h.broker.routeCount('released')).toBe(0);
      expect(h.broker.releaseHolder('released')).toBe(0);

      // A custody clear there ends the route at once: refused, and with no
      // step running on it yet, nothing to checkpoint.
      const revoked = await openWith('revoked', () => h.invalidateCustody());
      expect(revoked.changed).toHaveLength(1);
      expect(revoked.opened).toEqual({
        kind: 'refused',
        reason: 'gateway-unavailable',
      });
      expect(h.broker.routeCount('revoked')).toBe(0);
      expect(h.broker.releaseHolder('revoked')).toBe(0);
      await Promise.resolve();
      expect(h.checkpoints).toEqual([]);

      expect(registered).toHaveLength(3);
      expect(unregister.mock.calls).toEqual(registered.map((id) => [id]));
      expect(h.sent).toHaveLength(0);
    });

    it('scrubs a key as long as a save allows from a reply, whole or split across stream chunks', async () => {
      h = await harness();
      // The save schema's longest key.
      const key = `gw_${'0123456789abcdef'.repeat(1024)}`.slice(0, 16_384);
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, key)),
      );
      expect(h.sent).toHaveLength(0);
      h.answer = (): Response =>
        Response.json({ error: `Key ${key} is invalid.` }, { status: 400 });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({
        status: 400,
        body: '{"error":"Key [redacted] is invalid."}',
      });
      expect(h.sent.at(-1)?.headers.authorization).toBe(`Bearer ${key}`);
      const failed = `event: error\ndata: {"type":"error","error":{"message":"Key ${key} hit its limit."}}\n\n`;
      const cut = failed.indexOf(key) + 9_000;
      h.answer = (): Response =>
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
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({
        status: 200,
        body: failed.replace(key, '[redacted]'),
      });
    });

    it('scrubs a key ending in a backslash from JSON replies, its escape whole or split across stream chunks, and leaves them parseable', async () => {
      h = await harness();
      const key = 'gw_trailing_backslash_0041\\';
      const visible = 'gw_trailing_backslash_0041';
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, key)),
      );
      // Followed by the end of a string, an escaped backslash, an escaped quote.
      const echoed = {
        error: { message: `Key ${key}` },
        detail: `${key}\\ and ${key}" and ${key}`,
      };
      const scrubbed = {
        error: { message: 'Key [redacted]' },
        detail: '[redacted]\\ and [redacted]" and [redacted]',
      };
      h.answer = (): Response => Response.json(echoed, { status: 400 });
      const error = await post(route, '/v1/messages', messages(SONNET));
      expect(error.status).toBe(400);
      expect(error.body).not.toContain(visible);
      expect(JSON.parse(error.body)).toEqual(scrubbed);

      // An SSE JSON payload cut between the two bytes of the key's `\\`.
      const payload = { type: 'error', error: { message: `Key ${key}` } };
      const failed = `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
      const cut = failed.indexOf(`${visible}\\\\`) + visible.length + 1;
      h.answer = (): Response =>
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
      const streamed = await post(route, '/v1/messages', messages(SONNET));
      expect(streamed.status).toBe(200);
      expect(streamed.body).not.toContain(visible);
      const data = /^data: (.*)$/m.exec(streamed.body)?.[1];
      expect(JSON.parse(data ?? '')).toEqual({
        type: 'error',
        error: { message: 'Key [redacted]' },
      });

      // A reply that ends on the key's last byte, which could begin an escape.
      h.answer = (): Response => new Response(`"${key}`, { status: 400 });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 400, body: '"[redacted]' });

      // Or before a character it can't escape: it is left whole.
      h.answer = (): Response =>
        new Response(`Key ${key}é is wrong`, {
          status: 400,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({
        status: 400,
        body: 'Key [redacted]é is wrong',
      });
    });

    it('never redacts from inside a JSON escape: the key after the escape letter of a `\\n` or behind an escaped backslash leaves the reply parseable, whole or split at the escape, and literal escapes beside the key survive', async () => {
      h = await harness();
      const key = 'n_echo_secret_0043';
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, key)),
      );
      const echoed = {
        error: { message: `Key ${key}.` },
        // A newline, then the key's text after its `n`: its `\n` raw.
        newline: `line\n_echo_secret_0043`,
        // An escaped backslash, then a `\u` escape of the key's `n`.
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
      const whole = await post(route, '/v1/messages', messages(SONNET));
      expect(whole.status).toBe(400);
      expect(JSON.parse(whole.body)).toEqual(scrubbed);

      // An SSE payload cut right after each escape's backslash.
      const failed = `event: error\ndata: ${JSON.stringify(echoed)}\n\n`;
      for (const at of ['line\\', 'literal":"\\', 'literal":"\\\\']) {
        const cut = failed.indexOf(at) + at.length;
        h.answer = (): Response =>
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
        const streamed = await post(route, '/v1/messages', messages(SONNET));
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
      // Every start of a reply of `a`s matches all but the key's last byte.
      const key = `${'a'.repeat(16_383)}b`;
      const route = await open(
        h,
        accountBinding(h, await saveAccountKey(h.target, key)),
      );
      h.answer = (): Response =>
        Response.json({ error: `Key ${key} is invalid.` }, { status: 400 });
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({
        status: 400,
        body: '{"error":"Key [redacted] is invalid."}',
      });
      h.answer = (): Response => Response.json({ echoed: 'a'.repeat(65_536) });
      const withheld = {
        type: 'error',
        error: {
          type: 'api_error',
          message:
            "Couldn't show the AI gateway's response. It may contain the gateway key.",
        },
      };
      const adversarial = await post(route, '/v1/messages', messages(SONNET));
      expect(adversarial.status).toBe(502);
      expect(JSON.parse(adversarial.body)).toEqual(withheld);
      // The same text a byte at a time after the key's start, as a stream
      // may deliver it: the held bytes' rescans stay bounded too.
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
      const trickled = await post(route, '/v1/messages', messages(SONNET));
      expect(trickled.status).toBe(502);
      expect(JSON.parse(trickled.body)).toEqual(withheld);
      expect(pulled).toBeLessThan(8_193);
      h.answer = okAnswer;
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200, body: '{"ok":true}' });
      // Base64 of zero bytes against a key starting `AA` is relayed whole.
      await saveAccountKey(h.target, 'AAgw_zero_run_key_0040');
      const zeros = JSON.stringify({ b64: 'A'.repeat(65_536) });
      h.answer = (): Response => new Response(zeros);
      await expect(
        post(route, '/v1/messages', messages(SONNET)),
      ).resolves.toMatchObject({ status: 200, body: zeros });
      expect(h.sent.at(-1)?.headers.authorization).toBe(
        'Bearer AAgw_zero_run_key_0040',
      );
      expect(h.broker.routeCount()).toBe(1);
    });
  });
}
