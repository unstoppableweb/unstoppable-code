// Golden: the web first-visit "Connect your subscriptions" card shows once, only
// to a new signed-in account while a provider flag is on, and a 0-credit
// send on the person's own key goes out instead of waiting for credits
// (CAN-7502). Both flags off must cost no reads and change nothing.
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { resolveConnectProvidersOnboarding } from '@/lib/account/connect-providers-onboarding';
import {
  CONNECT_PROVIDERS_ONBOARDING_STEP,
  markWebOnboardingCompleted,
} from '@/lib/account/onboarding-profile-service';
import {
  decideSendFunding,
  type SendFundingRead,
} from '@/lib/cloud-client/send-funding';
import {
  resolveWebBillingReadiness,
  webBillingGateScopeKey,
  type WebBillingReadinessInput,
} from '@/lib/cloud-client/billing-readiness';

const mockReads: string[] = [];
const mockSql: string[] = [];
let mockKeysFlag = false;
let mockGatewayFlag = false;
let mockCompleted: string[] = [];
let mockHasChat = false;
let mockGatewayFails = false;

jest.mock('@/lib/prisma', () => ({
  prisma: {
    userOnboardingProfile: {
      findUnique: async () => {
        mockReads.push('marker');
        return { webOnboardingCompleted: mockCompleted };
      },
    },
    cloudChat: {
      findFirst: async () => {
        mockReads.push('chat');
        return mockHasChat ? { id: 1 } : null;
      },
    },
    $executeRaw: async (strings: TemplateStringsArray) => {
      mockSql.push(strings.join('?'));
      return 1;
    },
  },
}));
jest.mock('@/lib/feature-flags/ai-gateway', () => ({
  isCloudProviderKeysEnabled: async () => mockKeysFlag,
  isCloudAiGatewayEnabled: async () => mockGatewayFlag,
}));
jest.mock('@/lib/model-provider-keys/provider-key-service', () => ({
  readProviderKeyStatuses: async () => {
    mockReads.push('keys');
    return [
      {
        provider: 'anthropic',
        status: 'none',
        keyHint: null,
        modelCount: 0,
        modelsListed: false,
        savedAt: null,
        revision: 0,
      },
    ];
  },
}));
jest.mock('@/lib/model-gateway/page-data', () => ({
  readAiGatewayPageData: async () => {
    mockReads.push('gateway');
    if (mockGatewayFails) throw new Error('gateway settings off');
    return {
      kind: 'account.ai-gateway',
      data: { organizationId: 'personal-org', gateway: null },
    };
  },
}));
jest.mock('@/lib/logger', () => ({
  loggerFor: () => ({ warn: () => {}, info: () => {}, error: () => {} }),
}));
jest.mock('server-only', () => ({}));

const user: CurrentAccountUser = {
  id: 7,
  externalId: 'user-7',
  name: 'Sam',
  email: 'sam@example.test',
  emailVerified: true,
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  twoFactorEnabled: false,
  isAnonymous: false,
  inviteLimit: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  personalOrganizationId: 1,
  personalOrganizationExternalId: 'personal-org',
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
};

beforeEach(() => {
  mockReads.length = 0;
  mockSql.length = 0;
  mockKeysFlag = false;
  mockGatewayFlag = false;
  mockCompleted = [];
  mockHasChat = false;
  mockGatewayFails = false;
});

describe('first-visit card resolver', () => {
  it('both flags off: no card and no other read', async () => {
    await expect(
      resolveConnectProvidersOnboarding(user, { cloudAgentsEnabled: true }),
    ).resolves.toBeNull();
    expect(mockReads).toEqual([]);
  });

  it('cloud agents off or a guest: no card and no read', async () => {
    mockKeysFlag = true;
    await expect(
      resolveConnectProvidersOnboarding(user, { cloudAgentsEnabled: false }),
    ).resolves.toBeNull();
    await expect(
      resolveConnectProvidersOnboarding(
        { ...user, isAnonymous: true },
        { cloudAgentsEnabled: true },
      ),
    ).resolves.toBeNull();
    expect(mockReads).toEqual([]);
  });

  it('a new account with provider keys on gets the card with its keys', async () => {
    mockKeysFlag = true;
    const card = await resolveConnectProvidersOnboarding(user, {
      cloudAgentsEnabled: true,
    });
    expect(card?.keys?.[0]?.provider).toBe('anthropic');
    expect(card?.gateway).toBeNull();
    expect(mockReads).not.toContain('gateway');
  });

  it('the gateway flag alone offers the gateway; a failed gateway read drops only it', async () => {
    mockGatewayFlag = true;
    const gatewayOnly = await resolveConnectProvidersOnboarding(user, {
      cloudAgentsEnabled: true,
    });
    expect(gatewayOnly).toEqual({
      keys: null,
      gateway: { organizationId: 'personal-org', config: null },
    });
    mockKeysFlag = true;
    mockGatewayFails = true;
    const keysOnly = await resolveConnectProvidersOnboarding(user, {
      cloudAgentsEnabled: true,
    });
    expect(keysOnly?.gateway).toBeNull();
    expect(keysOnly?.keys).not.toBeNull();
  });

  it('shows once: a recorded step or an existing chat hides it', async () => {
    mockKeysFlag = true;
    mockCompleted = [CONNECT_PROVIDERS_ONBOARDING_STEP];
    await expect(
      resolveConnectProvidersOnboarding(user, { cloudAgentsEnabled: true }),
    ).resolves.toBeNull();
    mockCompleted = [];
    mockHasChat = true;
    await expect(
      resolveConnectProvidersOnboarding(user, { cloudAgentsEnabled: true }),
    ).resolves.toBeNull();
    expect(mockReads).not.toContain('keys');
  });

  it('records the step with one idempotent upsert', async () => {
    await markWebOnboardingCompleted(7, CONNECT_PROVIDERS_ONBOARDING_STEP);
    expect(mockSql).toHaveLength(1);
    expect(mockSql[0]).toContain('ON CONFLICT (user_id) DO UPDATE');
    expect(mockSql[0]).toContain(
      '= ANY(user_onboarding_profiles.web_onboarding_completed)',
    );
    expect(mockSql[0]).toContain('array_append');
  });
});

describe('a 0-credit send decides by how its model is paid', () => {
  const read = (
    ownKeyCompute?: SendFundingRead['ownKeyCompute'],
    organizationId?: string,
  ): SendFundingRead => ({
    funded: false,
    canPurchase: true,
    ...(organizationId ? { organizationId } : {}),
    ...(ownKeyCompute ? { ownKeyCompute } : {}),
  });
  const allowance = (limitReached: boolean) => ({
    available: true,
    limitReached,
    resetsAt: '2026-12-01T00:00:00.000Z',
    connected: { anthropic: true, openai: false, gateway: false },
  });
  const decide = (
    r: SendFundingRead,
    modelFunding: 'provider-key' | 'org-gateway' | undefined,
    providerApiKeys = true,
  ) =>
    decideSendFunding({
      read: r,
      wallet: { balanceCredits: 0, creditPriceUsd: 0.01 },
      send: { modelId: 'model', modelFunding },
      providerApiKeys,
    });

  it('own key or gateway under the cap sends; at the cap it waits on credits', () => {
    expect(decide(read(allowance(false)), 'provider-key').kind).toBe('funded');
    expect(decide(read(allowance(false)), 'org-gateway').kind).toBe('funded');
    expect(decide(read(allowance(true)), 'provider-key')).toEqual({
      kind: 'own_key_limit_reached',
      resetsAt: '2026-12-01T00:00:00.000Z',
    });
  });

  it('a credits model offers a provider only when one could fund it', () => {
    expect(decide(read(allowance(false)), undefined).kind).toBe(
      'needs_provider',
    );
    expect(decide(read(allowance(true)), undefined).kind).toBe(
      'needs_purchase',
    );
    expect(decide(read(allowance(false)), undefined, false).kind).toBe(
      'needs_purchase',
    );
  });

  it('without the allowance, or for an organization, nothing changes', () => {
    expect(decide(read(), 'provider-key').kind).toBe('needs_purchase');
    expect(decide(read(allowance(false), 'org-1'), 'provider-key')).toEqual({
      kind: 'needs_purchase',
      shortfall: null,
      organizationId: 'org-1',
    });
  });
});

// The billing setup gate replaces the New Task composer only on a confirmed
// `none`; anything still unread, a guest, or a paired desktop never gates.
describe('web billing readiness for the setup gate', () => {
  const ownKeys = (
    connected: { anthropic?: boolean; gateway?: boolean },
    available = true,
  ): SendFundingRead => ({
    funded: false,
    canPurchase: true,
    ownKeyCompute: {
      available,
      limitReached: false,
      resetsAt: '2026-12-01T00:00:00.000Z',
      connected: {
        anthropic: connected.anthropic === true,
        openai: false,
        gateway: connected.gateway === true,
      },
    },
  });
  const base: WebBillingReadinessInput = {
    hydrated: true,
    target: { kind: 'personal' },
    walletCredits: 0,
    personalFunding: ownKeys({}),
    ownerFunding: null,
  };
  const resolve = (input: Partial<WebBillingReadinessInput>) =>
    resolveWebBillingReadiness({ ...base, ...input });

  it('Personal with nothing to pay is none; a key, the gateway or credits is ready', () => {
    expect(resolve({})).toMatchObject({
      state: 'none',
      ownSourcesCanFund: true,
      contactAdmin: false,
    });
    expect(
      resolve({ personalFunding: ownKeys({ anthropic: true }) }),
    ).toMatchObject({ state: 'ready', readyIds: ['provider-key'] });
    expect(
      resolve({ personalFunding: ownKeys({ gateway: true }) }),
    ).toMatchObject({ state: 'ready', readyIds: ['gateway'] });
    expect(resolve({ walletCredits: 5 })).toMatchObject({
      state: 'ready',
      readyIds: ['credits'],
    });
  });

  it('a key without the own-key allowance does not count, and its rows drop', () => {
    expect(
      resolve({ personalFunding: ownKeys({ anthropic: true }, false) }),
    ).toMatchObject({ state: 'none', ownSourcesCanFund: false });
  });

  it('an unanswered or failed read, or server render, never gates', () => {
    expect(resolve({ personalFunding: null }).state).toBe('unknown');
    expect(resolve({ walletCredits: null, personalFunding: null }).state).toBe(
      'unknown',
    );
    expect(resolve({ hydrated: false }).state).toBe('unknown');
  });

  it('guests and paired desktops never gate', () => {
    expect(resolve({ target: { kind: 'guest' } }).state).toBe('unknown');
    expect(resolve({ target: { kind: 'remote-control' } }).state).toBe(
      'unknown',
    );
  });

  it('an organization reads only its own pool, never the personal wallet', () => {
    const org = {
      kind: 'organization',
      organizationId: 'org-1',
      workspaceLocalId: 'cloud:ws-1',
    } as const;
    const unfunded: SendFundingRead = {
      funded: false,
      canPurchase: false,
      organizationId: 'org-1',
    };
    // No project chosen: no scoped read, so no gate.
    expect(
      resolve({
        target: { ...org, workspaceLocalId: null },
        walletCredits: 0,
      }).state,
    ).toBe('unknown');
    expect(
      resolve({
        target: org,
        walletCredits: 50,
        ownerFunding: { workspaceLocalId: 'cloud:ws-1', read: unfunded },
      }),
    ).toMatchObject({ state: 'none', contactAdmin: true });
    expect(
      resolve({
        target: org,
        ownerFunding: {
          workspaceLocalId: 'cloud:ws-1',
          read: { ...unfunded, funded: true },
        },
      }).state,
    ).toBe('ready');
    // A late answer for a project no longer selected is discarded.
    expect(
      resolve({
        target: org,
        ownerFunding: { workspaceLocalId: 'cloud:ws-2', read: unfunded },
      }).state,
    ).toBe('unknown');
    expect(
      resolve({
        target: org,
        ownerFunding: { workspaceLocalId: 'cloud:ws-1', read: null },
      }).state,
    ).toBe('unknown');
  });

  it('the gate latch is scoped to the account and the owner', () => {
    const personal = webBillingGateScopeKey('acct|1', { kind: 'personal' });
    const org = webBillingGateScopeKey('acct|1', {
      kind: 'organization',
      organizationId: 'org-1',
      workspaceLocalId: null,
    });
    expect(personal).not.toBe(org);
    expect(webBillingGateScopeKey('acct|2', { kind: 'personal' })).not.toBe(
      personal,
    );
    expect(webBillingGateScopeKey(null, { kind: 'personal' })).toBeNull();
  });
});
