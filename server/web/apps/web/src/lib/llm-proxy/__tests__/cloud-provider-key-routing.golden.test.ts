// Golden: a cloud chat's `byok/` model reaches only Anthropic or OpenAI with
// the person's own key, through the real proxy routes and the real
// DNS-pinned transport. It must never touch AI Credits, never forward the
// session token, never log or echo the key, and refuse with the codes
// clients read.
import { byokModelGatewayId } from '@/lib/model-gateway/cloud-model-id';

const USER_ID = 7;
const PERSONAL_ORG = '33333333-3333-4333-8333-333333333333';
const ORG = '11111111-1111-4111-8111-111111111111';
const ANTHROPIC_KEY = 'sk-ant-person-secret-key';
const OPENAI_KEY = 'sk-proj-person-secret-key';
const TWINS = [
  {
    provider: 'anthropic',
    providerModelId: 'claude-x-1',
    hostedGatewayId: 'anthropic/claude-x',
    label: 'Claude X',
    contextWindow: 200000,
    harness: 'claude',
    thinkingLevels: [],
  },
  {
    provider: 'openai',
    providerModelId: 'gpt-x',
    hostedGatewayId: 'openai/gpt-x',
    label: 'GPT X',
    contextWindow: 200000,
    harness: 'codex',
    thinkingLevels: [],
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
const mockLogs: string[] = [];
const mockRejectWhere: unknown[] = [];
let mockUpstream: () => Response;
let mockProviderKeysOn: boolean;
let mockGatewayOn: boolean;
let mockOwner: { kind: 'personal' } | { kind: 'organization' };
let mockKey: Record<string, unknown>;
let mockOnlyGateway: boolean;
let mockPolicyBlocked: boolean;

jest.mock('@/lib/plugin-marketplaces/public-https-fetch', () => {
  const actual = jest.requireActual(
    '@/lib/plugin-marketplaces/public-https-fetch',
  );
  const addresses: Record<string, string> = {
    'api.anthropic.com': '160.79.104.10',
    'api.openai.com': '104.18.33.45',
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
            { address: addresses[host] ?? '10.0.0.5', family: 4 },
          ],
          request: async (
            target: URL,
            pinned: { address: string }[],
            _signal: AbortSignal,
            sent: { headers: Record<string, string>; body: string },
          ) => {
            mockSent.push({
              url: target.toString(),
              address: pinned[0].address,
              headers: sent.headers,
              body: sent.body,
            });
            return mockUpstream();
          },
        },
      }),
  };
});
jest.mock('@/lib/logger', () => {
  const record =
    (level: string) =>
    (...args: unknown[]): void => {
      mockLogs.push(`${level} ${JSON.stringify(args)}`);
    };
  const logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  };
  return { loggerFor: () => logger, logger };
});
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isCloudAiGatewayEnabled: async () => mockGatewayOn,
  isCloudProviderKeysEnabled: async () => mockProviderKeysOn,
  isAiGatewaySettingsEnabled: async () => true,
}));
jest.mock('@/lib/model-gateway/cloud-key', () => ({
  resolveCloudGatewayKey: async () => ({ ok: false, reason: 'no_key' }),
  markCloudGatewayKeyRejected: async () => {},
}));
jest.mock('@/lib/model-provider-keys/provider-key-service', () => {
  const actual = jest.requireActual(
    '@/lib/model-provider-keys/provider-key-service',
  );
  return {
    ...actual,
    resolveProviderKey: async ({ provider }: { provider: string }) =>
      mockKey.ok === true
        ? {
            ...mockKey,
            apiKey: provider === 'anthropic' ? ANTHROPIC_KEY : OPENAI_KEY,
          }
        : mockKey,
    markProviderKeyRejected: async (input: unknown) => {
      mockRejected.push(input);
    },
  };
});
jest.mock('@/lib/cloud/cloud-provider-key-models', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-provider-key-models'),
  loadProviderKeyTwins: async () => TWINS,
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    organization: {
      findFirst: async ({ where }: { where: { externalId: string } }) =>
        where.externalId === PERSONAL_ORG
          ? {
              config: {
                modelGatewayBaseUrl: 'https://gateway.example.com',
                modelGatewayModels: [
                  {
                    id: 'claude-g',
                    gatewayId: 'anthropic/claude-g',
                    label: 'Claude G',
                    harness: 'claude',
                    contextWindow: 200000,
                    supportedThinkingLevels: [],
                    toolSchemaProfile: 'standard',
                  },
                ],
                modelGatewayDisplayName: null,
                enforceMemberModelGateway: true,
                modelGatewayEnforced: mockOnlyGateway,
                modelGatewayPromptCachePassthrough: true,
              },
            }
          : null,
    },
    cloudProviderKey: {
      updateMany: async ({ where }: { where: unknown }) => {
        mockRejectWhere.push(where);
        return { count: 0 };
      },
    },
  },
}));
jest.mock('@/lib/llm-proxy/billing-source', () => ({
  resolveBillingSource: async () => {
    const user = {
      id: USER_ID,
      email: 'person@example.test',
      externalId: 'person',
      apiKeySource: 'COWORK_SESSION',
      personalOrganizationExternalId: PERSONAL_ORG,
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
          return { funded: true, fundingOrganizationId: null };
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
    owner:
      mockOwner.kind === 'personal'
        ? { kind: 'personal' }
        : { kind: 'organization', id: 10, externalId: ORG },
    source: 'core-session',
  }),
}));
jest.mock('@/lib/llm-proxy/pending-session-debits', () => {
  const record = (name: string) => async () => {
    mockCredits.push(name);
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
  isModelBlockedForUser: async () => mockPolicyBlocked,
  resolvePolicyOwner: async () => undefined,
}));
jest.mock('@/lib/feature-flags/org-projects', () => ({
  isCanopyOrgProjectsEnabledForApiUser: async () => false,
}));
jest.mock('@/lib/ai-gateway-models/strict-tool-schemas', () => ({
  isStrictToolSchemaGatewayModel: async () => false,
}));

// eslint-disable-next-line import/first
import { POST as messages } from '@/app/api/v1/llm-proxy/anthropic/[...path]/route';
// eslint-disable-next-line import/first
import { POST as responses } from '@/app/api/v1/llm-proxy/openai/responses/[...path]/route';

const realFetch = global.fetch;
const byok = (hostedGatewayId: string, userId = USER_ID) =>
  byokModelGatewayId({ userId, hostedGatewayId });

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
      'anthropic-beta': 'prompt-caching-2024-07-31',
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

const claude = () =>
  call('messages', {
    model: byok('anthropic/claude-x'),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
        ],
      },
    ],
  });

async function expectRefusal(response: Response, code: string): Promise<void> {
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body).toEqual({
    error: {
      canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
      code,
      correlation_id: response.headers.get('x-canopy-request-id'),
      message: expect.stringMatching(new RegExp(`\\S \\[canopy:${code}\\]$`)),
      type: 'invalid_request_error',
    },
  });
  expect(JSON.stringify(body)).not.toContain(ANTHROPIC_KEY);
  expect(JSON.stringify(body)).not.toContain(OPENAI_KEY);
}

beforeAll(() => {
  process.env.AI_GATEWAY_API_KEY = 'credits-service-key';
  global.fetch = async () => {
    mockCredits.push('credits-upstream');
    return new Response('data: {}\n\n', { status: 200 });
  };
});
afterAll(() => {
  global.fetch = realFetch;
});
beforeEach(() => {
  mockSent.length = 0;
  mockCredits.length = 0;
  mockRejected.length = 0;
  mockRejectWhere.length = 0;
  mockLogs.length = 0;
  mockProviderKeysOn = true;
  mockGatewayOn = true;
  mockOwner = { kind: 'personal' };
  mockOnlyGateway = false;
  mockPolicyBlocked = false;
  mockKey = {
    ok: true,
    revision: 5,
    modelIds: ['claude-x-1-20260101', 'gpt-x'],
    modelsListed: true,
  };
  mockUpstream = () =>
    new Response('data: {"type":"message_stop"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
});
afterEach(() => {
  // The key never reaches a log line, whatever the outcome.
  for (const line of mockLogs) {
    expect(line).not.toContain(ANTHROPIC_KEY);
    expect(line).not.toContain(OPENAI_KEY);
  }
});

it('streams Anthropic and OpenAI own-key models from the providers without AI Credits', async () => {
  const anthropic = await claude();
  expect(anthropic.status).toBe(200);
  expect(await anthropic.text()).toBe('data: {"type":"message_stop"}\n\n');
  const openai = await call('responses', {
    model: byok('openai/gpt-x'),
    input: [],
    prompt_cache_key: 'chat-1',
  });
  expect(openai.status).toBe(200);
  await openai.text();

  expect(mockSent.map(({ url, address }) => [url, address])).toEqual([
    ['https://api.anthropic.com/v1/messages?beta=true', '160.79.104.10'],
    ['https://api.openai.com/v1/responses', '104.18.33.45'],
  ]);
  // Anthropic takes `x-api-key`, never `authorization`.
  expect(Object.keys(mockSent[0].headers).sort()).toEqual([
    'anthropic-beta',
    'anthropic-version',
    'content-type',
    'x-api-key',
  ]);
  expect(mockSent[0].headers['x-api-key']).toBe(ANTHROPIC_KEY);
  expect(Object.keys(mockSent[1].headers).sort()).toEqual([
    'authorization',
    'content-type',
    'x-openai-internal-codex-responses-lite',
  ]);
  expect(mockSent[1].headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
  for (const sent of mockSent)
    expect(JSON.stringify(sent.headers)).not.toMatch(/csk_|session=|x-canopy/);

  const anthropicBody = JSON.parse(mockSent[0].body);
  expect(anthropicBody.model).toBe('claude-x-1');
  expect(anthropicBody.messages[0].content[0].cache_control).toEqual({
    type: 'ephemeral',
  });
  const openaiBody = JSON.parse(mockSent[1].body);
  expect(openaiBody.model).toBe('gpt-x');
  expect(openaiBody.prompt_cache_key).toBe('chat-1');
  expect(mockCredits).toEqual([]);
});

it('maps provider errors to marked refusals and never falls back to AI Credits', async () => {
  const cases: Array<[() => Response, string]> = [
    [() => Response.json({}, { status: 403 }), 'provider_refused'],
    [() => Response.json({}, { status: 402 }), 'provider_billing'],
    [() => Response.json({}, { status: 404 }), 'provider_model_unavailable'],
    [
      () =>
        Response.json(
          { error: { type: 'insufficient_quota', code: 'insufficient_quota' } },
          { status: 429 },
        ),
      'provider_billing',
    ],
    [
      () =>
        Response.json(
          {
            error: {
              type: 'invalid_request_error',
              message:
                'Your credit balance is too low to access the Anthropic API.',
            },
          },
          { status: 400 },
        ),
      'provider_billing',
    ],
    [
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example.com' },
        }),
      'provider_unreachable',
    ],
  ];
  for (const [upstream, code] of cases) {
    mockUpstream = upstream;
    await expectRefusal(await claude(), code);
  }
  mockUpstream = () => {
    throw new Error('connect ECONNREFUSED');
  };
  await expectRefusal(await claude(), 'provider_unreachable');
  expect(mockRejected).toEqual([]);
  expect(mockCredits).toEqual([]);
});

it('maps OpenAI quota exhaustion on the Responses route to a billing refusal', async () => {
  const gpt = () =>
    call('responses', { model: byok('openai/gpt-x'), input: [] });
  // OpenAI reports an exhausted quota as a 429; classified by body, not
  // passed through as an ordinary rate limit.
  mockUpstream = () =>
    Response.json(
      { error: { type: 'insufficient_quota', code: 'insufficient_quota' } },
      { status: 429 },
    );
  await expectRefusal(await gpt(), 'provider_billing');
  // An ordinary rate limit stays the provider's own 429.
  mockUpstream = () =>
    Response.json(
      { error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' } },
      { status: 429 },
    );
  expect((await gpt()).status).toBe(429);
  expect(mockRejected).toEqual([]);
  expect(mockCredits).toEqual([]);
});

it('passes ordinary 429 and 5xx through unchanged', async () => {
  mockUpstream = () =>
    Response.json(
      { error: { type: 'rate_limit_error', message: 'Slow down' } },
      { status: 429, headers: { 'retry-after': '7' } },
    );
  const limited = await claude();
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('7');
  expect(await limited.json()).toEqual({
    error: { type: 'rate_limit_error', message: 'Slow down' },
  });
  mockUpstream = () => new Response('overloaded', { status: 529 });
  const overloaded = await claude();
  expect(overloaded.status).toBe(529);
  expect(await overloaded.text()).toBe('overloaded');
  expect(mockCredits).toEqual([]);
});

it('marks the key revision the request used as rejected on a 401', async () => {
  mockUpstream = () => Response.json({}, { status: 401 });
  await expectRefusal(await claude(), 'provider_key_rejected');
  expect(mockRejected).toEqual([
    { userId: USER_ID, provider: 'anthropic', revision: 5 },
  ]);
  expect(mockCredits).toEqual([]);
});

it('marks only that revision, so a late 401 never marks a newer key', async () => {
  const { markProviderKeyRejected } = jest.requireActual<
    typeof import('@/lib/model-provider-keys/provider-key-service')
  >('@/lib/model-provider-keys/provider-key-service');
  await markProviderKeyRejected({
    userId: USER_ID,
    provider: 'anthropic',
    revision: 4,
  });
  expect(mockRejectWhere).toEqual([
    expect.objectContaining({
      userId: USER_ID,
      provider: 'ANTHROPIC',
      revision: 4,
      lastRejectedAt: null,
    }),
  ]);
});

it("refuses another person's own-key id", async () => {
  await expectRefusal(
    await call('messages', {
      model: byok('anthropic/claude-x', USER_ID + 1),
      messages: [],
    }),
    'provider_model_unavailable',
  );
  expect(mockSent).toEqual([]);
});

it('refuses an own-key model under "only this gateway"', async () => {
  mockOnlyGateway = true;
  await expectRefusal(await claude(), 'gateway_required');
  expect(mockSent).toEqual([]);
});

it('refuses with the flag off, for an organization, on a harness mismatch, and without a usable key', async () => {
  mockProviderKeysOn = false;
  await expectRefusal(await claude(), 'provider_key_feature_off');
  mockProviderKeysOn = true;

  mockOwner = { kind: 'organization' };
  await expectRefusal(await claude(), 'provider_key_owner_unsupported');
  mockOwner = { kind: 'personal' };

  // An Anthropic model through the Responses route.
  await expectRefusal(
    await call('responses', {
      model: byok('anthropic/claude-x'),
      input: [],
    }),
    'provider_model_unavailable',
  );

  mockKey = { ok: false, reason: 'rejected' };
  await expectRefusal(await claude(), 'provider_key_missing');
  mockKey = { ok: false, reason: 'no_key' };
  await expectRefusal(await claude(), 'provider_key_missing');

  mockKey = { ok: true, revision: 5, modelIds: ['gpt-x'], modelsListed: true };
  await expectRefusal(await claude(), 'provider_model_unavailable');

  expect(mockSent).toEqual([]);
  expect(mockCredits).toEqual([]);
});
