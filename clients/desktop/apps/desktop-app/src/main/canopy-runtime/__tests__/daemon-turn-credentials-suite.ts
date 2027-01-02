import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as ModelCatalogModule from '@canopy/execution-engine/model-catalog';
import { initAiGatewayModels } from '@canopy/execution-engine/model-catalog';
import {
  delegateAttemptRef,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentOpenCodeRouteLease,
  type WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import { holdsClaudeSignInToken } from '../../agents/user-supplied-credential';
import { leaseOpenCodeTurnRoute } from '../daemon-opencode-route-lease';
import {
  createDaemonTurnCredentialIssuer,
  turnCredentialRefusalReason,
  type DaemonTurnCredentialIssuerDeps,
  type NativeTurnBinding,
  type TurnCredentialRouteLease,
  type TurnWorkOwner,
} from '../daemon-turn-credentials';
import type * as HelperInvocationModule from '../../ollama/helper-invocation';
import {
  chatTurnWorkOwner,
  leaseChatTurnRoute,
} from '../daemon-turn-route-lease';
import { describeDaemonOwnKey } from './daemon-own-key-suite';
import { describeDaemonTurnRouteParity } from './daemon-turn-route-parity-suite';
import {
  CUSTODY_KEY_CANARY,
  useDaemonCustody,
  type DaemonCustodyOptions,
} from './daemon-custody-fixture';

const anyOf = (type: unknown): unknown => expect.any(type);

const PERSONAL = { kind: 'personal' as const };
const ORGANIZATION_ID = '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
const ORGANIZATION = {
  kind: 'organization' as const,
  organizationId: ORGANIZATION_ID,
};
const BINDING: NativeTurnBinding = {
  attemptRef: 'attempt-1',
  admissionGeneration: 2,
  scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
  provider: 'claude',
  route: 'native',
};
const CREDITS = { ...BINDING, route: 'aiCredits' as const };
const BROKER_ENV = {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'b'.repeat(48)}`,
  ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
  ANTHROPIC_API_KEY: '',
};
const CHAT_ROUTING = {
  active: true,
  scope: 'session' as const,
  activatedAt: 1_700_000_000_000,
  resetsAt: 1_900_000_000_000,
};
const NATIVE_FACTS = {
  route: 'native_subscription' as const,
  quota: 'reached' as const,
  userCredential: false,
  nativeAccountChangedAtMs: 5,
  modAdmission: true,
  modSurface: false,
};

type Attest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.turnCredential.attest' }
>;
type Attested = Extract<
  WorkerAgentHostResult,
  { status: 'turnCredential.attested' }
>['attestation'];
type Issuer = ReturnType<typeof createDaemonTurnCredentialIssuer>;

const attest = (
  binding: WorkerAgentTurnCredentialBinding = BINDING,
  model = 'claude-native',
): Attest => ({ kind: 'owner.turnCredential.attest', binding, model });
const signal = (): AbortSignal => new AbortController().signal;
const routed = (
  route: WorkerAgentTurnCredentialBinding['route'],
): (() => Promise<{
  accountProxyRouted: boolean;
  modelGatewayRouted: boolean;
}>) =>
  jest.fn(() =>
    Promise.resolve({
      accountProxyRouted: route === 'accountProxy',
      modelGatewayRouted: route === 'modelGateway',
    }),
  );
const ownedBy = (
  owner: TurnWorkOwner['owner'],
  commit: TurnWorkOwner['commit'] = () => true,
): DaemonTurnCredentialIssuerDeps['workOwner'] =>
  jest.fn(() => Promise.resolve({ owner, commit }));
const lent = (
  lease: Partial<TurnCredentialRouteLease> = {},
): DaemonTurnCredentialIssuerDeps['leaseRoute'] =>
  jest.fn(() =>
    Promise.resolve({
      envOverride: { ...BROKER_ENV },
      aiCreditsRouted: true,
      release: () => undefined,
      ...lease,
    }),
  );
const app = (overrides: Partial<DaemonTurnCredentialIssuerDeps> = {}): Issuer =>
  createDaemonTurnCredentialIssuer({
    testProfile: () => Promise.resolve(undefined),
    nativeAuthenticated: () => Promise.resolve(true),
    userSuppliedCredential: () => Promise.resolve(false),
    workOwner: ownedBy(PERSONAL),
    routing: () => Promise.resolve(null),
    leaseRoute: lent(),
    ...overrides,
  });
const vouched = async (issuer: Issuer, request: Attest): Promise<Attested> => {
  const { result } = await issuer.answer(request, signal());
  if (result.status !== 'turnCredential.attested')
    throw new Error('Not attested.');
  return result.attestation;
};
const refusal = (issuer: Issuer, request: Attest): Promise<unknown> =>
  vouched(issuer, request).then(
    () => 'vouched',
    (error: unknown) => error,
  );
const refusalReason = async (
  issuer: Issuer,
  request: Attest,
): Promise<unknown> => {
  const answer = await refusal(issuer, request);
  return answer === 'vouched' ? answer : turnCredentialRefusalReason(answer);
};
const codexProvider = (
  name: string,
  model?: string,
): Pick<TurnCredentialRouteLease, 'codexConfig'> => ({
  codexConfig: {
    model_provider: name,
    ...(model !== undefined && { model }),
    model_providers: {
      [name]: {
        name: 'Billed',
        base_url: BROKER_ENV.ANTHROPIC_BASE_URL,
        wire_api: 'responses',
        requires_openai_auth: false,
      },
    },
  },
});

export function describeDaemonTurnCredentialIssuer(): void {
  describe('what the app vouches for when the service asks to run a chat turn', () => {
    it('binds the chat to its owner only with the vouch, and gives the route back when another session bound it first', async () => {
      const commit = jest.fn(() => true);
      const workOwner = ownedBy(PERSONAL, commit);
      const signedOut = (): Promise<boolean> => Promise.resolve(false);
      await expect(
        vouched(app({ workOwner, nativeAuthenticated: signedOut }), attest()),
      ).rejects.toThrow(/not signed in/);
      expect(commit).not.toHaveBeenCalled();
      await vouched(app({ workOwner }), attest());
      expect(commit).toHaveBeenCalledTimes(1);
      commit.mockReturnValue(false);
      const release = jest.fn();
      const taken = app({
        workOwner,
        routing: routed('aiCredits'),
        leaseRoute: lent({ release }),
      });
      await expect(vouched(taken, attest(CREDITS))).rejects.toThrow(
        /changed owner/,
      );
      expect(release).toHaveBeenCalledTimes(1);
      expect(taken.size()).toBe(0);
    });

    it.each([
      ['native', 'credits', true, 'usage_limit'],
      ['native', 'credits', false, 'credits_apply'],
      ['aiCredits', 'unpaid credits', false, 'credits_unavailable'],
      ['aiCredits', 'the sign-in', false, undefined],
      ['accountProxy', 'unpaid credits', false, undefined],
      ['native', 'unpaid credits', false, 'vouched'],
    ] as const)(
      'answers a %s turn that the app pays with %s (limit reached: %s): %s',
      async (route, payer, reached, answer) => {
        const issuer = app({
          servesBilling: () => true,
          quotaReached: () => Promise.resolve(reached),
          routing:
            payer === 'credits'
              ? routed('aiCredits')
              : (): Promise<{ modeCreditsUnavailable: true } | null> =>
                  Promise.resolve(
                    payer === 'unpaid credits'
                      ? { modeCreditsUnavailable: true }
                      : null,
                  ),
        });
        const error = await refusal(issuer, attest({ ...BINDING, route }));
        if (answer === 'vouched') expect(error).toBe('vouched');
        else {
          expect(error).toBeInstanceOf(Error);
          expect(turnCredentialRefusalReason(error)).toBe(answer);
          expect(issuer.size()).toBe(0);
        }
      },
    );

    it('lends a Codex turn a provider block without a key, and only to a service that serves billing', async () => {
      const codexConfig = {
        model_provider: 'canopy_ai_credits',
        model: 'openai/gpt-5',
        model_providers: {
          canopy_ai_credits: {
            name: 'AI Credits',
            base_url: BROKER_ENV.ANTHROPIC_BASE_URL,
            wire_api: 'responses',
            requires_openai_auth: false,
          },
        },
      };
      const leaseRoute = lent({
        envOverride: undefined,
        codexConfig,
        sdkModel: 'openai/gpt-5',
      });
      for (const route of [
        'accountProxy',
        'modelGateway',
        'aiCredits',
      ] as const)
        await expect(
          vouched(
            app({ routing: routed(route), leaseRoute }),
            attest({ ...BINDING, provider: 'codex', route }, 'gpt-5'),
          ),
        ).rejects.toThrow(/native route only/);
      expect(leaseRoute).not.toHaveBeenCalled();
      const attestation = await vouched(
        app({
          servesBilling: () => true,
          routing: routed('aiCredits'),
          leaseRoute,
        }),
        attest({ ...CREDITS, provider: 'codex' }, 'gpt-5'),
      );
      expect(attestation.lease).toMatchObject({
        codexConfig,
        sdkModel: 'openai/gpt-5',
      });
      expect(JSON.stringify(attestation)).not.toMatch(/sk-|bearer|oauth/i);
    });

    it('of a test build lends its stand-in only for the own sign-in of who is signed in, and any other route as a real build does', async () => {
      const env = {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:4011',
        ANTHROPIC_AUTH_TOKEN: 'mock',
        ANTHROPIC_API_KEY: 'mock',
      };
      const testProfile = (): Promise<{ env: typeof env }> =>
        Promise.resolve({ env });
      await expect(
        vouched(app({ testProfile }), attest()),
      ).resolves.toMatchObject({
        profile: 'test',
        lease: { envOverride: env },
      });
      const nativeAuthenticated = (): Promise<boolean> =>
        Promise.resolve(false);
      await expect(
        vouched(app({ testProfile, nativeAuthenticated }), attest()),
      ).rejects.toThrow('not signed in');
      for (const [route, lease] of [
        ['accountProxy', { accountProxyRouted: true, aiCreditsRouted: false }],
        ['modelGateway', { modelGatewayRouted: true, sdkModel: 'gw' }],
      ] as const) {
        const issuer = app({
          testProfile,
          servesBilling: () => true,
          routing: routed(route),
          leaseRoute: lent(lease),
        });
        await expect(
          vouched(issuer, attest({ ...BINDING, route })),
        ).resolves.toMatchObject({
          profile: 'default',
          lease: { envOverride: BROKER_ENV },
        });
        await expect(vouched(issuer, attest())).rejects.toThrow(
          /different billing route/,
        );
      }
    });

    describe('for OpenCode', () => {
      const MODEL = 'vendor/some-model';
      const ROUTE: WorkerAgentOpenCodeRouteLease['route'] = {
        bindingKey: 'a'.repeat(64),
        selection: { modelId: MODEL, fundingKey: 'b'.repeat(64) },
        protocol: 'openai-responses',
        baseUrl: `http://127.0.0.1:41234/codex-gateway/${'c'.repeat(48)}`,
        model: {
          id: 'some-model',
          contextWindow: 200_000,
          outputLimit: 16_384,
          supportsVision: false,
        },
        headers: {},
      };
      const asks = (
        route: WorkerAgentTurnCredentialBinding['route'],
        more: Partial<Attest> = {},
      ): Attest => ({
        ...attest({ ...BINDING, provider: 'opencode', route }, MODEL),
        ...more,
      });
      const release = jest.fn();
      const forClaudeAndCodex = jest.fn(() =>
        Promise.reject(new Error('Only for Claude and Codex.')),
      );
      const leasing = (
        funding: WorkerAgentOpenCodeRouteLease['funding'],
      ): jest.Mock =>
        jest.fn(() => Promise.resolve({ funding, route: ROUTE, release }));
      const openCodeApp = (
        leaseOpenCode: jest.Mock,
        overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
      ): Issuer =>
        app({
          servesBilling: () => true,
          testProfile: forClaudeAndCodex,
          nativeAuthenticated: forClaudeAndCodex,
          userSuppliedCredential: forClaudeAndCodex,
          routing: forClaudeAndCodex,
          leaseRoute: forClaudeAndCodex,
          holdTurn: forClaudeAndCodex,
          attestedTurn: forClaudeAndCodex,
          leaseOpenCode,
          ...overrides,
        });
      beforeEach(() => {
        release.mockClear();
        forClaudeAndCodex.mockClear();
      });
      afterEach(() => initAiGatewayModels([], []));

      it('lends the route that pays for its model until it is given back, and nothing when another payer would pay', async () => {
        for (const [route, funding, other] of [
          ['aiCredits', 'ai-credits', 'org-gateway'],
          ['modelGateway', 'org-gateway', 'ai-credits'],
        ] as const) {
          release.mockClear();
          const lease = leasing(funding);
          const issuer = openCodeApp(lease);
          const attestation = await vouched(issuer, asks(route));
          expect(attestation).toMatchObject({
            binding: { provider: 'opencode', route },
          });
          expect(attestation.lease).toEqual({
            leaseId: anyOf(String),
            openCode: { funding, route: ROUTE },
          });
          expect(lease).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'opencode' }),
            MODEL,
            PERSONAL,
            expect.any(AbortSignal),
          );
          expect(release).not.toHaveBeenCalled();
          const { attestationId } = attestation;
          await issuer.answer(
            { kind: 'owner.turnCredential.release', attestationId },
            signal(),
          );
          expect(release).toHaveBeenCalledTimes(1);
          const otherwisePaid = openCodeApp(leasing(other));
          await expect(vouched(otherwisePaid, asks(route))).rejects.toThrow(
            'different billing route',
          );
          expect(release).toHaveBeenCalledTimes(2);
          expect(otherwisePaid.size()).toBe(0);
        }
        const workOwner = ownedBy(PERSONAL, () => false);
        const moved = openCodeApp(leasing('ai-credits'), { workOwner });
        await expect(vouched(moved, asks('aiCredits'))).rejects.toThrow(
          'changed owner',
        );
        expect(release).toHaveBeenCalledTimes(3);
        expect(forClaudeAndCodex).not.toHaveBeenCalled();
      });

      it('never lends the own sign-in, a key or a proxy, nor anything without a model or for another organization', async () => {
        const lease = leasing('ai-credits');
        const issuer = openCodeApp(lease);
        const executionContext = `org:${ORGANIZATION_ID}`;
        for (const [request, reason] of [
          [asks('native'), 'no route'],
          [asks('apiKey'), 'no route'],
          [asks('accountProxy'), 'no route'],
          [asks('aiCredits', { model: undefined }), 'no route'],
          [
            asks('aiCredits', { executionContext }),
            'cannot bill this organization',
          ],
        ] as const)
          await expect(vouched(issuer, request)).rejects.toThrow(reason);
        await expect(
          refusalReason(
            issuer,
            asks('aiCredits', { requiredAccountProxyConnectionId: 'conn-1' }),
          ),
        ).resolves.toBe('billing_pinned_connection_unserved');
        expect(lease).not.toHaveBeenCalled();
      });

      it("leases the app's own route for the chat, and drops one that came too late", async () => {
        initAiGatewayModels(
          [],
          [
            {
              modelId: MODEL,
              gatewayId: 'some-model',
              family: 'vendor',
              recommendedHarness: 'codex',
              gatewayOnly: true,
              contextWindow: 8_000,
              supportsPromptCaching: false,
              supportedThinkingLevels: [],
              toolSchemaProfile: 'standard',
            },
          ],
        );
        const dispose = jest.fn();
        const openLease = jest.fn(() =>
          Promise.resolve({
            funding: 'ai-credits' as const,
            route: ROUTE,
            signal: signal(),
            dispose,
            failureError: () => new Error('x'),
          }),
        );
        const lend = (
          model: string,
          cancel = new AbortController(),
          open: () => ReturnType<typeof openLease> = openLease,
        ): ReturnType<typeof leaseOpenCodeTurnRoute> =>
          leaseOpenCodeTurnRoute(BINDING, model, PERSONAL, cancel.signal, {
            openLease: open,
            attribution: () => Promise.resolve({ workspaceName: 'Shown name' }),
          });
        const given = await lend(MODEL);
        expect(given).toMatchObject({ funding: 'ai-credits', route: ROUTE });
        expect(openLease.mock.calls).toEqual([
          [
            {
              model: MODEL,
              sessionId: 'ws-1/wt-1/chat-1',
              attribution: { workspaceName: 'Shown name', workOwner: PERSONAL },
              signal: anyOf(AbortSignal),
              outputLimit: 8_000,
            },
          ],
        ]);
        expect(dispose).not.toHaveBeenCalled();
        given.release();
        expect(dispose).toHaveBeenCalledTimes(1);
        const late = new AbortController();
        await expect(
          lend(MODEL, late, () => {
            late.abort();
            return openLease();
          }),
        ).rejects.toThrow('cancelled');
        expect(dispose).toHaveBeenCalledTimes(2);
        await expect(lend('no-such-model')).rejects.toThrow(
          'unavailable with OpenCode',
        );
        expect(openLease).toHaveBeenCalledTimes(2);
      });
    });

    it('leaves a Claude turn to the app while the app holds a token of its own to sign in with, and tells nothing of it', async () => {
      for (const [token, expected] of [
        ['sk-ant-oat-canary', 'app_token'],
        [' ', 'vouched'],
      ] as const) {
        const issuer = app({
          signInTokenInApp: () =>
            Promise.resolve(
              holdsClaudeSignInToken({ CLAUDE_CODE_OAUTH_TOKEN: token }),
            ),
        });
        const answer = await refusal(issuer, attest());
        expect(String(answer)).not.toContain('canary');
        const reason =
          answer === 'vouched' ? answer : turnCredentialRefusalReason(answer);
        expect(reason).toBe(expected);
        expect(issuer.size()).toBe(expected === 'vouched' ? 1 : 0);
      }
    });

    it('vouches for the saved Codex sign-in while a key variable is set, which Codex never reads, but not for Claude', async () => {
      const issuer = app({
        servesBilling: () => true,
        userSuppliedCredential: () => Promise.resolve(true),
      });
      const codex = { ...BINDING, provider: 'codex' as const };
      const attestation = await vouched(issuer, attest(codex));
      expect(attestation.binding).toEqual(codex);
      expect(attestation).not.toHaveProperty('lease');
      await expect(vouched(issuer, attest())).rejects.toThrow(
        /different billing route/,
      );
    });

    it('names credits that the chat chose and that do not pay', async () => {
      const chatRouting = {
        active: true,
        scope: 'persistent' as const,
        activatedAt: 1,
      };
      await expect(
        refusalReason(app({ servesBilling: () => true }), {
          ...attest(CREDITS),
          chatRouting,
        }),
      ).resolves.toBe('credits_unavailable');
    });

    describe('when the Claude folder of the app is not the usual one', () => {
      const place = { path: '/work/claude', followed: true };
      const followed = (
        overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
      ): Issuer =>
        app({ claudeFolder: () => Promise.resolve(place), ...overrides });
      const codex = attest({ ...BINDING, provider: 'codex' });

      it('leaves a Claude turn to the app before anything is leased while the service cannot follow it, and a Codex turn not', async () => {
        const leased = jest.fn(() => Promise.reject(new Error('Leased.')));
        const path = 'work/claude';
        const issuer = app({
          servesBilling: () => true,
          leaseRoute: leased,
          leaseOwnKey: leased,
          leaseSignInToken: leased,
          claudeFolder: () => Promise.resolve({ path, followed: false }),
        });
        for (const route of [
          'native',
          'apiKey',
          'accountProxy',
          'aiCredits',
        ] as const)
          expect({
            route,
            answer: await refusalReason(issuer, attest({ ...BINDING, route })),
          }).toEqual({ route, answer: 'app_token' });
        expect(leased).not.toHaveBeenCalled();
        expect(issuer.size()).toBe(0);
        await expect(vouched(issuer, codex)).resolves.toMatchObject({
          claudeFolder: path,
        });
      });

      it('names it, leaves its login for the service to read, and refuses when it changes meanwhile', async () => {
        const nativeAuthenticated = jest.fn(() => Promise.resolve(false));
        const issuer = followed({ nativeAuthenticated });
        await expect(vouched(issuer, attest())).resolves.toMatchObject({
          claudeFolder: '/work/claude',
        });
        expect(nativeAuthenticated).not.toHaveBeenCalled();
        await expect(vouched(issuer, codex)).rejects.toThrow(/not signed in/);
        const claudeFolder = jest
          .fn()
          .mockResolvedValueOnce(place)
          .mockResolvedValue({ ...place, path: '/work/other' });
        await expect(
          vouched(followed({ claudeFolder }), attest()),
        ).rejects.toThrow(/folder changed/);
      });

      it('does not count a usage limit of another login, unless the chat pays with credits', async () => {
        for (const [another, quota] of [
          [true, 'clear'],
          [false, 'reached'],
        ] as const) {
          const routing = jest.fn<
            Promise<null>,
            Parameters<DaemonTurnCredentialIssuerDeps['routing']>
          >(() => Promise.resolve(null));
          const issuer = followed({
            routing,
            limitIsOfAnotherLogin: () => Promise.resolve(another),
            claudeRouting: () => Promise.resolve(NATIVE_FACTS),
          });
          await expect(vouched(issuer, attest())).resolves.toMatchObject({
            claudeRouting: { quota },
          });
          expect(routing.mock.lastCall?.[3].ignoresUsageLimit).toBe(
            another ? true : undefined,
          );
        }
        await expect(
          refusalReason(
            followed({
              limitIsOfAnotherLogin: () => Promise.resolve(true),
              quotaReached: () => Promise.resolve(true),
              routing: routed('aiCredits'),
            }),
            attest(),
          ),
        ).resolves.toBe('credits_apply');
      });
    });

    describe('for a delegate', () => {
      const PROVIDERS = {
        accountProxy: 'canopy_account_proxy',
        modelGateway: 'canopy_org_gateway',
        aiCredits: 'canopy_ai_credits',
      } as const;
      const NOT_AS_ITS_TURN = /would not be paid for as its turn is/;
      const delegate = (run: string): string => delegateAttemptRef(run, 1);
      const release = jest.fn();
      let account: string | undefined;
      const paying = (route: keyof typeof PROVIDERS): Issuer =>
        app({
          servesBilling: () => true,
          routing: routed(route),
          leaseRoute: ({ provider }, model) =>
            Promise.resolve({
              ...(provider === 'claude'
                ? { envOverride: { ...BROKER_ENV } }
                : codexProvider(
                    PROVIDERS[route],
                    route === 'accountProxy' ? undefined : model,
                  )),
              sdkModel: model,
              aiCreditsRouted: route !== 'accountProxy',
              ...(route === 'accountProxy' && { accountProxyRouted: true }),
              ...(route === 'modelGateway' && { modelGatewayRouted: true }),
              payer: `${String(account)}:${String(model)}`,
              ...(account !== undefined && { payerIdentity: account }),
              release,
            }),
        });
      const ask = async (
        issuer: Issuer,
        binding: Partial<NativeTurnBinding>,
        model?: string,
      ): Promise<string> => {
        const attestation = await vouched(
          issuer,
          attest({ ...BINDING, ...binding }, model),
        );
        expect(JSON.stringify(attestation)).not.toContain('account-');
        return attestation.attestationId;
      };
      beforeEach(() => {
        release.mockClear();
        account = 'account-a';
      });

      it.each(['accountProxy', 'modelGateway', 'aiCredits'] as const)(
        'on %s lends any model and provider that the account of its turn pays for, and gives back what another would pay',
        async (route) => {
          const issuer = paying(route);
          const one = { route, attemptRef: delegate('one') };
          const two = { route, attemptRef: delegate('two') };
          await ask(issuer, { route });
          await ask(issuer, one, 'claude-other');
          await ask(issuer, { ...two, provider: 'codex' }, 'gpt-5');
          expect(issuer.size()).toBe(3);
          release.mockClear();
          for (account of ['account-b', undefined])
            await expect(
              ask(issuer, { route, attemptRef: delegate('three') }),
            ).rejects.toThrow(NOT_AS_ITS_TURN);
          expect(release).toHaveBeenCalledTimes(2);
          expect(issuer.size()).toBe(3);
        },
      );

      it('lends nothing when nobody knows who pays for its turn, or its chat runs none', async () => {
        const route = 'accountProxy';
        const issuer = paying(route);
        const child = { route, attemptRef: delegate('one') } as const;
        const refused = (): Promise<void> =>
          expect(ask(issuer, child)).rejects.toThrow(NOT_AS_ITS_TURN);
        await refused();
        const scope = { ...BINDING.scope, chatId: 'another-chat' };
        await ask(issuer, { route, attemptRef: 'elsewhere', scope });
        await refused();
        account = undefined;
        await ask(issuer, { route });
        account = 'account-a';
        await refused();
      });

      it('follows the turn that runs now, not an earlier one whose route is kept', async () => {
        const route = 'aiCredits';
        const issuer = paying(route);
        const attestationId = await ask(issuer, { route });
        await issuer.answer(
          {
            kind: 'owner.turnCredential.release',
            attestationId,
            keepLease: true,
          },
          signal(),
        );
        const child = { route, attemptRef: delegate('one') } as const;
        await expect(ask(issuer, child)).rejects.toThrow(NOT_AS_ITS_TURN);
        account = 'account-b';
        await ask(issuer, { route, attemptRef: 'attempt-2' });
        await ask(issuer, child);
        account = 'account-a';
        await expect(
          ask(issuer, { route, attemptRef: delegate('two') }),
        ).rejects.toThrow(NOT_AS_ITS_TURN);
      });
    });

    describe('on a connection of the account proxy', () => {
      const PROXIED = { ...BINDING, route: 'accountProxy' as const };
      const proxied = (
        accountProxyConnectionId: string | undefined,
        overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
        lease: Partial<TurnCredentialRouteLease> = {},
      ): { issuer: Issuer; leaseRoute: unknown } => {
        const leaseRoute = lent({
          aiCreditsRouted: false,
          accountProxyRouted: true,
          payer: 'account-proxy:conn-1',
          ...(accountProxyConnectionId !== undefined && {
            accountProxyConnectionId,
          }),
          ...lease,
        });
        const issuer = app({
          servesBilling: () => true,
          routing: routed('accountProxy'),
          pinnedRefusal: () => Promise.resolve(undefined),
          leaseRoute,
          ...overrides,
        });
        return { issuer, leaseRoute };
      };
      const pinned = (
        binding: WorkerAgentTurnCredentialBinding = PROXIED,
      ): Attest => ({
        ...attest(binding),
        requiredAccountProxyConnectionId: 'conn-1',
      });

      it('releases the previous attempt, an unapplied answer and every lease at disconnect', async () => {
        const release = jest.fn();
        const { issuer } = proxied('conn-1', {}, { release, payer: undefined });
        const request = attest(PROXIED);
        await vouched(issuer, request);
        const replacement = await issuer.answer(request, signal());
        expect(release).toHaveBeenCalledTimes(1);
        expect(issuer.size()).toBe(1);
        replacement.forget?.();
        expect(release).toHaveBeenCalledTimes(2);
        expect(issuer.size()).toBe(0);

        release.mockClear();
        await vouched(issuer, request);
        await vouched(issuer, attest({ ...PROXIED, attemptRef: 'attempt-2' }));
        expect(issuer.size()).toBe(2);
        expect(release).not.toHaveBeenCalled();
        issuer.releaseAll();
        expect(release).toHaveBeenCalledTimes(2);
        expect(issuer.size()).toBe(0);
      });

      it('returns an upstream key instead of lending it as a loopback route', async () => {
        const release = jest.fn();
        const { issuer } = proxied(
          'conn-1',
          {},
          {
            release,
            envOverride: { ANTHROPIC_API_KEY: 'sk-upstream' },
          },
        );
        await expect(vouched(issuer, attest(PROXIED))).rejects.toThrow(
          'cannot be leased',
        );
        expect(release).toHaveBeenCalledTimes(1);
        expect(issuer.size()).toBe(0);
      });

      it('names the window of the model beside the route that two Codex turns share', async () => {
        const codexProxyWindow = jest.fn((model: string) =>
          Promise.resolve(model === 'one' ? 600_000 : 400_000),
        );
        const { issuer } = proxied(
          'conn-1',
          { codexProxyWindow },
          {
            envOverride: undefined,
            ...codexProvider('canopy_account_proxy'),
          },
        );
        const leases: unknown[] = [];
        for (const [model, maxTokens] of [
          ['one', 600_000],
          ['two', 400_000],
        ] as const) {
          const { lease } = await vouched(
            issuer,
            attest({ ...PROXIED, attemptRef: model, provider: 'codex' }, model),
          );
          expect(lease).toMatchObject({
            ...codexProvider('canopy_account_proxy'),
            codexProxyWindow: { model, maxTokens },
          });
          expect(codexProxyWindow).toHaveBeenLastCalledWith(model, 'conn-1');
          leases.push(lease?.leaseId);
        }
        expect(leases[1]).toBe(leases[0]);
      });

      it('names the connection only to a turn that must stay on it, also on a route an ordinary turn holds', async () => {
        const { issuer, leaseRoute } = proxied('conn-1');
        const ordinary = await vouched(issuer, attest(PROXIED));
        expect(JSON.stringify(ordinary)).not.toContain('conn-1');
        await expect(
          vouched(issuer, pinned({ ...PROXIED, attemptRef: 'attempt-2' })),
        ).resolves.toMatchObject({
          lease: { accountProxyConnectionId: 'conn-1' },
        });
        expect(leaseRoute).toHaveBeenLastCalledWith(
          expect.objectContaining({ route: 'accountProxy' }),
          'claude-native',
          expect.anything(),
          expect.objectContaining({
            requiredAccountProxyConnectionId: 'conn-1',
          }),
        );
      });

      it('gives back a route on another one, and leases none when the check refuses or for another agent', async () => {
        for (const named of ['conn-2', undefined]) {
          const release = jest.fn();
          const { issuer } = proxied(named, {}, { release });
          await expect(refusalReason(issuer, pinned())).resolves.toBe(
            'billing_pinned_connection_unavailable',
          );
          expect(release).toHaveBeenCalledTimes(1);
          expect(issuer.size()).toBe(0);
        }
        const ownLogin = 'billing_pinned_connection_own_login';
        for (const [found, request, reason] of [
          [ownLogin, pinned(), ownLogin],
          [
            undefined,
            pinned({ ...PROXIED, provider: 'codex' }),
            'billing_pinned_connection_unserved',
          ],
        ] as const) {
          const { issuer, leaseRoute } = proxied('conn-1', {
            pinnedRefusal: () => Promise.resolve(found),
          });
          await expect(refusalReason(issuer, request)).resolves.toBe(reason);
          expect(leaseRoute).not.toHaveBeenCalled();
        }
      });
    });

    it('bills credits by the routing and the owner of the chat, and tells a service that serves billing what it leased', async () => {
      let servesBilling = true;
      const routing = routed('aiCredits');
      const leaseRoute = lent({ sdkModel: 'gw-claude-credits' });
      const issuer = app({
        routing,
        leaseRoute,
        servesBilling: () => servesBilling,
        claudeRouting: () => Promise.resolve(NATIVE_FACTS),
      });
      await expect(
        vouched(issuer, { ...attest(CREDITS), chatRouting: CHAT_ROUTING }),
      ).resolves.toMatchObject({
        binding: CREDITS,
        lease: { envOverride: BROKER_ENV, sdkModel: 'gw-claude-credits' },
        claudeRouting: {
          ...NATIVE_FACTS,
          route: 'ai_credits',
          quota: 'clear',
        },
      });
      for (const asked of [routing, leaseRoute])
        expect(asked).toHaveBeenCalledWith(
          CREDITS,
          'claude-native',
          expect.any(AbortSignal),
          { chatRouting: CHAT_ROUTING, workOwner: PERSONAL },
        );
      servesBilling = false;
      const older = await vouched(issuer, attest(CREDITS));
      expect(older).not.toHaveProperty('claudeRouting');
      expect(older.lease).not.toHaveProperty('sdkModel');
    });

    it.each([
      ['that organization', ORGANIZATION, `org:${ORGANIZATION_ID}`, true],
      ['its owner, asked for by nobody', ORGANIZATION, undefined, true],
      ['a person', PERSONAL, `org:${ORGANIZATION_ID}`, false],
      [
        'another organization',
        {
          ...ORGANIZATION,
          organizationId: '11111111-2222-4333-8444-555555555555',
        },
        `org:${ORGANIZATION_ID}`,
        false,
      ],
      ['nobody it can read', undefined, `org:${ORGANIZATION_ID}`, false],
      ['nobody it can read', undefined, undefined, false],
    ] as const)(
      'bills the work of an organization when the app says it belongs to %s (%#)',
      async (_name, owner, executionContext, billed) => {
        for (const route of ['aiCredits', 'modelGateway'] as const) {
          const workOwner = ownedBy(owner);
          const leaseRoute = lent({
            modelGatewayRouted: route === 'modelGateway',
          });
          const issuer = app({ workOwner, routing: routed(route), leaseRoute });
          const answer = await refusal(issuer, {
            ...attest({ ...BINDING, route }),
            executionContext,
          });
          expect(workOwner).toHaveBeenCalledWith(
            BINDING.scope,
            executionContext,
          );
          if (billed) {
            expect(answer).toBe('vouched');
            expect(leaseRoute).toHaveBeenCalledWith(
              expect.anything(),
              'claude-native',
              expect.any(AbortSignal),
              { workOwner: owner },
            );
          } else {
            const message: unknown = expect.stringContaining(
              'cannot bill this organization',
            );
            expect(answer).toMatchObject({ message });
            expect(leaseRoute).not.toHaveBeenCalled();
            expect(issuer.size()).toBe(0);
          }
        }
      },
    );

    it('asks for the owner as a session of the app does, and binds it only when told', async () => {
      const commit = jest.fn(() => true);
      const prepareSessionWorkOwner = jest.fn(() => ({
        owner: Promise.resolve(ORGANIZATION),
        commit,
      }));
      const session = {
        projectId: 'ws-1',
        worktreeId: 'wt-1',
        chatId: 'chat-1',
      };
      const work = await chatTurnWorkOwner(BINDING.scope, undefined, {
        prepareSessionWorkOwner,
      });
      expect(work.owner).toEqual(ORGANIZATION);
      expect(prepareSessionWorkOwner).toHaveBeenLastCalledWith(session);
      expect(commit).not.toHaveBeenCalled();
      expect(work.commit()).toBe(true);
      expect(commit).toHaveBeenCalledTimes(1);
      const executionContext = `org:${ORGANIZATION_ID}`;
      await chatTurnWorkOwner(BINDING.scope, executionContext, {
        prepareSessionWorkOwner,
      });
      expect(prepareSessionWorkOwner).toHaveBeenLastCalledWith({
        ...session,
        executionContext,
      });
    });

    it.each([
      [null, 'native', undefined],
      ['accountProxy', 'accountProxy', undefined],
      ['aiCredits', 'native', /different billing route/],
      ['accountProxy', 'native', /different billing route/],
      ['aiCredits', 'aiCredits', /set to the subscription/],
    ] as const)(
      'never bills credits for a "My subscription" chat (the app routes it by %s, the service asked for %s)',
      async (byApp, route, reason) => {
        const routing = byApp
          ? routed(byApp)
          : jest.fn(() => Promise.resolve(null));
        const leaseRoute = lent({
          aiCreditsRouted: false,
          accountProxyRouted: true,
        });
        const issuer = app({ routing, leaseRoute });
        const answer = vouched(issuer, {
          ...attest({ ...BINDING, route }),
          chatRouting: CHAT_ROUTING,
          subscriptionBillingOverride: true,
        });
        if (reason) {
          await expect(answer).rejects.toThrow(reason);
          expect(issuer.size()).toBe(0);
        } else {
          const { lease } = await answer;
          expect(lease?.envOverride).toEqual(
            route === 'native' ? undefined : BROKER_ENV,
          );
        }
        expect(leaseRoute).toHaveBeenCalledTimes(
          route === 'accountProxy' ? 1 : 0,
        );
        expect(routing).toHaveBeenCalledWith(
          expect.anything(),
          'claude-native',
          expect.any(AbortSignal),
          {
            chatRouting: CHAT_ROUTING,
            subscriptionBillingOverride: true,
            workOwner: PERSONAL,
          },
        );
      },
    );

    describe('a route that a session keeps after its turn', () => {
      let payer: string | undefined;
      let gone: string[];
      let over: jest.Mock;
      let issuer: Issuer;
      beforeEach(() => {
        let routes = 0;
        payer = 'payer-1';
        gone = [];
        over = jest.fn();
        issuer = app({
          servesBilling: () => true,
          routing: routed('aiCredits'),
          holdTurn: () => Promise.resolve(over),
          leaseRoute: () => {
            routes += 1;
            const address = `http://127.0.0.1:41234/codex-gateway/${String(routes).padStart(48, '0')}`;
            return Promise.resolve({
              envOverride: { ...BROKER_ENV, ANTHROPIC_BASE_URL: address },
              aiCreditsRouted: true,
              ...(payer !== undefined && { payer }),
              release: () => {
                gone.push(address);
              },
            });
          },
        });
      });
      const turn = async (
        attemptRef: string,
        scope = BINDING.scope,
      ): Promise<{ id: string; route: unknown[]; address: string }> => {
        const { attestationId: id, lease } = await vouched(
          issuer,
          attest({ ...CREDITS, attemptRef, scope }),
        );
        const address = lease?.envOverride?.ANTHROPIC_BASE_URL ?? '';
        return { id, route: [lease?.leaseId, address], address };
      };
      const release = (
        attestationId: string,
        keepLease?: true,
      ): Promise<unknown> =>
        issuer.answer(
          {
            kind: 'owner.turnCredential.release',
            attestationId,
            ...(keepLease && { keepLease }),
          },
          signal(),
        );

      it('serves the next turn of that chat, and ends with the last turn that holds it', async () => {
        const first = await turn('attempt-1');
        expect(over).not.toHaveBeenCalled();
        await release(first.id, true);
        expect(over).toHaveBeenCalled();
        expect(gone).toEqual([]);
        const second = await turn('attempt-2');
        expect(second.route).toEqual(first.route);
        expect(gone).toHaveLength(1);
        await release(second.id);
        expect(gone).not.toContain(first.address);
        await release(first.id);
        await release(first.id);
        expect(gone.slice(1)).toEqual([first.address]);
        expect(issuer.size()).toBe(0);
      });

      it.each([
        ['another payer', 'payer-2', 'chat-1'],
        ['a payer nobody can name', undefined, 'chat-1'],
        ['another chat', 'payer-1', 'chat-2'],
      ])('is not shared with %s', async (_name, next, chatId) => {
        const first = await turn('attempt-1');
        await release(first.id, true);
        payer = next;
        const second = await turn('attempt-2', { ...BINDING.scope, chatId });
        expect(second.route[0]).not.toBe(first.route[0]);
        expect(second.address).not.toBe(first.address);
        expect(gone).toEqual([]);
      });
    });

    describe('the route that it lends for the model of the chat', () => {
      type Resolve = typeof HelperInvocationModule.resolveHelperInvocation;
      type Invocation = Awaited<ReturnType<Resolve>>;
      const invocation = (more: Partial<Invocation> = {}): Invocation => ({
        harness: 'claude',
        providerType: 'claude',
        source: 'ai-gateway',
        aiCreditsRouted: true,
        sdkModel: 'gw-claude-credits',
        envOverride: { ...BROKER_ENV },
        dispose: jest.fn(),
        ...more,
      });
      const lend = (
        resolve: Resolve,
        {
          chat = {},
          chosenBy,
          cancel = signal(),
          settings = 'account-proxy:conn-1:on:keep',
        }: {
          chat?: Partial<Parameters<typeof leaseChatTurnRoute>[2]>;
          chosenBy?: string;
          cancel?: AbortSignal;
          settings?: string;
        } = {},
      ): ReturnType<typeof leaseChatTurnRoute> =>
        leaseChatTurnRoute(
          CREDITS,
          'claude-credits',
          { workOwner: PERSONAL, ...chat },
          cancel,
          chosenBy,
          {
            resolveHelperInvocation: resolve,
            proxySettings: () => settings,
          },
        );

      it('keeps the model, the routing, the owner and the choice of the chat', async () => {
        const resolve = jest.fn<Promise<Invocation>, Parameters<Resolve>>(() =>
          Promise.resolve(invocation()),
        );
        await expect(
          lend(resolve, {
            chat: { chatRouting: CHAT_ROUTING },
            chosenBy: 'ws-1/wt-1/chat-1',
          }),
        ).resolves.toMatchObject({
          aiCreditsRouted: true,
          sdkModel: 'gw-claude-credits',
          envOverride: BROKER_ENV,
        });
        await lend(resolve, { chat: { subscriptionBillingOverride: true } });
        const [plain, subscribed] = resolve.mock.calls;
        expect(plain).toEqual([
          'claude-credits',
          CHAT_ROUTING,
          expect.objectContaining({
            workspaceId: 'ws-1',
            workOwner: PERSONAL,
            preserveModelSelection: true,
            retainRoutesUntilDisposed: true,
            retainGatewayRoutes: true,
            accountProxyParentSessionId: 'ws-1/wt-1/chat-1',
            accountProxyChatSessionId: buildChatSessionKey(
              'ws-1',
              'wt-1',
              'chat-1',
            ),
          }),
        ]);
        expect(plain?.[2]).not.toHaveProperty('subscriptionBillingOverride');
        expect(plain?.[2]).not.toHaveProperty(
          'requiredAccountProxyConnectionId',
        );
        resolve.mockResolvedValueOnce(
          invocation({ accountProxyConnectionId: 'conn-1' }),
        );
        const requiredAccountProxyConnectionId = 'conn-1';
        await expect(
          lend(resolve, { chat: { requiredAccountProxyConnectionId } }),
        ).resolves.toMatchObject({ accountProxyConnectionId: 'conn-1' });
        expect(resolve.mock.lastCall?.[2]).toMatchObject({
          requiredAccountProxyConnectionId,
        });
        expect(subscribed?.[2]).toHaveProperty(
          'subscriptionBillingOverride',
          true,
        );
        expect(subscribed?.[2]).not.toHaveProperty(
          'accountProxyParentSessionId',
        );
      });

      it('names who pays by everything but the address of the route', async () => {
        const payer = async (
          more: Partial<Invocation> = {},
          options: Parameters<typeof lend>[1] = {},
        ): Promise<string | undefined> =>
          (
            await lend(
              () =>
                Promise.resolve(
                  invocation({ payerIdentity: 'credits:acct-1', ...more }),
                ),
              options,
            )
          ).payer;
        const proxy = {
          accountProxyRouted: true,
          aiCreditsRouted: false,
          payerIdentity: 'account-proxy:conn-1',
        };
        const same = await payer();
        const proxied = await payer(proxy);
        expect(same).toMatch(/^[0-9a-f]{64}$/);
        await expect(
          payer({
            envOverride: {
              ...BROKER_ENV,
              ANTHROPIC_BASE_URL: `http://127.0.0.1:41999/codex-gateway/${'9'.repeat(48)}`,
            },
          }),
        ).resolves.toBe(same);
        await expect(
          payer({ ...proxy, sdkModel: 'claude-other' }),
        ).resolves.toBe(proxied);
        await expect(
          payer({ payerIdentity: undefined }),
        ).resolves.toBeUndefined();
        const all = [
          same,
          proxied,
          await payer({ payerIdentity: 'credits:acct-2' }),
          await payer({ sdkModel: 'gw-other' }),
          await payer({}, { chat: { workOwner: ORGANIZATION } }),
          await payer(proxy, { chosenBy: 'ws-1/wt-1/chat-1' }),
          await payer(proxy, { settings: 'account-proxy:conn-1:on:spread' }),
        ];
        expect(new Set(all).size).toBe(all.length);
        const account = async (more: Partial<Invocation>): Promise<unknown> =>
          (await lend(() => Promise.resolve(invocation(more)))).payerIdentity;
        const payerIdentity = 'credits:acct-1';
        for (const sdkModel of ['gw-claude-credits', 'gw-other'])
          await expect(account({ payerIdentity, sdkModel })).resolves.toBe(
            payerIdentity,
          );
        await expect(account({})).resolves.toBeUndefined();
      });

      it('outlives the request once it is lent, but not a request cancelled before', async () => {
        const dispose = jest.fn();
        const kept = new AbortController();
        await lend(
          (_model, _routing, options) => {
            options?.signal?.addEventListener('abort', dispose);
            return Promise.resolve(invocation({ dispose }));
          },
          { cancel: kept.signal },
        );
        kept.abort();
        expect(dispose).not.toHaveBeenCalled();
        const cancelled = new AbortController();
        await expect(
          lend(
            () => {
              cancelled.abort();
              return Promise.resolve(invocation({ dispose }));
            },
            { cancel: cancelled.signal },
          ),
        ).rejects.toThrow(/cancelled/);
        expect(dispose).toHaveBeenCalledTimes(1);
      });

      it('is taken back when it runs on another provider, and a failure tells the service nothing of its cause', async () => {
        const dispose = jest.fn();
        await expect(
          lend(() =>
            Promise.resolve(invocation({ dispose, harness: 'codex' })),
          ),
        ).rejects.toThrow(/another provider/);
        expect(dispose).toHaveBeenCalledTimes(1);
        const cause = new Error('acct-secret@example.com has no balance');
        await expect(lend(() => Promise.reject(cause))).rejects.toMatchObject({
          message: 'The desktop could not lease a route for this turn.',
          cause,
        });
      });
    });

    describe('a billed route', () => {
      const MOCKED = [
        '../../account-proxy/quota-wait',
        '../../agents/ai-credits-routing',
        '../../agents/work-owner',
        '../../lib/model-gateway-state',
        '../../ollama/codex-compatible',
        '@canopy/core-runtime/node/agent/providers/codex',
        '@canopy/desktop-shared/node/claude/ollama-claude-compatible',
      ];
      afterAll(() => {
        for (const name of MOCKED) forgetDoMock(jest, name);
      });

      async function resolved(
        model: string,
        override: Record<string, unknown>,
        retainGatewayRoutes: boolean,
        standIn?: Record<string, string>,
      ): Promise<{
        readonly harness: string;
        readonly resolve: typeof HelperInvocationModule.resolveHelperInvocation;
        readonly retained: string[];
        readonly released: string[];
        readonly unregistered: string[];
        readonly dispose: () => void;
      }> {
        const retained: string[] = [];
        const released: string[] = [];
        const unregistered: string[] = [];
        let helper: typeof HelperInvocationModule | undefined;
        await jest.isolateModulesAsync(() => {
          jest.doMock('../../account-proxy/quota-wait', () => ({
            createAccountProxyQuotaWait: (): undefined => undefined,
          }));
          jest.doMock('../../agents/ai-credits-routing', () => ({
            resolveAiCreditsRoutingOverride: (): Promise<unknown> =>
              Promise.resolve({ model: 'gw-model', env: {}, ...override }),
          }));
          jest.doMock('../../agents/work-owner', () => ({}));
          jest.doMock('../../lib/model-gateway-state', () => ({
            checkModelGatewayRoute: (): Promise<unknown> =>
              Promise.resolve({ ok: true }),
          }));
          jest.doMock('../../ollama/codex-compatible', () => ({}));
          jest.doMock(
            '@canopy/core-runtime/node/agent/providers/codex',
            () => ({
              getCodexGatewayProxyService: (): unknown => ({
                retainRoutesForSession: (id: string): (() => void) => {
                  retained.push(id);
                  return (): void => {
                    released.push(id);
                  };
                },
                unregisterRoutesForSession: (id: string): void => {
                  unregistered.push(id);
                },
              }),
            }),
          );
          jest.doMock(
            '@canopy/desktop-shared/node/claude/ollama-claude-compatible',
            () => ({
              resolveClaudeCompatibleInvocation: (): Promise<unknown> =>
                Promise.resolve({
                  providerType: 'claude',
                  ...(standIn && { envOverride: standIn }),
                }),
            }),
          );
          const catalog = jest.requireActual<typeof ModelCatalogModule>(
            '@canopy/execution-engine/model-catalog',
          );
          catalog.initClaudeModels([{ id: 'claude-opus-5', label: 'Opus 5' }]);
          catalog.initCodexModels([
            { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
          ]);
          helper = jest.requireActual<typeof HelperInvocationModule>(
            '../../ollama/helper-invocation',
          );
          return Promise.resolve();
        });
        if (!helper) throw new Error('The helper invocation did not load.');
        const { harness, dispose } = await helper.resolveHelperInvocation(
          model,
          undefined,
          {
            workOwner: { kind: 'personal' },
            preserveModelSelection: true,
            retainRoutesUntilDisposed: true,
            retainGatewayRoutes,
          },
        );
        const resolve = helper.resolveHelperInvocation;
        return { harness, resolve, retained, released, unregistered, dispose };
      }

      it.each([
        ['aiCredits', {}],
        ['modelGateway', { modelGatewayRouted: true }],
        ['accountProxy', { accountProxyRouted: true }],
      ] as const)(
        'on %s is leased by a test build itself, whose stand-in still answers the helpers',
        async (route, lease) => {
          const standIn = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4011' };
          const helper = await resolved(
            'claude-opus-5',
            { ...lease, env: { ...BROKER_ENV } },
            true,
            standIn,
          );
          helper.dispose();
          const issuer = app({
            servesBilling: () => true,
            routing: routed(route),
            leaseRoute: (binding, model, cancel, chat) =>
              leaseChatTurnRoute(
                binding,
                model ?? '',
                chat,
                cancel,
                undefined,
                {
                  resolveHelperInvocation: helper.resolve,
                  proxySettings: () => 'on',
                },
              ),
          });
          await expect(
            vouched(issuer, attest({ ...BINDING, route }, 'claude-opus-5')),
          ).resolves.toMatchObject({
            profile: 'default',
            lease: { envOverride: BROKER_ENV },
          });
          await expect(
            helper.resolve('claude-opus-5', undefined, {
              workOwner: PERSONAL,
              preserveModelSelection: true,
            }),
          ).resolves.toMatchObject({
            envOverride: standIn,
            aiCreditsRouted: false,
          });
        },
      );

      it.each([
        ['AI Credits', 'claude', 'claude-opus-5', {}],
        ['gateway', 'claude', 'claude-opus-5', { modelGatewayRouted: true }],
        ['AI Credits', 'codex', 'gpt-5.6-sol', {}],
      ] as const)(
        'of %s on %s is held until the turn gives it back, not for 30 minutes',
        async (_name, harness, model, override) => {
          const lease = await resolved(model, override, true);
          expect(lease.harness).toBe(harness);
          expect(lease.retained).toHaveLength(1);
          expect(lease.released).toEqual([]);
          lease.dispose();
          expect(lease.released).toEqual(lease.retained);
          expect(lease.unregistered).toEqual(lease.retained);
        },
      );

      it('of a delegate expires as before', async () => {
        const lease = await resolved('claude-opus-5', {}, false);
        expect(lease.retained).toEqual([]);
        lease.dispose();
        expect(lease.unregistered).toHaveLength(1);
      });
    });

    describeDaemonOwnKey();
    describeDaemonTurnRouteParity();
  });
}

export function describeDaemonOwnTurnCredentialAnswers(): void {
  const describePosix = process.platform === 'win32' ? describe.skip : describe;
  describePosix('what the service vouches for itself, with no app', () => {
    const custody = useDaemonCustody();

    it('is a turn on its own login, said without a credential or a path', async () => {
      const { broker, root } = custody();
      const result = await broker.raise(attest(), signal());
      if (result.status !== 'turnCredential.attested')
        throw new Error('Not attested.');
      const { attestationId, ...rest } = result.attestation;
      expect(rest).toEqual({ binding: BINDING, profile: 'default' });
      expect(JSON.stringify(result)).not.toMatch(/sk-|token|oauth/i);
      expect(JSON.stringify(result)).not.toContain(root);
      for (let i = 0; i < 2; i += 1)
        await expect(
          broker.raise(
            { kind: 'owner.turnCredential.release', attestationId },
            signal(),
          ),
        ).resolves.toEqual({ status: 'turnCredential.released' });
    });

    it.each<
      [string, Partial<WorkerAgentTurnCredentialBinding>, DaemonCustodyOptions]
    >([
      ['a signed-out login', {}, { status: { authenticated: false } }],
      [
        'a key of the user beside the login',
        {},
        { environment: { ANTHROPIC_API_KEY: CUSTODY_KEY_CANARY } },
      ],
      ['an API key', { route: 'apiKey' }, {}],
      ['the account proxy', { route: 'accountProxy' }, {}],
      ['a gateway', { route: 'modelGateway' }, {}],
      ['AI Credits', { route: 'aiCredits' }, {}],
      ['Codex', { provider: 'codex' }, {}],
    ])(
      'is never %s, and the refusal shows no credential or path',
      async (_case, binding, options) => {
        const { broker, root } = custody(options);
        const result = await broker.raise(
          attest({ ...BINDING, ...binding }),
          signal(),
        );
        expect(result.status).toBe('failure');
        expect(JSON.stringify(result)).not.toContain('sk-ant');
        expect(JSON.stringify(result)).not.toContain(root);
      },
    );
  });
}
