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

const ask = (modelId: string, organizationId = ORG) =>
  call(/claude|premium|other/.test(modelId) ? 'messages' : 'responses', {
    model: modelId.includes('/') ? modelId : byog(modelId, organizationId),
    max_tokens: 32,
    messages: [{ role: 'user', content: 'hello' }],
    input: 'hello',
  });

async function refusal(response: Response) {
  const { error } = await response.json();
  expect(error).toEqual({
    canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
    code: expect.any(String),
    correlation_id: response.headers.get('x-canopy-request-id'),
    message: expect.stringMatching(/\S \[canopy:[a-z_]+\]$/),
    ...(response.status === 400 ? { type: 'invalid_request_error' } : {}),
  });
  return { status: response.status, code: error.code, message: error.message };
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

const BOB = 'https://api.us-east.bob.ibm.com/inference';
const SELF_HOSTED_BOB = 'https://bob.example.com/inference';

function useBob(url = BOB) {
  mockBaseUrl = url;
  mockConfig = {
    ...mockConfig,
    modelGatewayBaseUrl: url,
    ...(url === BOB ? {} : { modelGatewayKind: 'ibm-bob' }),
    modelGatewayModels: [
      { ...MODELS[1], id: 'bob-fast', gatewayId: 'fast' },
      { ...MODELS[0], id: 'bob-premium', gatewayId: 'premium' },
    ],
  };
}

describe('a cloud chat on its organization’s own gateway', () => {
  it('streams Claude and Codex models with only the member’s gateway key, and no AI Credits', async () => {
    for (const model of ['claude-x', 'gpt-x']) {
      const response = await ask(model);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('data: {"type":"message_stop"}\n\n');
    }
    const headers = {
      authorization: 'Bearer member-gateway-key',
      'content-type': 'application/json',
    };
    expect(
      mockSent.map((sent) => ({ ...sent, body: JSON.parse(sent.body).model })),
    ).toEqual([
      {
        url: 'https://gateway.example.com/v1/messages?beta=true',
        address: '93.184.216.34',
        headers: { ...headers, 'anthropic-version': '2023-06-01' },
        body: 'anthropic/claude-x',
      },
      {
        url: 'https://gateway.example.com/v1/responses',
        address: '93.184.216.34',
        headers: { ...headers, 'x-openai-internal-codex-responses-lite': '1' },
        body: 'openai/gpt-x',
      },
    ]);
    expect(mockCredits).toEqual([]);
  });

  const html = (status: number) =>
    new Response('<!DOCTYPE html><title>Cloudflare</title>', {
      status,
      headers: { 'content-type': 'text/html' },
    });
  const says = (status: number, message: string) =>
    Response.json({ error: { message } }, { status });

  it.each<[string, string, Response, string, boolean?]>([
    [
      'rejects the key',
      'claude-x',
      says(401, ''),
      'Your AI gateway rejected the API key. Save it again in AI gateway settings.',
      true,
    ],
    [
      'refuses, quoting it with its markdown escaped',
      'gpt-x',
      says(403, 'No access.\n[Upgrade](javascript:alert(1)) ![x](y)'),
      'Your AI gateway refused the request: No access. \\[Upgrade\\]\\(javascript:alert\\(1\\)\\) \\!\\[x\\]\\(y\\)',
    ],
    [
      'is Bob, rejecting the key',
      'bob-fast',
      says(401, 'invalid JWT'),
      'rejected the API key',
      true,
    ],
    [
      'is Bob, refusing',
      'bob-fast',
      Response.json({ message: 'Access denied' }, { status: 403 }),
      'Access denied',
    ],
    [
      'is Bob, blocked (403)',
      'bob-fast',
      html(403),
      'before checking the API key',
    ],
    [
      'is Bob, blocked (401)',
      'bob-fast',
      html(401),
      'before checking the API key',
    ],
  ])(
    'explains when the gateway %s, and drops only a rejected key',
    async (_what, model, answer, message, dropsKey = false) => {
      if (model === 'bob-fast') useBob();
      mockUpstream = () => answer;
      expect(await refusal(await ask(model))).toEqual({
        status: 400,
        code: dropsKey ? 'gateway_key_rejected' : 'gateway_refused',
        message: expect.stringContaining(message),
      });
      expect(mockRejected).toEqual(
        dropsKey
          ? [{ userId: USER_ID, organizationId: ORG, keyRevision: '5:2' }]
          : [],
      );
      expect(mockCredits).toEqual([]);
    },
  );

  it('passes on a Bob outage and keeps the key', async () => {
    useBob();
    mockUpstream = () => html(502);
    expect((await ask('bob-fast')).status).toBe(502);
    expect(mockRejected).toEqual([]);
  });

  const gateways = (enabled: boolean) => {
    const gateway = {
      id: 1,
      externalId: '33333333-3333-4333-8333-333333333333',
      position: 0,
      displayName: null,
      baseUrl: 'https://gateway.example.com',
      kind: null,
      models: MODELS,
      enabled,
    };
    mockConfig = {
      ...mockConfig,
      externalId: '55555555-5555-4555-8555-555555555555',
      aiGateways: [
        gateway,
        {
          ...gateway,
          id: 2,
          externalId: '44444444-4444-4444-8444-444444444444',
          position: 1,
          baseUrl: 'https://bob.example.com',
          models: [{ ...MODELS[0], id: 'other-x' }],
        },
      ],
    };
  };

  it('uses the default one of several gateways', async () => {
    gateways(true);
    expect((await ask('claude-x')).status).toBe(200);
    expect(mockSent.map(({ url }) => url)).toEqual([
      'https://gateway.example.com/v1/messages?beta=true',
    ]);
  });

  it.each<[string, () => unknown, string, string, string?]>([
    [
      'a gateway off the public internet',
      () => (mockBaseUrl = 'https://private.example.com'),
      'gpt-x',
      'gateway_unreachable',
    ],
    [
      'another organization’s model',
      () => undefined,
      'claude-x',
      'gateway_model_not_offered',
      OTHER_ORG,
    ],
    [
      'a model of a gateway that is not the default',
      () => gateways(true),
      'other-x',
      'gateway_model_not_offered',
    ],
    [
      'a gateway that is switched off',
      () => gateways(false),
      'claude-x',
      'gateway_model_not_offered',
    ],
    [
      'gateway models while the feature is off',
      () => (mockFlagOn = false),
      'claude-x',
      'gateway_feature_off',
    ],
    [
      'AI Credits models when only the gateway is allowed',
      () => (mockConfig.modelGatewayEnforced = true),
      'anthropic/claude-sonnet-4',
      'gateway_required',
    ],
  ])(
    'refuses %s without sending',
    async (_what, arrange, model, code, org = ORG) => {
      arrange();
      expect(await refusal(await ask(model, org))).toMatchObject({
        status: 400,
        code,
      });
      expect(mockSent).toEqual([]);
      expect(mockCredits).toEqual([]);
    },
  );

  it.each([
    ['IBM’s', BOB, '93.184.216.35'],
    ['a self-hosted', SELF_HOSTED_BOB, '93.184.216.36'],
  ])(
    'talks Chat Completions to %s Bob and answers each harness in its own protocol',
    async (_whose, url, address) => {
      useBob(url);
      const chunk = (payload: Record<string, unknown>) =>
        `data: ${JSON.stringify({ object: 'chat.completion.chunk', model: 'fast', ...payload })}\n\n`;
      mockUpstream = () =>
        new Response(
          [
            ': ping\n\n',
            chunk({ choices: [{ index: 0, delta: { content: 'Hi' } }] }),
            chunk({
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            }),
            chunk({
              choices: [],
              usage: {
                prompt_tokens: 9,
                completion_tokens: 1,
                total_tokens: 10,
              },
            }),
            chunk({ choices: [], metadata: { 'x-bob-cache': 'x' } }),
            'data: [DONE]\n\n',
          ].join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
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
      const codexText = await codex.text();
      expect(codexText).toContain('event: response.completed');
      expect(codexText).toContain('"text":"Hi"');
      const claude = await call('messages', {
        model: byog('bob-premium'),
        max_tokens: 32,
        system: 'Be brief.',
        messages: [
          { role: 'user', content: 'Hello.' },
          { role: 'system', content: [{ type: 'text', text: 'Environment.' }] },
          { role: 'user', content: 'Continue.' },
        ],
      });
      const claudeText = await claude.text();
      expect(claudeText).toContain('event: message_stop');
      expect(claudeText).toContain('"stop_reason":"end_turn"');

      const sent = {
        url: `${url}/v1/chat/completions`,
        address,
        headers: {
          accept: expect.any(String),
          'content-type': 'application/json',
          'user-agent': expect.stringMatching(
            /^bob-ide\/2\.0\.1 \(compatible; [a-z-]+-web\)$/,
          ),
          'x-api-key': 'member-gateway-key',
        },
      };
      expect(
        mockSent.map(({ body, ...rest }) => {
          const { model, stream, messages: said } = JSON.parse(body);
          return { ...rest, model, stream, said };
        }),
      ).toEqual([
        {
          ...sent,
          model: 'fast',
          stream: true,
          said: [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: 'hello' },
          ],
        },
        {
          ...sent,
          model: 'premium',
          stream: true,
          said: [
            { role: 'system', content: 'Be brief.\n\nEnvironment.' },
            { role: 'user', content: 'Hello.\n\nContinue.' },
          ],
        },
      ]);
      expect(mockCredits).toEqual([]);
    },
  );

  it('refuses to count tokens on Bob, which cannot', async () => {
    useBob();
    const response = await messages(
      new Request('https://canopy.test/api/v1/llm-proxy/anthropic', {
        method: 'POST',
        headers: { authorization: 'Bearer csk_session_token' },
        body: JSON.stringify({ model: byog('bob-premium'), messages: [] }),
      }),
      { params: Promise.resolve({ path: ['v1', 'messages', 'count_tokens'] }) },
    );
    expect(response.status).toBe(404);
    expect((await response.json()).error.message).toContain('token counting');
    expect(mockSent).toEqual([]);
  });
});

describe('a cloud chat on AI Credits', () => {
  const CREDITS = 'anthropic/claude-sonnet-4';

  function deferred<T>() {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  beforeEach(() => {
    mockFlagOn = false;
    mockCreditsResponse = (signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('is refused at 0 credits before anything is sent or charged', async () => {
    mockFlagOn = true;
    mockFunded = false;
    mockCreditsResponse = async () => new Response('data: {}\n\n');
    const refused = await ask(CREDITS);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({
      error: { code: 'no_billing_source', reason: 'personal_wallet_empty' },
    });
    expect(mockCredits).not.toContain('reserveSessionSpend');
    expect(mockCredits).not.toContain('debit');
    expect(mockCreditsBodies.join('')).toBe('');
  });

  const timedOut = {
    status: 502,
    message: expect.stringContaining(
      'AI Credits gateway did not send response headers before the deadline.',
    ),
  };

  it.each([CREDITS, 'openai/gpt-x'])(
    'gives up on %s after 150 seconds in all, saying the request may have run',
    async (model) => {
      jest.useFakeTimers();
      const preparation = deferred<void>();
      mockPreFetchWait = preparation.promise;
      const settled = jest.fn();
      const pending = ask(model);
      void pending.then(settled);
      await jest.advanceTimersByTimeAsync(25_000);
      preparation.resolve();
      await jest.advanceTimersByTimeAsync(124_999);
      expect(mockCreditsBodies).toHaveLength(1);
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalled();
      const response = await pending;
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-canopy-gateway-delivery')).toBe(
        'ambiguous',
      );
      expect(await refusal(response)).toEqual({
        ...timedOut,
        code: 'proxy_internal_error',
      });
      expect(mockCreditsSignal?.aborted).toBe(true);
      expect(mockCredits).toContain('reserveSessionSpend');
      expect(mockCredits).not.toContain('cancelSessionAdmission');
      expect(mockCredits).not.toContain('debit');
    },
  );

  it('cancels a reservation that only arrives after it gave up, and never sends the request', async () => {
    jest.useFakeTimers();
    const reservation = deferred<boolean>();
    mockReservationWait = reservation.promise;
    const pending = ask('openai/gpt-x');
    await jest.advanceTimersByTimeAsync(150_000);
    const response = await pending;
    expect(response.headers.get('x-canopy-gateway-delivery')).toBe('not-sent');
    expect(await refusal(response)).toEqual({
      ...timedOut,
      code: 'upstream_unavailable',
    });
    reservation.resolve(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCreditsBodies.join('')).toBe('');
    expect(
      mockCredits.filter((event) => event === 'cancelSessionAdmission'),
    ).toHaveLength(1);
    expect(mockCredits).not.toContain('debit');
  });

  it('gives up while credits are still being checked, even if the gateway answered early', async () => {
    jest.useFakeTimers();
    const funding = deferred<void>();
    mockFundingWait = funding.promise;
    mockEarlyCreditsHeaders = true;
    const cancel = jest.fn();
    mockCreditsResponse = async () =>
      new Response(new ReadableStream({ cancel }), { status: 503 });
    const pending = ask(CREDITS);
    await jest.advanceTimersByTimeAsync(150_000);
    const response = await pending;
    expect(response.headers.get('x-canopy-gateway-delivery')).toBe('not-sent');
    expect(await refusal(response)).toEqual({
      ...timedOut,
      code: 'upstream_unavailable',
    });
    expect(cancel).toHaveBeenCalled();
    funding.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCreditsBodies).toEqual(['']);
    expect(mockCredits).not.toContain('reserveSessionSpend');
    expect(mockCredits).not.toContain('debit');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('streams for as long as the answer takes once it began, then charges its cost', async () => {
    jest.useFakeTimers();
    const { readable, writable } = new TransformStream<Uint8Array>();
    mockCreditsResponse = async () =>
      new Response(readable, {
        headers: { 'content-type': 'text/event-stream' },
      });
    const pending = ask('openai/gpt-x');
    await jest.advanceTimersByTimeAsync(0);
    const response = await pending;
    expect(response.status).toBe(200);
    await jest.advanceTimersByTimeAsync(200_000);
    expect(mockCreditsSignal?.aborted).toBe(false);
    const text = response.text();
    const writer = writable.getWriter();
    await writer.write(
      new TextEncoder().encode(
        'data: {"type":"response.completed","response":{"id":"gen-healthy","provider_metadata":{"gateway":{"cost":0.01}},"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      ),
    );
    await writer.close();
    expect(await text).toContain('gen-healthy');
    await jest.advanceTimersByTimeAsync(0);
    expect(mockCredits).toContain('debit');
  });
});
