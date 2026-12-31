import { POST as messages } from '@/app/api/v1/llm-proxy/anthropic/[...path]/route';
import { POST as responses } from '@/app/api/v1/llm-proxy/openai/responses/[...path]/route';
import { byokModelGatewayId } from '@/lib/model-gateway/cloud-model-id';

const USER_ID = 7;
const PERSONAL_ORG = '33333333-3333-4333-8333-333333333333';
const ORG = '11111111-1111-4111-8111-111111111111';
const KEYS = {
  anthropic: 'sk-ant-person-secret-key',
  openai: 'sk-proj-person-secret-key',
};
const mockTwin = (
  provider: string,
  providerModelId: string,
  hostedGatewayId: string,
  harness: string,
) => ({
  provider,
  providerModelId,
  hostedGatewayId,
  label: hostedGatewayId,
  contextWindow: 200000,
  harness,
  thinkingLevels: [],
});

type Sent = {
  url: string;
  address: string;
  headers: Record<string, string>;
  body: string;
};
const mockSent: Sent[] = [];
const mockCredits: string[] = [];
const mockLogs: string[] = [];
const mockDefaults = () => ({
  upstream: (): Response =>
    new Response('data: {"type":"message_stop"}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }),
  keysOn: true,
  owner: 'personal',
  onlyGateway: false,
  policyBlocked: false,
  noKey: '',
  listed: ['claude-x-1-20260101', 'gpt-x'],
  saved: {
    userId: USER_ID,
    provider: 'ANTHROPIC',
    revision: 5,
    rejected: false,
  },
});
let mockState = mockDefaults();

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
            return mockState.upstream();
          },
        },
      }),
  };
});
jest.mock('@/lib/logger', () => {
  const record = (...args: unknown[]): void => {
    mockLogs.push(JSON.stringify(args));
  };
  const logger = {
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: () => logger,
  };
  return { loggerFor: () => logger, logger };
});
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isCloudAiGatewayEnabled: async () => true,
  isCloudProviderKeysEnabled: async () => mockState.keysOn,
}));
jest.mock('@/lib/model-provider-keys/provider-key-service', () => ({
  ...jest.requireActual('@/lib/model-provider-keys/provider-key-service'),
  resolveProviderKey: async (input: { provider: keyof typeof KEYS }) =>
    mockState.noKey
      ? { ok: false, reason: mockState.noKey }
      : {
          ok: true,
          apiKey: KEYS[input.provider],
          revision: mockState.saved.revision,
          modelIds: mockState.listed,
          modelsListed: true,
        },
}));
jest.mock('@/lib/cloud/cloud-provider-key-models', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-provider-key-models'),
  loadProviderKeyTwins: async () => [
    mockTwin('anthropic', 'claude-x-1', 'anthropic/claude-x', 'claude'),
    mockTwin('openai', 'gpt-x', 'openai/gpt-x', 'codex'),
  ],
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
                modelGatewayEnforced: mockState.onlyGateway,
                modelGatewayPromptCachePassthrough: true,
              },
            }
          : null,
    },
    cloudProviderKey: {
      updateMany: async ({
        where,
      }: {
        where: { userId: number; provider: string; revision: number };
      }) => {
        const { saved } = mockState;
        const count =
          saved.userId === where.userId &&
          saved.provider === where.provider &&
          saved.revision === where.revision
            ? 1
            : 0;
        if (count) saved.rejected = true;
        return { count };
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
    owner: { kind: mockState.owner, id: 10, externalId: ORG },
    source: 'core-session',
  }),
}));
jest.mock('@/lib/llm-proxy/pending-session-debits', () =>
  Object.fromEntries(
    [
      'cancelSessionAdmission',
      'finalizeSessionSpendWithoutDebit',
      'recordPendingSessionGeneration',
      'markPendingSessionDebitDisposition',
      'PENDING_SESSION_DEBIT_DISPOSITION',
      'recordProxyAdmissionReceipt',
      'reserveSessionSpendWithReceipt',
      'settlePendingSessionDebit',
      'updatePendingSessionDebitReceipt',
    ].map((name) => [
      name,
      async () => {
        mockCredits.push(name);
        return true;
      },
    ]),
  ),
);
jest.mock('@/lib/billing/debit-with-org-fallback', () => ({
  debitWithOrgFallback: async () => {
    mockCredits.push('debit');
  },
}));
jest.mock('@/lib/model-policy/model-policy-service', () => ({
  isModelBlockedForUser: async () => mockState.policyBlocked,
  resolvePolicyOwner: async () => undefined,
}));
jest.mock('@/lib/ai-gateway-models/strict-tool-schemas', () => ({
  isStrictToolSchemaGatewayModel: async () => false,
}));

const realFetch = global.fetch;

function call(
  route: 'messages' | 'responses',
  hostedGatewayId: string,
  body: Record<string, unknown> = {},
  userId = USER_ID,
): Promise<Response> {
  const [url, path] =
    route === 'messages'
      ? ['anthropic/v1/messages?beta=true', ['v1', 'messages']]
      : ['openai/responses/v1/responses', ['v1', 'responses']];
  const request = new Request(`https://canopy.test/api/v1/llm-proxy/${url}`, {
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
    body: JSON.stringify({
      stream: true,
      model: byokModelGatewayId({ userId, hostedGatewayId }),
      ...body,
    }),
  });
  const context = { params: Promise.resolve({ path }) };
  return route === 'messages'
    ? messages(request, context)
    : responses(request, context);
}
const claude = (userId = USER_ID) =>
  call('messages', 'anthropic/claude-x', { messages: [] }, userId);
const gpt = () => call('responses', 'openai/gpt-x', { input: [] });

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
  expect(JSON.stringify(body)).not.toMatch(/person-secret-key/);
}

beforeAll(() => {
  process.env.AI_GATEWAY_API_KEY = 'credits-service-key';
  global.fetch = async () => {
    mockCredits.push('credits-upstream');
    return new Response('data: {}\n\n');
  };
});
afterAll(() => {
  global.fetch = realFetch;
});
beforeEach(() => {
  mockSent.length = 0;
  mockCredits.length = 0;
  mockLogs.length = 0;
  mockState = mockDefaults();
});
afterEach(() => {
  expect(mockCredits).toEqual([]);
  expect(mockLogs.join()).not.toMatch(/person-secret-key/);
});

it('streams a model on your own key straight from its provider, sending only what the provider needs', async () => {
  const cached = {
    type: 'text',
    text: 'hi',
    cache_control: { type: 'ephemeral' },
  };
  const anthropic = await call('messages', 'anthropic/claude-x', {
    messages: [{ role: 'user', content: [cached] }],
  });
  expect(anthropic.status).toBe(200);
  expect(await anthropic.text()).toBe('data: {"type":"message_stop"}\n\n');
  const openai = await call('responses', 'openai/gpt-x', {
    input: [],
    prompt_cache_key: 'chat-1',
  });
  expect(openai.status).toBe(200);
  await openai.text();

  expect(
    mockSent.map(({ body, ...sent }) => ({ ...sent, body: JSON.parse(body) })),
  ).toEqual([
    {
      url: 'https://api.anthropic.com/v1/messages?beta=true',
      address: '160.79.104.10',
      headers: {
        'anthropic-beta': 'prompt-caching-2024-07-31',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'x-api-key': KEYS.anthropic,
      },
      body: expect.objectContaining({
        model: 'claude-x-1',
        messages: [{ role: 'user', content: [cached] }],
      }),
    },
    {
      url: 'https://api.openai.com/v1/responses',
      address: '104.18.33.45',
      headers: {
        authorization: `Bearer ${KEYS.openai}`,
        'content-type': 'application/json',
        'x-openai-internal-codex-responses-lite': '1',
      },
      body: expect.objectContaining({
        model: 'gpt-x',
        prompt_cache_key: 'chat-1',
      }),
    },
  ]);
});

const failure =
  (status: number, error: object = {}) =>
  () =>
    Response.json({ error }, { status });
const NO_QUOTA = { type: 'insufficient_quota', code: 'insufficient_quota' };
const LOW_BALANCE = {
  type: 'invalid_request_error',
  message: 'Your credit balance is too low to access the Anthropic API.',
};
const redirect = () =>
  new Response(null, {
    status: 302,
    headers: { location: 'https://elsewhere.example.com' },
  });
const unreachable = () => {
  throw new Error('connect ECONNREFUSED');
};

it.each([
  ['a refusal', claude, failure(403), 'provider_refused'],
  ['an unpaid account', claude, failure(402), 'provider_billing'],
  ['a missing model', claude, failure(404), 'provider_model_unavailable'],
  ['no quota left', claude, failure(429, NO_QUOTA), 'provider_billing'],
  ['no OpenAI quota left', gpt, failure(429, NO_QUOTA), 'provider_billing'],
  ['a low balance', claude, failure(400, LOW_BALANCE), 'provider_billing'],
  ['a redirect', claude, redirect, 'provider_unreachable'],
  ['no connection', claude, unreachable, 'provider_unreachable'],
])(
  'explains %s from the provider, keeping the key and AI Credits untouched',
  async (_case, send, upstream, code) => {
    mockState.upstream = upstream;
    await expectRefusal(await send(), code);
    expect(mockState.saved.rejected).toBe(false);
  },
);

it.each([
  ['Anthropic rate limit', claude, 429, '7'],
  ['OpenAI rate limit', gpt, 429, '7'],
  ['overload', claude, 529, null],
])(
  'passes an ordinary %s through unchanged',
  async (_case, send, status, retryAfter) => {
    const error = {
      type: 'rate_limit_exceeded',
      code: 'rate_limit_exceeded',
      message: 'Slow down',
    };
    const headers = retryAfter ? { 'retry-after': retryAfter } : undefined;
    mockState.upstream = () => Response.json({ error }, { status, headers });
    const response = await send();
    expect(response.status).toBe(status);
    expect(response.headers.get('retry-after')).toBe(retryAfter);
    expect(await response.json()).toEqual({ error });
  },
);

it.each([
  ['asks for the key again when the provider rejects it', 5, true],
  ['keeps a key saved while the rejected request was running', 6, false],
])('%s', async (_title, savedRevision, rejected) => {
  mockState.upstream = () => {
    mockState.saved.revision = savedRevision;
    return failure(401)();
  };
  await expectRefusal(await claude(), 'provider_key_rejected');
  expect(mockState.saved.rejected).toBe(rejected);
});

it.each<[string, Partial<typeof mockState>, () => Promise<Response>, string]>([
  [
    "another person's key",
    {},
    () => claude(USER_ID + 1),
    'provider_model_unavailable',
  ],
  [
    'an account limited to its own gateway',
    { onlyGateway: true },
    claude,
    'gateway_required',
  ],
  ['keys switched off', { keysOn: false }, claude, 'provider_key_feature_off'],
  [
    'work owned by an organization',
    { owner: 'organization' },
    claude,
    'provider_key_owner_unsupported',
  ],
  [
    'a model from the wrong agent',
    {},
    () => call('responses', 'anthropic/claude-x', { input: [] }),
    'provider_model_unavailable',
  ],
  ['a rejected key', { noKey: 'rejected' }, claude, 'provider_key_missing'],
  ['no saved key', { noKey: 'no_key' }, claude, 'provider_key_missing'],
  [
    'a model the key does not list',
    { listed: ['gpt-x'] },
    claude,
    'provider_model_unavailable',
  ],
  [
    'a model blocked by policy',
    { policyBlocked: true },
    claude,
    'provider_model_unavailable',
  ],
])('refuses %s before anything is sent', async (_case, state, send, code) => {
  Object.assign(mockState, state);
  await expectRefusal(await send(), code);
  expect(mockSent).toEqual([]);
});
