// Golden (CAN-5810): a cloud chat's `byog/` model reaches only the work
// owner's public gateway with the member's key, through the real proxy routes
// and the real DNS-pinned transport. It must never touch AI Credits, never
// forward the session token, and refuse with the codes clients read.
import { byogModelGatewayId } from '@/lib/model-gateway/cloud-model-id';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER_ID = 7;
const MODELS = [
  {
    id: 'claude-x',
    gatewayId: 'anthropic/claude-x',
    label: 'Claude X',
    harness: 'claude',
    contextWindow: 200000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard',
  },
  {
    id: 'gpt-x',
    gatewayId: 'openai/gpt-x',
    label: 'GPT X',
    harness: 'codex',
    contextWindow: 200000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard',
  },
];

type Sent = {
  url: string;
  address: string;
  headers: Record<string, string>;
  body: string;
};
const mockSent: Sent[] = [];
const mockCredits: string[] = [];
const mockRejected: unknown[] = [];
let mockUpstream: () => Response;
let mockBaseUrl: string;
let mockFlagOn: boolean;
let mockCreditsResponse: (signal?: AbortSignal | null) => Promise<Response>;
let mockEarlyCreditsHeaders = false;
const mockCreditsBodies: string[] = [];
let mockFundingWait: Promise<void> | undefined;
let mockFunded = true;
let mockReservationWait: Promise<boolean> | undefined;
let mockPreFetchWait: Promise<void> | undefined;
let mockCreditsSignal: AbortSignal | null | undefined;
let mockConfig: Record<string, unknown>;

jest.mock('@/lib/plugin-marketplaces/public-https-fetch', () => {
  const actual = jest.requireActual(
    '@/lib/plugin-marketplaces/public-https-fetch',
  );
  const addresses: Record<string, string> = {
    'gateway.example.com': '93.184.216.34',
    'private.example.com': '10.0.0.5',
    'api.us-east.bob.ibm.com': '93.184.216.35',
    'bob.example.com': '93.184.216.36',
  };
  return {
    ...actual,
    fetchPublicHttpsStream: (
      url: string,
      init: unknown,
      options: { signal?: AbortSignal },
    ) =>
      actual.fetchPublicHttpsStream(url, init, {
        ...options,
        dependencies: {
          lookup: async (host: string) => [
            { address: addresses[host], family: 4 },
          ],
          request: async (
            target: URL,
            pinned: { address: string }[],
            _signal: AbortSignal,
            sent: {
              headers: Record<string, string>;
              body: string | Uint8Array;
            },
          ) => {
            mockSent.push({
              url: target.toString(),
              address: pinned[0].address,
              headers: sent.headers,
              body:
                typeof sent.body === 'string'
                  ? sent.body
                  : new TextDecoder().decode(sent.body),
            });
            return mockUpstream();
          },
        },
      }),
  };
});
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isCloudAiGatewayEnabled: async () => mockFlagOn,
}));
jest.mock('@/lib/model-gateway/cloud-key', () => ({
  resolveCloudGatewayKey: async () => ({
    ok: true,
    apiKey: 'member-gateway-key',
    baseUrl: mockBaseUrl,
    keyRevision: '5:2',
  }),
  markCloudGatewayKeyRejected: async (input: unknown) => {
    mockRejected.push(input);
  },
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    organization: {
      findFirst: async ({ where }: { where: { externalId: string } }) =>
        where.externalId === ORG ? { config: mockConfig } : null,
    },
  },
}));
jest.mock('@/lib/llm-proxy/billing-source', () => ({
  resolveBillingSource: async () => {
    await mockPreFetchWait;
    const user = {
      id: USER_ID,
      email: 'member@example.test',
      externalId: 'member',
      apiKeySource: 'COWORK_SESSION',
      personalOrganizationExternalId: null,
    };
    return {
      user,
      billed: {
        user,
        userId: USER_ID,
        email: user.email,
        isGuest: false,
        fundingOrganizationId: null,
        resolveModelLibraryAccess: async () => 'unlocked',
        modelLibraryRequiresPurchase: async () => false,
        resolveFunding: async () => {
          mockCredits.push('resolveFunding');
          await mockFundingWait;
          return mockFunded
            ? { funded: true, fundingOrganizationId: null }
            : {
                funded: false,
                fundingOrganizationId: null,
                reason: 'personal_wallet_empty',
              };
        },
        session: {
          apiKeyId: 1,
          tokenHash: 'hash',
          coreSessionId: 'core-session',
          spentCredits: '0',
          ceilingCredits: '100',
        },
      },
    };
  },
}));
jest.mock('@/lib/work-owner/resolve-work-owner', () => ({
  requestWorkOwnerNeedsLookup: () => true,
  resolveRequestWorkOwner: async () => ({
    status: 'verified',
    owner: { kind: 'organization', id: 10, externalId: ORG },
    source: 'core-session',
  }),
}));
jest.mock('@/lib/llm-proxy/pending-session-debits', () => {
  const record = (name: string) => async () => {
    mockCredits.push(name);
    if (name === 'reserveSessionSpend') return mockReservationWait ?? true;
    return true;
  };
  return {
    cancelSessionAdmission: record('cancelSessionAdmission'),
    finalizeSessionSpendWithoutDebit: record('finalizeSessionSpend'),
    recordPendingSessionGeneration: record('recordPendingSessionGeneration'),
    markPendingSessionDebitDisposition: record('markDisposition'),
    PENDING_SESSION_DEBIT_DISPOSITION: {},
    recordProxyAdmissionReceipt: record('recordProxyAdmissionReceipt'),
    reserveSessionSpendWithReceipt: record('reserveSessionSpend'),
    settlePendingSessionDebit: record('settlePendingSessionDebit'),
    updatePendingSessionDebitReceipt: record('updatePendingDebitReceipt'),
  };
});
jest.mock('@/lib/billing/debit-with-org-fallback', () => ({
  debitWithOrgFallback: async () => {
    mockCredits.push('debit');
  },
}));
jest.mock('@/lib/model-policy/model-policy-service', () => ({
  isModelBlockedForUser: async () => false,
  resolvePolicyOwner: async () => undefined,
}));
jest.mock('@/lib/ai-gateway-models/strict-tool-schemas', () => ({
  isStrictToolSchemaGatewayModel: async () => false,
}));

// eslint-disable-next-line import/first
import { POST as messages } from '@/app/api/v1/llm-proxy/anthropic/[...path]/route';
// eslint-disable-next-line import/first
import { POST as responses } from '@/app/api/v1/llm-proxy/openai/responses/[...path]/route';

const realFetch = global.fetch;
const byog = (modelId: string, organizationId = ORG) =>
  byogModelGatewayId({ userId: USER_ID, organizationId, modelId });

function call(
  route: 'messages' | 'responses',
  body: Record<string, unknown>,
): Promise<Response> {
  const path =
    route === 'messages'
      ? 'anthropic/v1/messages?beta=true'
      : 'openai/responses/v1/responses';
  const request = new Request(`https://canopy.test/api/v1/llm-proxy/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer csk_session_token',
      cookie: 'session=private',
      'x-canopy-workspace': 'workspace',
      'anthropic-version': '2023-06-01',
      'x-openai-internal-codex-responses-lite': '1',
    },
    body: JSON.stringify({ stream: true, ...body }),
  });
  return route === 'messages'
    ? messages(request, {
        params: Promise.resolve({ path: ['v1', 'messages'] }),
      })
    : responses(request, {
        params: Promise.resolve({ path: ['v1', 'responses'] }),
      });
}

// Every refusal is a 400 (Claude Code and Codex fail fast instead of retrying)
// in the marked envelope; the message ends with a token Core matches on.
async function expectRefusal(response: Response, code: string): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: {
      canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
      code,
      correlation_id: response.headers.get('x-canopy-request-id'),
      message: expect.stringMatching(new RegExp(`\\S \\[canopy:${code}\\]$`)),
      type: 'invalid_request_error',
    },
  });
}

beforeAll(() => {
  process.env.AI_GATEWAY_API_KEY = 'credits-service-key';
  global.fetch = async (_url, init) => {
    mockCredits.push('credits-upstream');
    mockCreditsSignal = init?.signal;
    const bodyRead = new Response(init?.body).text().then((body) => {
      mockCreditsBodies.push(body);
    });
    if (mockEarlyCreditsHeaders) {
      void bodyRead.catch(() => {});
      return mockCreditsResponse(init?.signal);
    }
    await bodyRead;
    init?.signal?.throwIfAborted();
    return mockCreditsResponse(init?.signal);
  };
});
afterAll(() => {
  global.fetch = realFetch;
});
beforeEach(() => {
  mockCreditsBodies.length = 0;
  mockEarlyCreditsHeaders = false;
  mockFundingWait = undefined;
  mockFunded = true;
  mockReservationWait = undefined;
  mockPreFetchWait = undefined;
  mockCreditsSignal = undefined;
  mockCreditsResponse = async () =>
    new Response('data: {}\n\n', { status: 200 });
  mockSent.length = 0;
  mockCredits.length = 0;
  mockRejected.length = 0;
  mockFlagOn = true;
  mockBaseUrl = 'https://gateway.example.com';
  mockUpstream = () =>
    new Response('data: {"type":"message_stop"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  mockConfig = {
    modelGatewayBaseUrl: 'https://gateway.example.com',
    modelGatewayModels: MODELS,
    modelGatewayDisplayName: null,
    enforceMemberModelGateway: true,
    modelGatewayEnforced: false,
    modelGatewayPromptCachePassthrough: true,
  };
});

it('streams Claude and Codex gateway models from the owner gateway without AI Credits', async () => {
  const claude = await call('messages', {
    model: byog('claude-x'),
    messages: [],
  });
  expect(claude.status).toBe(200);
  expect(await claude.text()).toBe('data: {"type":"message_stop"}\n\n');
  const codex = await call('responses', { model: byog('gpt-x'), input: [] });
  expect(codex.status).toBe(200);
  await codex.text();

  expect(mockSent.map(({ url, address }) => [url, address])).toEqual([
    ['https://gateway.example.com/v1/messages?beta=true', '93.184.216.34'],
    ['https://gateway.example.com/v1/responses', '93.184.216.34'],
  ]);
  expect(Object.keys(mockSent[0].headers).sort()).toEqual([
    'anthropic-version',
    'authorization',
    'content-type',
  ]);
  expect(Object.keys(mockSent[1].headers).sort()).toEqual([
    'authorization',
    'content-type',
    'x-openai-internal-codex-responses-lite',
  ]);
  for (const sent of mockSent) {
    expect(sent.headers.authorization).toBe('Bearer member-gateway-key');
    expect(JSON.stringify(sent.headers)).not.toMatch(/csk_|session=|x-canopy/);
  }
  expect(JSON.parse(mockSent[0].body).model).toBe('anthropic/claude-x');
  expect(JSON.parse(mockSent[1].body).model).toBe('openai/gpt-x');
  expect(mockCredits).toEqual([]);
});

it('marks a rejected key and refuses in the harness error shape', async () => {
  mockUpstream = () => Response.json({}, { status: 401 });
  const response = await call('messages', {
    model: byog('claude-x'),
    messages: [],
  });
  // Core reads the marked proxy envelope by code; the id joins the logs.
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: {
      canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
      code: 'gateway_key_rejected',
      correlation_id: response.headers.get('x-canopy-request-id'),
      message:
        'Your AI gateway rejected the API key. Save it again in AI gateway settings. [canopy:gateway_key_rejected]',
      type: 'invalid_request_error',
    },
  });
  expect(mockRejected).toEqual([
    { userId: USER_ID, organizationId: ORG, keyRevision: '5:2' },
  ]);
  expect(mockCredits).toEqual([]);
});

it('keeps the key on a gateway 403 and shows the gateway its own message', async () => {
  // Vercel's free tier, as staging saw it: a refusal, not a bad key.
  mockUpstream = () =>
    Response.json(
      {
        error: {
          message:
            'Free tier users do not have access to this model.\nUpgrade to paid credits.',
          type: 'no_providers_available',
        },
      },
      { status: 403 },
    );
  const response = await call('responses', {
    model: byog('gpt-x'),
    input: [],
  });
  await expectRefusal(response.clone(), 'gateway_refused');
  expect((await response.json()).error.message).toBe(
    'Your AI gateway refused the request: Free tier users do not have access to this model. Upgrade to paid credits. [canopy:gateway_refused]',
  );
  expect(mockRejected).toEqual([]);
  expect(mockCredits).toEqual([]);
});

it('escapes markdown in the gateway message, so it renders as text', async () => {
  mockUpstream = () =>
    Response.json(
      {
        error: {
          message:
            '![x](https://example.com/p.png) [click](javascript:alert(1))',
          type: 'permission_error',
        },
      },
      { status: 403 },
    );
  const response = await call('messages', {
    model: byog('claude-x'),
    messages: [],
  });
  expect((await response.json()).error.message).toBe(
    'Your AI gateway refused the request: \\!\\[x\\]\\(https://example.com/p.png\\) \\[click\\]\\(javascript:alert\\(1\\)\\) [canopy:gateway_refused]',
  );
});

it('refuses non-public gateways and other organizations without sending', async () => {
  mockBaseUrl = 'https://private.example.com';
  const unreachable = await call('responses', {
    model: byog('gpt-x'),
    input: [],
  });
  await expectRefusal(unreachable, 'gateway_unreachable');
  const otherOrg = await call('messages', {
    model: byog('claude-x', OTHER_ORG),
    messages: [],
  });
  await expectRefusal(otherOrg, 'gateway_model_not_offered');
  expect(mockSent).toEqual([]);
  expect(mockCredits).toEqual([]);
});

it('routes cloud chats to the default gateway only, and not while it is switched off (CAN-10011)', async () => {
  const defaultGateway = {
    id: 1,
    externalId: '33333333-3333-4333-8333-333333333333',
    position: 0,
    displayName: null,
    baseUrl: 'https://gateway.example.com',
    kind: null,
    models: MODELS,
    enabled: true,
  };
  const otherGateway = {
    id: 2,
    externalId: '44444444-4444-4444-8444-444444444444',
    position: 1,
    displayName: 'Other',
    baseUrl: 'https://bob.example.com',
    kind: null,
    models: [{ ...MODELS[0], id: 'other-x', label: 'Other X' }],
    enabled: true,
  };
  mockConfig = {
    ...mockConfig,
    externalId: '55555555-5555-4555-8555-555555555555',
    aiGateways: [defaultGateway, otherGateway],
  };
  const routed = await call('messages', {
    model: byog('claude-x'),
    messages: [],
  });
  expect(routed.status).toBe(200);
  await routed.text();
  // Another gateway's model is never routed for cloud chats yet.
  await expectRefusal(
    await call('messages', { model: byog('other-x'), messages: [] }),
    'gateway_model_not_offered',
  );
  // Offer to members alone doesn't route a gateway switched off in the list.
  mockConfig = {
    ...mockConfig,
    aiGateways: [
      { ...defaultGateway, enabled: false },
      { ...otherGateway, enabled: false },
    ],
  };
  await expectRefusal(
    await call('messages', { model: byog('claude-x'), messages: [] }),
    'gateway_model_not_offered',
  );
  expect(mockSent.map(({ url }) => url)).toEqual([
    'https://gateway.example.com/v1/messages?beta=true',
  ]);
  expect(mockCredits).toEqual([]);
});

it('enforces only-gateway for cloud chats and leaves AI Credits alone when the flag is off', async () => {
  mockConfig.modelGatewayEnforced = true;
  const refused = await call('messages', {
    model: 'anthropic/claude-sonnet-4',
    messages: [],
  });
  await expectRefusal(refused, 'gateway_required');
  expect(mockCredits).toEqual([]);

  mockFlagOn = false;
  const credits = await call('messages', {
    model: 'anthropic/claude-sonnet-4',
    messages: [],
  });
  expect(credits.status).toBe(200);
  await credits.text();
  expect(mockCredits).toContain('credits-upstream');
  const featureOff = await call('messages', {
    model: byog('claude-x'),
    messages: [],
  });
  await expectRefusal(featureOff, 'gateway_feature_off');
});

// A 0-credit person's session can be minted for compute on their own key or
// gateway (CAN-7502). An AI Credits model is still refused on each request.
it('refuses an AI Credits model at 0 credits on every request', async () => {
  mockFunded = false;
  const refused = await call('messages', {
    model: 'anthropic/claude-sonnet-4',
    messages: [],
  });
  expect(refused.status).toBe(402);
  expect(await refused.json()).toMatchObject({
    error: { code: 'no_billing_source', reason: 'personal_wallet_empty' },
  });
  // The credits upstream may be opened before admission settles, but no spend
  // is reserved or debited and no request body reaches it.
  expect(mockCredits).not.toContain('reserveSessionSpend');
  expect(mockCredits).not.toContain('debit');
  expect(mockCreditsBodies.every((body) => body === '')).toBe(true);
  expect(mockSent).toEqual([]);
});

// Credits uses the same routes, but must fail before the edge's first-byte
// timeout without killing healthy streams or authorizing ambiguous replay.
describe('Credits headers lifecycle', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  beforeEach(() => {
    jest.useFakeTimers();
    mockFlagOn = false;
    mockCreditsResponse = (signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['messages', 'responses'] as const)(
    'bounds slow %s headers including route preparation',
    async (route) => {
      const preparation = deferred<void>();
      mockPreFetchWait = preparation.promise;
      let settled = false;
      const pending = call(route, {
        model: 'anthropic/claude-sonnet-4',
        input: [],
        messages: [],
      }).then((response) => {
        settled = true;
        return response;
      });
      await jest.advanceTimersByTimeAsync(25_000);
      preparation.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreditsBodies).toHaveLength(1);
      expect(mockCredits).toContain('reserveSessionSpend');
      await jest.advanceTimersByTimeAsync(124_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const response = await pending;
      expect(response.status).toBe(502);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-canopy-gateway-delivery')).toBe(
        'ambiguous',
      );
      expect(await response.json()).toEqual({
        error: {
          canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
          code: 'proxy_internal_error',
          correlation_id: response.headers.get('x-canopy-request-id'),
          message:
            'AI Credits gateway did not send response headers before the deadline. [canopy:gateway_headers_timeout]',
        },
      });
      expect(mockCreditsSignal?.reason.name).toBe('TimeoutError');
      expect(mockCredits).not.toContain('cancelSessionAdmission');
      expect(mockCredits).not.toContain('debit');
    },
  );

  it('fences late admission and cancels a reservation that commits after timeout', async () => {
    const reservation = deferred<boolean>();
    mockReservationWait = reservation.promise;
    const pending = call('responses', { model: 'openai/gpt-x', input: [] });
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCredits).toContain('reserveSessionSpend');
    await jest.advanceTimersByTimeAsync(150_000);
    const response = await pending;
    expect(response.status).toBe(502);
    expect(response.headers.get('x-canopy-gateway-delivery')).toBe('not-sent');
    expect((await response.json()).error.code).toBe('upstream_unavailable');
    reservation.resolve(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCreditsBodies.every((body) => body === '')).toBe(true);
    expect(
      mockCredits.filter((event) => event === 'cancelSessionAdmission'),
    ).toHaveLength(1);
    expect(mockCredits).not.toContain('debit');
  });

  it.each(['messages', 'responses'] as const)(
    'bounds pending %s admission even when the gateway sends early headers',
    async (route) => {
      const funding = deferred<void>();
      mockFundingWait = funding.promise;
      mockEarlyCreditsHeaders = true;
      let cancelled = false;
      mockCreditsResponse = async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 503 },
        );
      let settled = false;
      const pending = call(route, {
        model: 'anthropic/claude-sonnet-4',
        input: [],
        messages: [],
      }).then((response) => {
        settled = true;
        return response;
      });
      await jest.advanceTimersByTimeAsync(150_000);
      expect(settled).toBe(true);
      const response = await pending;
      expect(response.status).toBe(502);
      expect(response.headers.get('x-canopy-gateway-delivery')).toBe(
        'not-sent',
      );
      expect(await response.json()).toEqual({
        error: {
          canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
          code: 'upstream_unavailable',
          correlation_id: response.headers.get('x-canopy-request-id'),
          message:
            'AI Credits gateway did not send response headers before the deadline. [canopy:gateway_headers_timeout]',
        },
      });
      expect(cancelled).toBe(true);
      funding.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreditsBodies).toEqual(['']);
      expect(mockCredits).not.toContain('reserveSessionSpend');
      expect(mockCredits).not.toContain('debit');
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('disarms at headers and lets a long stream settle authoritative cost', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    mockCreditsResponse = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const pending = call('responses', { model: 'openai/gpt-x', input: [] });
    await jest.advanceTimersByTimeAsync(0);
    const response = await pending;
    expect(response.status).toBe(200);
    await jest.advanceTimersByTimeAsync(200_000);
    expect(mockCreditsSignal?.aborted).toBe(false);
    stream.enqueue(
      new TextEncoder().encode(
        'data: {"type":"response.completed","response":{"id":"gen-healthy","provider_metadata":{"gateway":{"cost":0.01}},"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      ),
    );
    stream.close();
    expect(await response.text()).toContain('gen-healthy');
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCredits).toContain('debit');
  });
});

describe('IBM Bob, through the shared Chat Completions adapter', () => {
  const BOB = 'https://api.us-east.bob.ibm.com/inference';
  const BOB_MODELS = [
    { ...MODELS[1], id: 'bob-fast', gatewayId: 'fast', label: 'fast' },
    { ...MODELS[0], id: 'bob-premium', gatewayId: 'premium', label: 'premium' },
  ];
  const chunk = (payload: Record<string, unknown>): string =>
    `data: ${JSON.stringify({ object: 'chat.completion.chunk', model: 'fast', ...payload })}\n\n`;
  const bobStream = (): Response =>
    new Response(
      [
        ': ping\n\n',
        chunk({ choices: [{ index: 0, delta: { content: 'Hi' } }] }),
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        chunk({
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
        }),
        chunk({
          choices: [],
          metadata: { 'x-bob-cache-expires-at-user': 'x' },
        }),
        'data: [DONE]\n\n',
      ].join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

  beforeEach(() => {
    mockBaseUrl = BOB;
    mockConfig = {
      ...mockConfig,
      modelGatewayBaseUrl: BOB,
      modelGatewayModels: BOB_MODELS,
    };
    mockUpstream = bobStream;
  });

  it('sends Bob Chat Completions with only x-api-key and answers each harness in its own protocol', async () => {
    const codex = await call('responses', {
      model: byog('bob-fast'),
      instructions: 'Be brief.',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello' }],
        },
      ],
    });
    expect(codex.status).toBe(200);
    const codexText = await codex.text();
    expect(codexText).toContain('event: response.completed');
    expect(codexText).toContain('"text":"Hi"');

    const claude = await call('messages', {
      model: byog('bob-premium'),
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(claude.status).toBe(200);
    const claudeText = await claude.text();
    expect(claudeText).toContain('event: message_stop');
    expect(claudeText).toContain('"stop_reason":"end_turn"');

    expect(mockSent.map(({ url, address }) => [url, address])).toEqual([
      [`${BOB}/v1/chat/completions`, '93.184.216.35'],
      [`${BOB}/v1/chat/completions`, '93.184.216.35'],
    ]);
    for (const sent of mockSent) {
      expect(Object.keys(sent.headers).sort()).toEqual([
        'accept',
        'content-type',
        'user-agent',
        'x-api-key',
      ]);
      expect(sent.headers['x-api-key']).toBe('member-gateway-key');
      expect(sent.headers['user-agent']).toMatch(
        /^bob-ide\/2\.0\.1 \(compatible; [a-z-]+-web\)$/,
      );
      expect(JSON.stringify(sent.headers)).not.toMatch(
        /csk_|session=|x-canopy|Bearer/,
      );
    }
    expect(JSON.parse(mockSent[0].body)).toMatchObject({
      model: 'fast',
      stream: true,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'hello' },
      ],
    });
    expect(JSON.parse(mockSent[1].body).model).toBe('premium');
    expect(mockCredits).toEqual([]);
  });

  it('sends a self-hosted Bob saved with its kind through the adapter at its own URL', async () => {
    const SELF_HOSTED = 'https://bob.example.com/inference';
    mockBaseUrl = SELF_HOSTED;
    mockConfig = {
      ...mockConfig,
      modelGatewayBaseUrl: SELF_HOSTED,
      modelGatewayKind: 'ibm-bob',
    };
    const codex = await call('responses', {
      model: byog('bob-fast'),
      input: 'hello',
    });
    expect(codex.status).toBe(200);
    expect(await codex.text()).toContain('event: response.completed');
    const claude = await call('messages', {
      model: byog('bob-premium'),
      stream: true,
      max_tokens: 32,
      system: 'Be brief.',
      messages: [
        { role: 'user', content: 'Hello.' },
        { role: 'system', content: [{ type: 'text', text: 'Environment.' }] },
        { role: 'user', content: 'Continue.' },
      ],
    });
    expect({ status: claude.status, body: await claude.text() }).toEqual({
      status: 200,
      body: expect.stringContaining('event: message_stop'),
    });
    expect(mockSent.map(({ url, address }) => [url, address])).toEqual([
      [`${SELF_HOSTED}/v1/chat/completions`, '93.184.216.36'],
      [`${SELF_HOSTED}/v1/chat/completions`, '93.184.216.36'],
    ]);
    expect(Object.keys(mockSent[0].headers).sort()).toEqual([
      'accept',
      'content-type',
      'user-agent',
      'x-api-key',
    ]);
    expect(mockSent[1].headers).toEqual(mockSent[0].headers);
    expect(mockSent[1].headers['x-api-key']).toBe('member-gateway-key');
    expect(JSON.parse(mockSent[1].body)).toMatchObject({
      model: 'premium',
      stream: true,
      messages: [
        { role: 'system', content: 'Be brief.\n\nEnvironment.' },
        { role: 'user', content: 'Hello.\n\nContinue.' },
      ],
    });
    expect(mockCredits).toEqual([]);
  });

  it('marks the key only on a 401, and reads an edge block as a refusal that keeps it', async () => {
    mockUpstream = () =>
      Response.json({ error: { message: 'invalid JWT' } }, { status: 401 });
    await expectRefusal(
      await call('responses', { model: byog('bob-fast'), input: 'hi' }),
      'gateway_key_rejected',
    );
    expect(mockRejected).toHaveLength(1);

    mockRejected.length = 0;
    mockUpstream = () =>
      new Response(
        '<!DOCTYPE html><title>Attention Required! | Cloudflare</title>',
        {
          status: 403,
          headers: { 'content-type': 'text/html' },
        },
      );
    const blocked = await call('responses', {
      model: byog('bob-fast'),
      input: 'hi',
    });
    await expectRefusal(blocked.clone(), 'gateway_refused');
    expect((await blocked.json()).error.message).toContain(
      'before checking the API key',
    );
    expect(mockRejected).toEqual([]);

    // Bob's own JSON 403 is a refusal of this request: its message, key kept.
    mockUpstream = () =>
      Response.json(
        { error: 'forbidden', message: 'Access denied' },
        { status: 403 },
      );
    const denied = await call('responses', {
      model: byog('bob-fast'),
      input: 'hi',
    });
    await expectRefusal(denied.clone(), 'gateway_refused');
    expect((await denied.json()).error.message).toContain('Access denied');
    expect(mockRejected).toEqual([]);

    // An HTML 401 is the edge too: refused, key kept.
    mockUpstream = () =>
      new Response('<!DOCTYPE html><title>401 Unauthorized</title>', {
        status: 401,
        headers: { 'content-type': 'text/html' },
      });
    await expectRefusal(
      await call('responses', { model: byog('bob-fast'), input: 'hi' }),
      'gateway_refused',
    );
    expect(mockRejected).toEqual([]);

    // Cloudflare's origin-error page passes through with its retryable status.
    mockUpstream = () =>
      new Response('<!DOCTYPE html><title>502 | Cloudflare</title>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      });
    const outage = await call('responses', {
      model: byog('bob-fast'),
      input: 'hi',
    });
    expect(outage.status).toBe(502);
    expect(mockRejected).toEqual([]);
    expect(mockCredits).toEqual([]);
  });

  it('refuses token counting without contacting Bob', async () => {
    const request = new Request(
      'https://canopy.test/api/v1/llm-proxy/anthropic/v1/messages/count_tokens',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer csk_session_token',
        },
        body: JSON.stringify({
          model: byog('bob-premium'),
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    );
    const response = await messages(request, {
      params: Promise.resolve({ path: ['v1', 'messages', 'count_tokens'] }),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).error.message).toContain('token counting');
    expect(mockSent).toEqual([]);
  });
});
