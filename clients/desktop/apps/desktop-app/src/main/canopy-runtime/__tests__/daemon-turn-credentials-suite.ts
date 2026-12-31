import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as ModelCatalogModule from '@canopy/execution-engine/model-catalog';
import {
  delegateAttemptRef,
  type WorkerAgentHostActionRequest,
  type WorkerAgentOpenCodeRouteLease,
  type WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import {
  type NativeTurnBinding,
  createDaemonTurnCredentialIssuer,
  turnCredentialRefusalReason,
  type DaemonTurnCredentialIssuerDeps,
  type TurnCredentialRouteLease,
  type TurnWorkOwner,
} from '../daemon-turn-credentials';
import { holdsClaudeSignInToken } from '../../agents/user-supplied-credential';
import type * as HelperInvocationModule from '../../ollama/helper-invocation';
import {
  chatTurnWorkOwner,
  leaseChatTurnRoute,
} from '../daemon-turn-route-lease';
import { describeDaemonOwnKey } from './daemon-own-key-suite';
import { initAiGatewayModels } from '@canopy/execution-engine/model-catalog';
import { leaseOpenCodeTurnRoute } from '../daemon-opencode-route-lease';
import { describeDaemonTurnRouteParity } from './daemon-turn-route-parity-suite';
import {
  CUSTODY_KEY_CANARY,
  useDaemonCustody,
  type DaemonCustodyOptions,
} from './daemon-custody-fixture';

const BINDING: NativeTurnBinding = {
  attemptRef: 'attempt-1',
  admissionGeneration: 2,
  scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
  provider: 'claude',
  route: 'native',
};

const BROKER_ENV = {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'b'.repeat(48)}`,
  ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
  ANTHROPIC_API_KEY: '',
};

type Attest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.turnCredential.attest' }
>;

const attest = (
  binding: WorkerAgentTurnCredentialBinding = BINDING,
  model = 'claude-native',
): Attest => ({ kind: 'owner.turnCredential.attest', binding, model });

const ownedBy = (
  owner: TurnWorkOwner['owner'],
  commit: TurnWorkOwner['commit'] = () => true,
): TurnWorkOwner => ({ owner, commit });

function deps(
  overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
): DaemonTurnCredentialIssuerDeps & { releases: number } {
  const state = { releases: 0 };
  return Object.assign(state, {
    testProfile: () => Promise.resolve(undefined),
    nativeAuthenticated: () => Promise.resolve(true),
    userSuppliedCredential: () => Promise.resolve(false),
    workOwner: () => Promise.resolve(ownedBy({ kind: 'personal' })),
    routing: () => Promise.resolve(null),
    leaseRoute: (): Promise<TurnCredentialRouteLease> =>
      Promise.resolve({
        envOverride: { ...BROKER_ENV },
        aiCreditsRouted: false,
        accountProxyRouted: true,
        release: () => {
          state.releases += 1;
        },
      }),
    ...overrides,
  });
}

const signal = (): AbortSignal => new AbortController().signal;

export function describeDaemonTurnCredentialIssuer(): void {
  describe('daemon turn credential issuer (CAN-6995 native_auth option A)', () => {
    it('vouches for a native turn on its own sign-in, with no lease and no credential', async () => {
      const issuer = createDaemonTurnCredentialIssuer(deps());
      const { result } = await issuer.answer(attest(), signal());
      expect(result.status).toBe('turnCredential.attested');
      if (result.status !== 'turnCredential.attested') return;
      expect(Object.keys(result.attestation).sort()).toEqual([
        'attestationId',
        'binding',
        'profile',
      ]);
      expect(result.attestation).toMatchObject({
        binding: BINDING,
        profile: 'default',
      });
      expect(JSON.stringify(result)).not.toMatch(/sk-|token|oauth/i);
    });

    describe('an OpenCode turn (CAN-9905)', () => {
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
      const asking = (
        route: WorkerAgentTurnCredentialBinding['route'],
        more: Partial<Attest> = {},
      ): Attest => ({
        ...attest({ ...BINDING, provider: 'opencode', route }, MODEL),
        ...more,
      });
      const world = (
        funding: WorkerAgentOpenCodeRouteLease['funding'],
        overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
      ): {
        readonly issuer: ReturnType<typeof createDaemonTurnCredentialIssuer>;
        readonly release: jest.Mock;
        readonly lease: jest.Mock;
        readonly native: jest.Mock;
      } => {
        const release = jest.fn();
        const native = jest.fn(() =>
          Promise.reject(new Error('Only for Claude and Codex.')),
        );
        const lease = jest.fn(() =>
          Promise.resolve({ funding, route: ROUTE, release }),
        );
        return {
          release,
          lease,
          native,
          issuer: createDaemonTurnCredentialIssuer(
            deps({
              servesBilling: () => true,
              testProfile: native,
              nativeAuthenticated: native,
              userSuppliedCredential: native,
              routing: native,
              leaseRoute: native,
              holdTurn: native,
              attestedTurn: native,
              leaseOpenCode: lease,
              ...overrides,
            }),
          ),
        };
      };

      it.each([
        ['aiCredits', 'ai-credits'],
        ['modelGateway', 'org-gateway'],
      ] as const)(
        'gets the route that pays for its model, and gives it back: %s',
        async (route, funding) => {
          const { issuer, release, lease, native } = world(funding);
          const { result } = await issuer.answer(asking(route), signal());
          if (result.status !== 'turnCredential.attested')
            throw new Error('Not vouched for.');
          expect(result.attestation).toMatchObject({
            binding: { provider: 'opencode', route },
            lease: { openCode: { funding, route: ROUTE } },
          });
          expect(Object.keys(result.attestation.lease ?? {}).sort()).toEqual([
            'leaseId',
            'openCode',
          ]);
          expect(lease).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'opencode' }),
            MODEL,
            { kind: 'personal' },
            expect.any(AbortSignal),
          );
          expect(native).not.toHaveBeenCalled();
          expect(release).not.toHaveBeenCalled();
          await issuer.answer(
            {
              kind: 'owner.turnCredential.release',
              attestationId: result.attestation.attestationId,
            },
            signal(),
          );
          expect(release).toHaveBeenCalledTimes(1);
        },
      );

      it('is refused, with nothing left leased, when another payer would pay', async () => {
        for (const [route, funding] of [
          ['aiCredits', 'org-gateway'],
          ['modelGateway', 'ai-credits'],
        ] as const) {
          const { issuer, release } = world(funding);
          await expect(issuer.answer(asking(route), signal())).rejects.toThrow(
            'different billing route',
          );
          expect(release).toHaveBeenCalledTimes(1);
          expect(issuer.size()).toBe(0);
        }
        const moved = world('ai-credits', {
          workOwner: () =>
            Promise.resolve(ownedBy({ kind: 'personal' }, () => false)),
        });
        await expect(
          moved.issuer.answer(asking('aiCredits'), signal()),
        ).rejects.toThrow('changed owner');
        expect(moved.release).toHaveBeenCalledTimes(1);
      });

      it('never gets the own sign-in, a key or a proxy, and nothing without a model or for another organization', async () => {
        const { issuer, lease } = world('ai-credits');
        for (const route of ['native', 'apiKey', 'accountProxy'] as const)
          await expect(issuer.answer(asking(route), signal())).rejects.toThrow(
            'no route',
          );
        await expect(
          issuer.answer(asking('aiCredits', { model: undefined }), signal()),
        ).rejects.toThrow('no route');
        await expect(
          issuer.answer(
            asking('aiCredits', {
              executionContext: 'org:0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
            }),
            signal(),
          ),
        ).rejects.toThrow('cannot bill this organization');
        await expect(
          issuer.answer(
            asking('aiCredits', { requiredAccountProxyConnectionId: 'conn-1' }),
            signal(),
          ),
        ).rejects.toMatchObject({
          reason: 'billing_pinned_connection_unserved',
        });
        expect(lease).not.toHaveBeenCalled();
      });

      it("leases the app's own OpenCode route for the chat, and drops one that came too late", async () => {
        const entry = {
          modelId: MODEL,
          gatewayId: 'some-model',
          family: 'vendor',
          recommendedHarness: 'codex' as const,
          gatewayOnly: true,
          contextWindow: 8_000,
          supportsPromptCaching: false,
          supportedThinkingLevels: [],
          toolSchemaProfile: 'standard' as const,
        };
        initAiGatewayModels([], [entry]);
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
        const attribution = jest.fn(() =>
          Promise.resolve({ workspaceName: 'Shown name' }),
        );
        const given = await leaseOpenCodeTurnRoute(
          BINDING,
          entry.modelId,
          { kind: 'personal' },
          signal(),
          { openLease, attribution },
        );
        expect(given).toMatchObject({ funding: 'ai-credits', route: ROUTE });
        expect(openLease).toHaveBeenCalledWith({
          model: entry.modelId,
          sessionId: 'ws-1/wt-1/chat-1',
          attribution: {
            workspaceName: 'Shown name',
            workOwner: { kind: 'personal' },
          },
          signal: expect.any(AbortSignal) as AbortSignal,
          outputLimit: 8_000,
        });
        given.release();
        expect(dispose).toHaveBeenCalledTimes(1);
        const late = new AbortController();
        const pending = leaseOpenCodeTurnRoute(
          BINDING,
          entry.modelId,
          { kind: 'personal' },
          late.signal,
          {
            attribution,
            openLease: () => {
              late.abort();
              return openLease();
            },
          },
        );
        await expect(pending).rejects.toThrow('cancelled');
        expect(dispose).toHaveBeenCalledTimes(2);
        await expect(
          leaseOpenCodeTurnRoute(
            BINDING,
            'no-such-model',
            { kind: 'personal' },
            signal(),
            { openLease, attribution },
          ),
        ).rejects.toThrow('unavailable with OpenCode');
        expect(openLease).toHaveBeenCalledTimes(2);
      });
      afterEach(() => initAiGatewayModels([], []));
    });

    it('refuses when the provider is signed out on the desktop', async () => {
      const issuer = createDaemonTurnCredentialIssuer(
        deps({ nativeAuthenticated: () => Promise.resolve(false) }),
      );
      await expect(issuer.answer(attest(), signal())).rejects.toThrow(
        /not signed in/,
      );
      expect(issuer.size()).toBe(0);
    });

    it.each([
      ['a token', 'sk-ant-oat-canary', ['app_token', 0]],
      ['an empty token', ' ', ['turnCredential.attested', 1]],
    ])(
      'never vouches for the stored sign-in when the app holds %s of its own to sign in with, and tells nothing of it',
      async (_what, token, expected) => {
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            signInTokenInApp: () =>
              Promise.resolve(
                holdsClaudeSignInToken({ CLAUDE_CODE_OAUTH_TOKEN: token }),
              ),
          }),
        );
        const answer: unknown = await issuer.answer(attest(), signal()).then(
          ({ result }) => result.status,
          (error: unknown) => {
            expect(String(error)).not.toContain('canary');
            return turnCredentialRefusalReason(error);
          },
        );
        expect([answer, issuer.size()]).toEqual(expected);
      },
    );

    it.each(['native', 'apiKey', 'accountProxy', 'aiCredits'] as const)(
      "leaves a Claude turn to the app while core-daemon can't follow the app's Claude folder, before anything is leased: %s",
      async (route) => {
        const leased = jest.fn(() => Promise.reject(new Error('Leased.')));
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            servesBilling: () => true,
            leaseRoute: leased,
            leaseOwnKey: leased,
            leaseSignInToken: leased,
            claudeFolder: () => Promise.resolve({ followed: false }),
          }),
        );
        const answer: unknown = await issuer
          .answer(attest({ ...BINDING, route }), signal())
          .then(({ result }) => result.status, turnCredentialRefusalReason);
        expect(answer).toBe('app_token');
        expect(leased).not.toHaveBeenCalled();
        expect(issuer.size()).toBe(0);
        await expect(
          issuer.answer(
            attest({ ...BINDING, provider: 'codex' as const }),
            signal(),
          ),
        ).resolves.toMatchObject({
          result: { status: 'turnCredential.attested' },
        });
      },
    );

    describe('CAN-9909: a Claude folder that core-daemon follows', () => {
      const place = { path: '/work/claude', followed: true };
      const status = (
        provider: 'claude' | 'codex',
        overrides: Partial<DaemonTurnCredentialIssuerDeps>,
      ): Promise<unknown> =>
        createDaemonTurnCredentialIssuer(
          deps({ claudeFolder: () => Promise.resolve(place), ...overrides }),
        )
          .answer(attest({ ...BINDING, provider }), signal())
          .then(({ result }) => result);

      it('is named, and its login is left for core-daemon to read', async () => {
        const nativeAuthenticated = jest.fn(() => Promise.resolve(false));
        await expect(
          status('claude', { nativeAuthenticated }),
        ).resolves.toMatchObject({
          attestation: { claudeFolder: '/work/claude' },
        });
        expect(nativeAuthenticated).not.toHaveBeenCalled();
        await expect(status('codex', { nativeAuthenticated })).rejects.toThrow(
          /not signed in/,
        );
      });

      it('is named for a Codex turn too, also one that core-daemon cannot follow', async () => {
        await expect(
          status('codex', {
            claudeFolder: () =>
              Promise.resolve({ path: 'work/claude', followed: false }),
          }),
        ).resolves.toMatchObject({
          attestation: { claudeFolder: 'work/claude' },
        });
      });

      it.each([
        ['another login, which does not count', true, 'clear'],
        ['the same login, which counts', false, 'reached'],
      ] as const)(
        "is asked about with a usage limit of the app's login on record: %s",
        async (_whose, another, quota) => {
          const routing = jest.fn(() => Promise.resolve(null));
          await expect(
            status('claude', {
              routing,
              limitIsOfAnotherLogin: () => Promise.resolve(another),
              claudeRouting: () =>
                Promise.resolve({
                  route: 'native_subscription',
                  quota: 'reached',
                  userCredential: false,
                  nativeAccountChangedAtMs: null,
                  modAdmission: false,
                  modSurface: false,
                }),
            }),
          ).resolves.toMatchObject({
            attestation: { claudeRouting: { quota } },
          });
          const [chat] = (routing.mock.lastCall ?? []).slice(3) as unknown[];
          expect(chat).toEqual(
            another
              ? expect.objectContaining({ ignoresUsageLimit: true })
              : expect.not.objectContaining({
                  ignoresUsageLimit: expect.anything() as unknown,
                }),
          );
        },
      );

      it('is not refused for a limit of another login when the chat pays with AI Credits', async () => {
        const refused: unknown = await status('claude', {
          limitIsOfAnotherLogin: () => Promise.resolve(true),
          quotaReached: () => Promise.resolve(true),
          routing: () =>
            Promise.resolve({
              accountProxyRouted: false,
              modelGatewayRouted: false,
            }),
        }).catch((error: unknown) => error);
        expect(turnCredentialRefusalReason(refused)).toBe('credits_apply');
      });

      it('stops the turn when it changes while the app vouches', async () => {
        const claudeFolder = jest
          .fn()
          .mockResolvedValueOnce(place)
          .mockResolvedValue({ ...place, path: '/work/other' });
        await expect(status('claude', { claudeFolder })).rejects.toThrow(
          /folder changed/,
        );
      });
    });

    it('CAN-9911: vouches for the saved Codex sign-in while a key variable is set, which Codex never reads', async () => {
      const issuer = createDaemonTurnCredentialIssuer(
        deps({
          servesBilling: () => true,
          userSuppliedCredential: () => Promise.resolve(true),
        }),
      );
      const codex = { ...BINDING, provider: 'codex' as const };
      const { result } = await issuer.answer(attest(codex), signal());
      expect(result).toMatchObject({
        status: 'turnCredential.attested',
        attestation: { binding: { provider: 'codex', route: 'native' } },
      });
      expect(JSON.stringify(result)).not.toContain('lease');
      await expect(
        issuer.answer(attest({ ...BINDING, route: 'native' }), signal()),
      ).rejects.toThrow(/different billing route/);
    });

    it('refuses a route that differs from its own view', async () => {
      const issuer = createDaemonTurnCredentialIssuer(
        deps({
          routing: () =>
            Promise.resolve({
              accountProxyRouted: false,
              modelGatewayRouted: true,
            }),
        }),
      );
      await expect(issuer.answer(attest(), signal())).rejects.toThrow(
        /different billing route/,
      );
    });

    it('binds the chat to its owner only once the turn is vouched for, and gives a lease back when another session bound it first (CAN-6997)', async () => {
      const commit = jest.fn(() => true);
      const workOwner = (): Promise<TurnWorkOwner> =>
        Promise.resolve(ownedBy({ kind: 'personal' }, commit));
      const signedOut = createDaemonTurnCredentialIssuer(
        deps({ workOwner, nativeAuthenticated: () => Promise.resolve(false) }),
      );
      await expect(signedOut.answer(attest(), signal())).rejects.toThrow(
        /not signed in/,
      );
      expect(commit).not.toHaveBeenCalled();
      await createDaemonTurnCredentialIssuer(deps({ workOwner })).answer(
        attest(),
        signal(),
      );
      expect(commit).toHaveBeenCalledTimes(1);
      commit.mockReturnValue(false);
      const d = deps({
        workOwner,
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
      });
      const taken = createDaemonTurnCredentialIssuer(d);
      await expect(
        taken.answer(attest({ ...BINDING, route: 'accountProxy' }), signal()),
      ).rejects.toThrow(/changed owner/);
      expect(d.releases).toBe(1);
      expect(taken.size()).toBe(0);
    });

    it.each([
      ['the usage limit, once reached', true, 'usage_limit'],
      ['that credits apply, with quota left', false, 'credits_apply'],
    ])(
      'names %s, when main would move a native turn to AI Credits (CAN-6997)',
      async (_name, reached, reason) => {
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            routing: () =>
              Promise.resolve({
                accountProxyRouted: false,
                modelGatewayRouted: false,
              }),
            quotaReached: () => Promise.resolve(reached),
          }),
        );
        const error: unknown = await issuer
          .answer(attest(), signal())
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(turnCredentialRefusalReason(error)).toBe(reason);
        expect(issuer.size()).toBe(0);
      },
    );

    it("vouches for the sign-in when the mode's AI Credits can't pay, and names that when it is asked for credits (CAN-6997)", async () => {
      const asked = async (
        unpaid: boolean,
        route: 'aiCredits' | 'native' | 'accountProxy',
      ): Promise<unknown> => {
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            servesBilling: () => true,
            routing: () =>
              Promise.resolve(
                unpaid ? { modeCreditsUnavailable: true as const } : null,
              ),
          }),
        );
        return issuer.answer(attest({ ...BINDING, route }), signal()).then(
          ({ result }) => result.status,
          (error: unknown) => [turnCredentialRefusalReason(error)],
        );
      };
      await expect(asked(true, 'native')).resolves.toBe(
        'turnCredential.attested',
      );
      await expect(asked(true, 'aiCredits')).resolves.toEqual([
        'credits_unavailable',
      ]);
      await expect(asked(false, 'aiCredits')).resolves.toEqual([undefined]);
      await expect(asked(true, 'accountProxy')).resolves.toEqual([undefined]);
    });

    it('CAN-9909: names AI Credits that a chat chose and that do not pay', async () => {
      const issuer = createDaemonTurnCredentialIssuer(
        deps({
          servesBilling: () => true,
          routing: () => Promise.resolve(null),
        }),
      );
      const refused: unknown = await issuer
        .answer(
          {
            ...attest({ ...BINDING, route: 'aiCredits' }),
            chatRouting: { active: true, scope: 'persistent', activatedAt: 1 },
          },
          signal(),
        )
        .catch((error: unknown) => error);
      expect(turnCredentialRefusalReason(refused)).toBe('credits_unavailable');
    });

    it.each(['accountProxy', 'modelGateway', 'aiCredits'] as const)(
      'refuses a Codex turn on the %s route and leases nothing (security I1)',
      async (route) => {
        let leased = 0;
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            routing: () =>
              Promise.resolve({
                accountProxyRouted: true,
                modelGatewayRouted: false,
              }),
            leaseRoute: () => {
              leased += 1;
              return Promise.reject(new Error('not leased'));
            },
          }),
        );
        await expect(
          issuer.answer(
            attest({ ...BINDING, provider: 'codex', route }, 'gpt-5'),
            signal(),
          ),
        ).rejects.toThrow(/native route only/);
        expect(leased).toBe(0);
        expect(issuer.size()).toBe(0);
      },
    );

    it('keeps a user-supplied key: an API key route is refused', async () => {
      const issuer = createDaemonTurnCredentialIssuer(
        deps({ userSuppliedCredential: () => Promise.resolve(true) }),
      );
      await expect(
        issuer.answer(attest({ ...BINDING, route: 'apiKey' }), signal()),
      ).rejects.toThrow(/stays in the desktop app/);
    });

    it('leases a non-native route as the loopback broker until the daemon releases it', async () => {
      const d = deps({
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
      });
      const issuer = createDaemonTurnCredentialIssuer(d);
      const route = { ...BINDING, route: 'accountProxy' as const };
      const { result } = await issuer.answer(attest(route), signal());
      expect(result).toMatchObject({
        status: 'turnCredential.attested',
        attestation: {
          binding: route,
          lease: { envOverride: BROKER_ENV },
        },
      });
      expect(issuer.size()).toBe(1);
      expect(d.releases).toBe(0);
      const attestationId =
        result.status === 'turnCredential.attested'
          ? result.attestation.attestationId
          : '';
      await expect(
        issuer.answer(
          { kind: 'owner.turnCredential.release', attestationId },
          signal(),
        ),
      ).resolves.toEqual({ result: { status: 'turnCredential.released' } });
      expect(d.releases).toBe(1);
      expect(issuer.size()).toBe(0);
      await issuer.answer(
        { kind: 'owner.turnCredential.release', attestationId },
        signal(),
      );
      expect(d.releases).toBe(1);
    });

    it('drops every lease when the daemon subscription ends', async () => {
      const d = deps({
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
      });
      const issuer = createDaemonTurnCredentialIssuer(d);
      await issuer.answer(
        attest({ ...BINDING, route: 'accountProxy' }),
        signal(),
      );
      await issuer.answer(
        attest({ ...BINDING, attemptRef: 'attempt-2', route: 'accountProxy' }),
        signal(),
      );
      issuer.releaseAll();
      expect(d.releases).toBe(2);
      expect(issuer.size()).toBe(0);
    });

    it('releases a lease the daemon never applied', async () => {
      const d = deps({
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
      });
      const issuer = createDaemonTurnCredentialIssuer(d);
      const { forget } = await issuer.answer(
        attest({ ...BINDING, route: 'accountProxy' }),
        signal(),
      );
      forget?.();
      expect(d.releases).toBe(1);
    });

    it('replaces the attestation of a re-checked attempt, releasing the older lease', async () => {
      const d = deps({
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
      });
      const issuer = createDaemonTurnCredentialIssuer(d);
      const route = { ...BINDING, route: 'accountProxy' as const };
      await issuer.answer(attest(route), signal());
      await issuer.answer(attest(route), signal());
      expect(d.releases).toBe(1);
      expect(issuer.size()).toBe(1);
    });

    it('refuses and releases a route that is not the broker loopback shape', async () => {
      const d = deps({
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
      });
      const issuer = createDaemonTurnCredentialIssuer({
        ...d,
        leaseRoute: () =>
          Promise.resolve({
            envOverride: { ANTHROPIC_API_KEY: 'sk-upstream' },
            aiCreditsRouted: false,
            accountProxyRouted: true,
            release: () => {
              d.releases += 1;
            },
          }),
      });
      await expect(
        issuer.answer(attest({ ...BINDING, route: 'accountProxy' }), signal()),
      ).rejects.toThrow(/cannot be leased/);
      expect(d.releases).toBe(1);
      expect(issuer.size()).toBe(0);
    });

    describe('a test build (condition 5)', () => {
      const mock = {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:4011',
        ANTHROPIC_AUTH_TOKEN: 'mock',
        ANTHROPIC_API_KEY: 'mock',
      };
      const testProfile = (): Promise<{ env: typeof mock }> =>
        Promise.resolve({ env: mock });

      it("gives a turn on the person's own sign-in the stand-in Claude", async () => {
        const issuer = createDaemonTurnCredentialIssuer(deps({ testProfile }));
        await expect(issuer.answer(attest(), signal())).resolves.toMatchObject({
          result: {
            status: 'turnCredential.attested',
            attestation: {
              profile: 'test',
              binding: BINDING,
              lease: { envOverride: mock },
            },
          },
        });
      });

      it('CAN-9907: refuses who is signed out, as a real build does', async () => {
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            testProfile,
            nativeAuthenticated: () => Promise.resolve(false),
          }),
        );
        await expect(issuer.answer(attest(), signal())).rejects.toThrow(
          'not signed in',
        );
      });

      it.each([
        ['accountProxy', { accountProxyRouted: true, aiCreditsRouted: false }],
        ['modelGateway', { modelGatewayRouted: true, aiCreditsRouted: true }],
      ] as const)(
        'CAN-9907: leases %s as a real build does, never the stand-in',
        async (route, leased) => {
          const issuer = createDaemonTurnCredentialIssuer(
            deps({
              testProfile,
              servesBilling: () => true,
              routing: () =>
                Promise.resolve({
                  accountProxyRouted: route === 'accountProxy',
                  modelGatewayRouted: route === 'modelGateway',
                }),
              leaseRoute: () =>
                Promise.resolve({
                  envOverride: { ...BROKER_ENV },
                  ...leased,
                  ...(route === 'modelGateway' && { sdkModel: 'gw' }),
                  release: () => undefined,
                }),
            }),
          );
          const { result } = await issuer.answer(
            attest({ ...BINDING, route }),
            signal(),
          );
          expect(result).toMatchObject({
            attestation: {
              profile: 'default',
              lease: { envOverride: BROKER_ENV },
            },
          });
          await expect(issuer.answer(attest(), signal())).rejects.toThrow(
            /different billing route/,
          );
        },
      );
    });

    describe('billed routes for the chat and its owner (CAN-6997)', () => {
      const ORG = 'org:0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f';
      const ORG_OWNER = {
        kind: 'organization' as const,
        organizationId: '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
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

      it("routes and leases an AI Credits turn for the chat's own routing and owner, naming the leased route", async () => {
        let reads = true;
        const routing = jest.fn(() =>
          Promise.resolve({
            accountProxyRouted: false,
            modelGatewayRouted: false,
          }),
        );
        const leaseRoute = jest.fn((): Promise<TurnCredentialRouteLease> =>
          Promise.resolve({
            envOverride: { ...BROKER_ENV },
            sdkModel: 'gw-claude-credits',
            aiCreditsRouted: true,
            release: () => undefined,
          }),
        );
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            routing,
            leaseRoute,
            servesBilling: () => reads,
            claudeRouting: () => Promise.resolve(NATIVE_FACTS),
          }),
        );
        const binding = { ...BINDING, route: 'aiCredits' as const };
        const { result } = await issuer.answer(
          { ...attest(binding), chatRouting: CHAT_ROUTING },
          signal(),
        );
        const chat = {
          chatRouting: CHAT_ROUTING,
          workOwner: { kind: 'personal' },
        };
        expect(routing).toHaveBeenCalledWith(
          binding,
          'claude-native',
          expect.any(AbortSignal),
          chat,
        );
        expect(leaseRoute).toHaveBeenCalledWith(
          binding,
          'claude-native',
          expect.any(AbortSignal),
          chat,
        );
        expect(result).toMatchObject({
          status: 'turnCredential.attested',
          attestation: {
            binding,
            lease: { envOverride: BROKER_ENV, sdkModel: 'gw-claude-credits' },
            claudeRouting: {
              ...NATIVE_FACTS,
              route: 'ai_credits',
              quota: 'clear',
              userCredential: false,
            },
          },
        });
        reads = false;
        const older = await issuer.answer(attest(binding), signal());
        if (older.result.status !== 'turnCredential.attested')
          throw new Error('Not attested.');
        expect(older.result.attestation).not.toHaveProperty('claudeRouting');
        expect(older.result.attestation.lease).not.toHaveProperty('sdkModel');
      });

      it('leases an organization gateway route in the broker shape, for that organization', async () => {
        const workOwner = jest.fn(() => Promise.resolve(ownedBy(ORG_OWNER)));
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            workOwner,
            routing: () =>
              Promise.resolve({
                accountProxyRouted: false,
                modelGatewayRouted: true,
              }),
            leaseRoute: () =>
              Promise.resolve({
                envOverride: { ...BROKER_ENV },
                aiCreditsRouted: true,
                modelGatewayRouted: true,
                release: () => undefined,
              }),
          }),
        );
        const binding = { ...BINDING, route: 'modelGateway' as const };
        const { result } = await issuer.answer(
          { ...attest(binding), executionContext: ORG },
          signal(),
        );
        expect(workOwner).toHaveBeenCalledWith(BINDING.scope, ORG);
        expect(result.status).toBe('turnCredential.attested');
      });

      it.each([
        ['as Personal', { kind: 'personal' as const }],
        [
          'for another organization',
          {
            kind: 'organization' as const,
            organizationId: '11111111-2222-4333-8444-555555555555',
          },
        ],
        ['when unreadable', undefined],
      ])(
        'refuses an organization chat main resolves %s, and leases nothing',
        async (_name, owner) => {
          const leaseRoute = jest.fn();
          const issuer = createDaemonTurnCredentialIssuer(
            deps({
              workOwner: () => Promise.resolve(ownedBy(owner)),
              routing: () =>
                Promise.resolve({
                  accountProxyRouted: false,
                  modelGatewayRouted: false,
                }),
              leaseRoute,
            }),
          );
          await expect(
            issuer.answer(
              {
                ...attest({ ...BINDING, route: 'aiCredits' }),
                executionContext: ORG,
              },
              signal(),
            ),
          ).rejects.toThrow(/cannot bill this organization/);
          expect(leaseRoute).not.toHaveBeenCalled();
          expect(issuer.size()).toBe(0);
        },
      );

      it("bills an interactive chat for the owner main's own session binds, an organization included", async () => {
        const routing = jest.fn(() =>
          Promise.resolve({
            accountProxyRouted: false,
            modelGatewayRouted: false,
          }),
        );
        const workOwner = jest.fn(() => Promise.resolve(ownedBy(ORG_OWNER)));
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            workOwner,
            routing,
            leaseRoute: () =>
              Promise.resolve({
                envOverride: { ...BROKER_ENV },
                aiCreditsRouted: true,
                accountProxyRouted: false,
                release: () => undefined,
              }),
          }),
        );
        const binding = { ...BINDING, route: 'aiCredits' as const };
        const { result } = await issuer.answer(attest(binding), signal());
        expect(result.status).toBe('turnCredential.attested');
        expect(workOwner).toHaveBeenCalledWith(BINDING.scope, undefined);
        expect(routing).toHaveBeenCalledWith(
          binding,
          'claude-native',
          expect.any(AbortSignal),
          { workOwner: ORG_OWNER },
        );
        const native = createDaemonTurnCredentialIssuer(deps({ workOwner }));
        await expect(native.answer(attest(), signal())).resolves.toMatchObject({
          result: { status: 'turnCredential.attested' },
        });
      });

      it('attests a "My subscription" chat native with no lease, and tells its routing why (r4 C1)', async () => {
        const routing = jest.fn(() => Promise.resolve(null));
        const leaseRoute = jest.fn();
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            routing,
            leaseRoute,
            claudeRouting: () => Promise.resolve(NATIVE_FACTS),
          }),
        );
        const { result } = await issuer.answer(
          {
            ...attest(),
            chatRouting: CHAT_ROUTING,
            subscriptionBillingOverride: true,
          },
          signal(),
        );
        expect(routing).toHaveBeenCalledWith(
          BINDING,
          'claude-native',
          expect.any(AbortSignal),
          {
            chatRouting: CHAT_ROUTING,
            subscriptionBillingOverride: true,
            workOwner: { kind: 'personal' },
          },
        );
        expect(result).toMatchObject({
          status: 'turnCredential.attested',
          attestation: { binding: BINDING, claudeRouting: NATIVE_FACTS },
        });
        if (result.status !== 'turnCredential.attested') return;
        expect(result.attestation).not.toHaveProperty('lease');
        expect(leaseRoute).not.toHaveBeenCalled();
      });

      it.each([
        ['aiCredits', false, 'native', /different billing route/],
        ['accountProxy', true, 'native', /different billing route/],
        ['aiCredits', false, 'aiCredits', /set to the subscription/],
      ] as const)(
        'refuses and leases nothing when main routes a "My subscription" chat through %s (proxy: %s) and the daemon asked for %s',
        async (_main, accountProxyRouted, route, reason) => {
          const leaseRoute = jest.fn();
          const issuer = createDaemonTurnCredentialIssuer(
            deps({
              routing: () =>
                Promise.resolve({
                  accountProxyRouted,
                  modelGatewayRouted: false,
                }),
              leaseRoute,
            }),
          );
          await expect(
            issuer.answer(
              {
                ...attest({ ...BINDING, route }),
                subscriptionBillingOverride: true,
              },
              signal(),
            ),
          ).rejects.toThrow(reason);
          expect(leaseRoute).not.toHaveBeenCalled();
          expect(issuer.size()).toBe(0);
        },
      );

      it('leases the account proxy for a "My subscription" chat, as main\'s own session runs on it', async () => {
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            routing: () =>
              Promise.resolve({
                accountProxyRouted: true,
                modelGatewayRouted: false,
              }),
          }),
        );
        const route = { ...BINDING, route: 'accountProxy' as const };
        await expect(
          issuer.answer(
            { ...attest(route), subscriptionBillingOverride: true },
            signal(),
          ),
        ).resolves.toMatchObject({
          result: { attestation: { binding: route, lease: {} } },
        });
      });

      describe('the lease of a session that outlives its turn', () => {
        const attemptOf = (
          attemptRef: string,
          scope = BINDING.scope,
        ): typeof BINDING => ({
          ...BINDING,
          attemptRef,
          scope,
          route: 'aiCredits',
        });
        type Billed = ReturnType<typeof deps> & {
          payer: string | undefined;
          readonly gone: string[];
        };
        const billed = (
          overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
        ): Billed => {
          let routes = 0;
          const gone: string[] = [];
          const own: Billed = Object.assign(
            deps({
              servesBilling: () => true,
              routing: () =>
                Promise.resolve({
                  accountProxyRouted: false,
                  modelGatewayRouted: false,
                }),
              leaseRoute: () => {
                routes += 1;
                const address = `http://127.0.0.1:41234/codex-gateway/${String(routes).padStart(48, '0')}`;
                return Promise.resolve({
                  envOverride: {
                    ...BROKER_ENV,
                    ANTHROPIC_BASE_URL: address,
                  },
                  aiCreditsRouted: true,
                  ...(own.payer !== undefined && { payer: own.payer }),
                  release: () => {
                    gone.push(address);
                  },
                });
              },
              ...overrides,
            }),
            { payer: 'payer-1', gone },
          );
          return own;
        };
        const leased = async (
          issuer: ReturnType<typeof createDaemonTurnCredentialIssuer>,
          binding: typeof BINDING,
        ): Promise<{ id: string; leaseId: string; address: string }> => {
          const { result } = await issuer.answer(attest(binding), signal());
          if (
            result.status !== 'turnCredential.attested' ||
            !result.attestation.lease
          )
            throw new Error('Nothing was leased.');
          const { attestationId, lease } = result.attestation;
          return {
            id: attestationId,
            leaseId: lease.leaseId,
            address: lease.envOverride?.ANTHROPIC_BASE_URL ?? '',
          };
        };
        const release = (
          issuer: ReturnType<typeof createDaemonTurnCredentialIssuer>,
          attestationId: string,
          keepLease = false,
        ): Promise<unknown> =>
          issuer.answer(
            {
              kind: 'owner.turnCredential.release',
              attestationId,
              ...(keepLease && { keepLease: true as const }),
            },
            signal(),
          );

        it('gives the next turn of the chat the lease its session holds while the same payer pays, and ends it with its last holder', async () => {
          const main = billed();
          const issuer = createDaemonTurnCredentialIssuer(main);
          const first = await leased(issuer, attemptOf('attempt-1'));
          await release(issuer, first.id, true);
          expect(main.gone).toEqual([]);
          const second = await leased(issuer, attemptOf('attempt-2'));
          expect([second.leaseId, second.address]).toEqual([
            first.leaseId,
            first.address,
          ]);
          expect(main.gone).toHaveLength(1);
          expect(main.gone).not.toContain(first.address);
          await release(issuer, second.id);
          expect(main.gone).not.toContain(first.address);
          await release(issuer, first.id);
          await release(issuer, first.id);
          expect(main.gone.filter((each) => each === first.address)).toEqual([
            first.address,
          ]);
          expect(issuer.size()).toBe(0);
        });

        it.each([
          ['another payer', 'payer-2', BINDING.scope],
          ['a payer main cannot name', undefined, BINDING.scope],
          [
            'another chat',
            'payer-1',
            { ...BINDING.scope, chatId: 'another-chat' },
          ],
        ])('gives %s a lease of its own', async (_name, payer, scope) => {
          const main = billed();
          const issuer = createDaemonTurnCredentialIssuer(main);
          const first = await leased(issuer, attemptOf('attempt-1'));
          await release(issuer, first.id, true);
          main.payer = payer;
          const second = await leased(issuer, attemptOf('attempt-2', scope));
          expect(second.leaseId).not.toBe(first.leaseId);
          expect(second.address).not.toBe(first.address);
          expect(main.gone).toEqual([]);
        });

        it('counts the turn as over once the daemon says so, though its lease goes on', async () => {
          const over = jest.fn();
          const main = billed({ holdTurn: () => Promise.resolve(over) });
          const issuer = createDaemonTurnCredentialIssuer(main);
          const { id } = await leased(issuer, attemptOf('attempt-1'));
          expect(over).not.toHaveBeenCalled();
          await release(issuer, id, true);
          expect(over).toHaveBeenCalled();
          expect(main.gone).toEqual([]);
        });
      });

      describe('a delegate is paid for by the account of its turn (CAN-9909)', () => {
        type Leased = 'accountProxy' | 'modelGateway' | 'aiCredits';
        const PROVIDERS = {
          accountProxy: 'canopy_account_proxy',
          modelGateway: 'canopy_org_gateway',
          aiCredits: 'canopy_ai_credits',
        } as const;
        const paying = (
          route: Leased,
        ): ReturnType<typeof deps> & { account: string | undefined } => {
          const own: ReturnType<typeof paying> = Object.assign(
            deps({
              servesBilling: () => true,
              routing: () =>
                Promise.resolve({
                  accountProxyRouted: route === 'accountProxy',
                  modelGatewayRouted: route === 'modelGateway',
                }),
              leaseRoute: ({ provider }, model) =>
                Promise.resolve({
                  ...(provider === 'claude'
                    ? { envOverride: { ...BROKER_ENV } }
                    : {
                        codexConfig: {
                          model_provider: PROVIDERS[route],
                          ...(route !== 'accountProxy' && { model }),
                          model_providers: {
                            [PROVIDERS[route]]: {
                              name: 'Billed',
                              base_url: BROKER_ENV.ANTHROPIC_BASE_URL,
                              wire_api: 'responses',
                              requires_openai_auth: false,
                            },
                          },
                        },
                      }),
                  sdkModel: model,
                  aiCreditsRouted: route !== 'accountProxy',
                  ...(route === 'accountProxy' && { accountProxyRouted: true }),
                  ...(route === 'modelGateway' && { modelGatewayRouted: true }),
                  payer: `${String(own.account)}:${String(model)}`,
                  ...(own.account !== undefined && {
                    payerIdentity: own.account,
                  }),
                  release: () => {
                    own.releases += 1;
                  },
                }),
            }),
            { account: 'account-a' },
          );
          return own;
        };
        const ask = async (
          issuer: ReturnType<typeof createDaemonTurnCredentialIssuer>,
          binding: Partial<typeof BINDING>,
          model = 'claude-native',
        ): Promise<string> => {
          const { result } = await issuer.answer(
            attest({ ...BINDING, ...binding }, model),
            signal(),
          );
          if (result.status !== 'turnCredential.attested')
            throw new Error('Nobody vouched for it.');
          expect(JSON.stringify(result)).not.toContain('account-a');
          return result.attestation.attestationId;
        };
        const delegate = (run: string): string => delegateAttemptRef(run, 1);
        const REFUSED = /would not be paid for as its turn is/;

        it.each(['accountProxy', 'modelGateway', 'aiCredits'] as const)(
          'on %s: another model and another provider go on, another account is refused and its lease given back',
          async (route) => {
            const main = paying(route);
            const issuer = createDaemonTurnCredentialIssuer(main);
            await ask(issuer, { route });
            await ask(
              issuer,
              { route, attemptRef: delegate('one') },
              'claude-other',
            );
            await ask(
              issuer,
              { route, attemptRef: delegate('two'), provider: 'codex' },
              'gpt-5',
            );
            expect(issuer.size()).toBe(3);
            const before = main.releases;
            for (const account of ['account-b', undefined]) {
              main.account = account;
              await expect(
                ask(issuer, { route, attemptRef: delegate('three') }),
              ).rejects.toThrow(REFUSED);
            }
            expect(main.releases).toBe(before + 2);
            expect(issuer.size()).toBe(3);
          },
        );

        it('is refused when the payer of its turn is unknown, or no turn of its chat runs', async () => {
          const route = 'accountProxy' as const;
          const main = paying(route);
          const issuer = createDaemonTurnCredentialIssuer(main);
          const child = { route, attemptRef: delegate('one') };
          await expect(ask(issuer, child)).rejects.toThrow(REFUSED);
          await ask(issuer, {
            route,
            attemptRef: 'elsewhere',
            scope: { ...BINDING.scope, chatId: 'another-chat' },
          });
          await expect(ask(issuer, child)).rejects.toThrow(REFUSED);
          main.account = undefined;
          await ask(issuer, { route });
          main.account = 'account-a';
          await expect(ask(issuer, child)).rejects.toThrow(REFUSED);
        });

        it('follows the turn that runs now, not an earlier one whose session is kept', async () => {
          const route = 'aiCredits' as const;
          const main = paying(route);
          const issuer = createDaemonTurnCredentialIssuer(main);
          const first = await ask(issuer, { route });
          await issuer.answer(
            {
              kind: 'owner.turnCredential.release',
              attestationId: first,
              keepLease: true,
            },
            signal(),
          );
          const child = { route, attemptRef: delegate('one') };
          await expect(ask(issuer, child)).rejects.toThrow(REFUSED);
          main.account = 'account-b';
          await ask(issuer, { route, attemptRef: 'attempt-2' });
          await ask(issuer, child);
          main.account = 'account-a';
          await expect(
            ask(issuer, { route, attemptRef: delegate('two') }),
          ).rejects.toThrow(REFUSED);
        });
      });

      it('keeps the proxy window with its model when two Codex turns share a lease', async () => {
        const codexConfig = {
          model_provider: 'canopy_account_proxy',
          model_providers: {
            canopy_account_proxy: {
              name: 'Account proxy',
              base_url: BROKER_ENV.ANTHROPIC_BASE_URL,
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        };
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            servesBilling: () => true,
            routing: () =>
              Promise.resolve({
                accountProxyRouted: true,
                modelGatewayRouted: false,
              }),
            leaseRoute: () =>
              Promise.resolve({
                codexConfig,
                accountProxyRouted: true,
                accountProxyConnectionId: 'conn-1',
                aiCreditsRouted: false,
                payer: 'same',
                release: (): void => undefined,
              }),
            codexProxyWindow: (model, connection) => {
              expect(connection).toBe('conn-1');
              return Promise.resolve(model === 'one' ? 600_000 : 400_000);
            },
          }),
        );
        const ask = async (
          model: string,
          maxTokens: number,
        ): Promise<string> => {
          const { result } = await issuer.answer(
            attest(
              {
                ...BINDING,
                attemptRef: model,
                provider: 'codex',
                route: 'accountProxy',
              },
              model,
            ),
            signal(),
          );
          if (
            result.status !== 'turnCredential.attested' ||
            !result.attestation.lease
          )
            throw new Error('Missing lease');
          expect(result.attestation.lease).toMatchObject({
            codexConfig,
            codexProxyWindow: { model, maxTokens },
          });
          return result.attestation.lease.leaseId;
        };
        const first = await ask('one', 600_000);
        await expect(ask('two', 400_000)).resolves.toBe(first);
        issuer.releaseAll();
      });

      it('leases a Codex turn its own provider block, for a daemon that serves billing', async () => {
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
        const issuer = createDaemonTurnCredentialIssuer(
          deps({
            servesBilling: () => true,
            routing: () =>
              Promise.resolve({
                accountProxyRouted: false,
                modelGatewayRouted: false,
              }),
            leaseRoute: () =>
              Promise.resolve({
                codexConfig,
                sdkModel: 'openai/gpt-5',
                aiCreditsRouted: true,
                release: () => undefined,
              }),
          }),
        );
        const { result } = await issuer.answer(
          attest(
            { ...BINDING, provider: 'codex', route: 'aiCredits' },
            'gpt-5',
          ),
          signal(),
        );
        expect(result).toMatchObject({
          status: 'turnCredential.attested',
          attestation: { lease: { codexConfig, sdkModel: 'openai/gpt-5' } },
        });
        expect(JSON.stringify(result)).not.toMatch(/sk-|bearer|oauth/i);
      });

      it('refuses when main cannot read the chat session owner', async () => {
        const issuer = createDaemonTurnCredentialIssuer(
          deps({ workOwner: () => Promise.resolve(ownedBy(undefined)) }),
        );
        await expect(issuer.answer(attest(), signal())).rejects.toThrow(
          /cannot bill this organization/,
        );
      });

      it("binds the chat's owner as main's session start does: its capture, or a background run's context", async () => {
        const commit = jest.fn(() => true);
        const prepareSessionWorkOwner = jest.fn(() => ({
          owner: Promise.resolve(ORG_OWNER),
          commit,
        }));
        const owners = { prepareSessionWorkOwner };
        const session = {
          projectId: BINDING.scope.workspaceId,
          worktreeId: BINDING.scope.worktreeId,
          chatId: BINDING.scope.chatId,
        };
        const { owner, commit: bind } = await chatTurnWorkOwner(
          BINDING.scope,
          undefined,
          owners,
        );
        expect(owner).toEqual(ORG_OWNER);
        expect(prepareSessionWorkOwner).toHaveBeenLastCalledWith(session);
        expect(commit).not.toHaveBeenCalled();
        expect(bind()).toBe(true);
        expect(commit).toHaveBeenCalledTimes(1);
        await chatTurnWorkOwner(BINDING.scope, ORG, owners);
        expect(prepareSessionWorkOwner).toHaveBeenLastCalledWith({
          ...session,
          executionContext: ORG,
        });
      });
    });

    describe('a turn that must stay on one account proxy connection (CAN-3166)', () => {
      const PINNED = { ...BINDING, route: 'accountProxy' as const };
      const asks = (
        requiredAccountProxyConnectionId = 'conn-1',
        binding: WorkerAgentTurnCredentialBinding = PINNED,
      ): Attest => ({ ...attest(binding), requiredAccountProxyConnectionId });
      const proxied = (
        overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
      ): ReturnType<typeof deps> =>
        deps({
          routing: () =>
            Promise.resolve({
              accountProxyRouted: true,
              modelGatewayRouted: false,
            }),
          pinnedRefusal: () => Promise.resolve(undefined),
          ...overrides,
        });
      const leasing = (
        accountProxyConnectionId: string | undefined,
        release: () => void = () => undefined,
      ): Pick<DaemonTurnCredentialIssuerDeps, 'leaseRoute'> => ({
        leaseRoute: jest.fn(() =>
          Promise.resolve({
            envOverride: { ...BROKER_ENV },
            aiCreditsRouted: false,
            accountProxyRouted: true,
            payer: 'account-proxy:conn-1',
            ...(accountProxyConnectionId !== undefined && {
              accountProxyConnectionId,
            }),
            release,
          }),
        ),
      });

      it('leases that connection and names it, also on a lease an ordinary turn of the chat holds', async () => {
        const lease = leasing('conn-1');
        const issuer = createDaemonTurnCredentialIssuer(proxied(lease));
        const ordinary = await issuer.answer(attest(PINNED), signal());
        expect(JSON.stringify(ordinary.result)).not.toContain('conn-1');
        const { result } = await issuer.answer(
          asks('conn-1', { ...PINNED, attemptRef: 'attempt-2' }),
          signal(),
        );
        expect(result).toMatchObject({
          attestation: { lease: { accountProxyConnectionId: 'conn-1' } },
        });
        expect(lease.leaseRoute).toHaveBeenLastCalledWith(
          expect.objectContaining({ route: 'accountProxy' }),
          'claude-native',
          expect.anything(),
          expect.objectContaining({
            requiredAccountProxyConnectionId: 'conn-1',
          }),
        );
      });

      it.each([['conn-2'], [undefined]])(
        'gives back a route on %s and refuses the turn',
        async (named) => {
          const release = jest.fn();
          const issuer = createDaemonTurnCredentialIssuer(
            proxied(leasing(named, release)),
          );
          const error: unknown = await issuer
            .answer(asks(), signal())
            .catch((thrown: unknown) => thrown);
          expect(turnCredentialRefusalReason(error)).toBe(
            'billing_pinned_connection_unavailable',
          );
          expect(release).toHaveBeenCalledTimes(1);
          expect(issuer.size()).toBe(0);
        },
      );

      it('leases nothing when the resume check refuses, or for another agent', async () => {
        const lease = leasing('conn-1');
        const codex = { ...PINNED, provider: 'codex' as const };
        for (const [pinnedRefusal, request, reason] of [
          [
            'billing_pinned_connection_own_login',
            asks(),
            'billing_pinned_connection_own_login',
          ],
          [
            undefined,
            asks('conn-1', codex),
            'billing_pinned_connection_unserved',
          ],
        ] as const) {
          const error: unknown = await createDaemonTurnCredentialIssuer(
            proxied({
              ...lease,
              servesBilling: () => true,
              pinnedRefusal: () => Promise.resolve(pinnedRefusal),
            }),
          )
            .answer(request, signal())
            .catch((thrown: unknown) => thrown);
          expect(turnCredentialRefusalReason(error)).toBe(reason);
        }
        expect(lease.leaseRoute).not.toHaveBeenCalled();
      });

      it('asks the route lookup for that connection, and says which one it got', async () => {
        const resolveHelperInvocation = jest.fn(() =>
          Promise.resolve({
            harness: 'claude',
            providerType: 'claude',
            source: 'anthropic',
            aiCreditsRouted: false,
            accountProxyRouted: true,
            accountProxyConnectionId: 'conn-1',
            envOverride: { ...BROKER_ENV },
            dispose: jest.fn(),
          }),
        );
        await expect(
          leaseChatTurnRoute(
            PINNED,
            'claude-native',
            {
              workOwner: { kind: 'personal' },
              requiredAccountProxyConnectionId: 'conn-1',
            },
            signal(),
            undefined,
            { resolveHelperInvocation: resolveHelperInvocation as never },
          ),
        ).resolves.toMatchObject({ accountProxyConnectionId: 'conn-1' });
        expect(resolveHelperInvocation).toHaveBeenCalledWith(
          'claude-native',
          undefined,
          expect.objectContaining({
            requiredAccountProxyConnectionId: 'conn-1',
          }),
        );
      });
    });

    describe("the chat turn's route lease honours what the chat picked (CAN-6997)", () => {
      const CHAT_ROUTING = {
        active: true,
        scope: 'persistent' as const,
        activatedAt: 1,
        modelId: 'claude-credits',
      };
      const invocation = (
        dispose: () => void = jest.fn(),
      ): Record<string, unknown> & { dispose: () => void } => ({
        harness: 'claude' as const,
        providerType: 'claude' as const,
        source: 'anthropic',
        aiCreditsRouted: true,
        sdkModel: 'gw-claude-credits',
        envOverride: { ...BROKER_ENV },
        dispose,
      });

      it("resolves with the chat's routing state and owner, the person's model, and holds the route", async () => {
        const resolveHelperInvocation = jest.fn(() =>
          Promise.resolve(invocation()),
        );
        const controller = new AbortController();
        const lease = await leaseChatTurnRoute(
          { ...BINDING, route: 'aiCredits' },
          'claude-credits',
          { chatRouting: CHAT_ROUTING, workOwner: { kind: 'personal' } },
          controller.signal,
          'ws-1/wt-1/chat-1',
          { resolveHelperInvocation: resolveHelperInvocation as never },
        );
        expect(resolveHelperInvocation).toHaveBeenCalledWith(
          'claude-credits',
          CHAT_ROUTING,
          expect.objectContaining({
            workspaceId: BINDING.scope.workspaceId,
            workOwner: { kind: 'personal' },
            preserveModelSelection: true,
            retainRoutesUntilDisposed: true,
            retainGatewayRoutes: true,
            accountProxyParentSessionId: 'ws-1/wt-1/chat-1',
            accountProxyChatSessionId: buildChatSessionKey(
              BINDING.scope.workspaceId,
              BINDING.scope.worktreeId,
              BINDING.scope.chatId,
            ),
          }),
        );
        expect(resolveHelperInvocation).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          expect.not.objectContaining({
            subscriptionBillingOverride: expect.anything() as unknown,
          }),
        );
        expect(lease).toMatchObject({
          aiCreditsRouted: true,
          sdkModel: 'gw-claude-credits',
          envOverride: BROKER_ENV,
        });
        expect(lease).not.toHaveProperty('payerIdentity');
      });

      it('names the account itself beside that, whatever the model (CAN-9909)', async () => {
        const accountOn = async (sdkModel: string): Promise<unknown> =>
          (
            await leaseChatTurnRoute(
              { ...BINDING, route: 'aiCredits' },
              'claude-credits',
              { workOwner: { kind: 'personal' } },
              signal(),
              undefined,
              {
                resolveHelperInvocation: (() =>
                  Promise.resolve({
                    ...invocation(),
                    sdkModel,
                    payerIdentity: 'credits:acct-1',
                  })) as never,
              },
            )
          ).payerIdentity;
        await expect(accountOn('gw-claude-credits')).resolves.toBe(
          'credits:acct-1',
        );
        await expect(accountOn('gw-other')).resolves.toBe('credits:acct-1');
      });

      it('names who pays by everything but the address of the route', async () => {
        const payerOf = async (
          invoked: Record<string, unknown>,
          {
            route = 'aiCredits',
            owner,
            chosenBy,
            settings = 'account-proxy:conn-1:on:keep',
          }: {
            route?: 'aiCredits';
            owner?: TurnWorkOwner['owner'];
            chosenBy?: string;
            settings?: string;
          } = {},
        ): Promise<string | undefined> =>
          (
            await leaseChatTurnRoute(
              { ...BINDING, route },
              'claude-credits',
              { workOwner: owner ?? { kind: 'personal' } },
              signal(),
              chosenBy,
              {
                resolveHelperInvocation: (() =>
                  Promise.resolve({
                    ...invocation(),
                    payerIdentity: 'credits:acct-1',
                    ...invoked,
                  })) as never,
                proxySettings: () => settings,
              },
            )
          ).payer;
        const moved = {
          envOverride: {
            ...BROKER_ENV,
            ANTHROPIC_BASE_URL: `http://127.0.0.1:41999/codex-gateway/${'9'.repeat(48)}`,
          },
        };
        const same = await payerOf({});
        expect(same).toMatch(/^[0-9a-f]{64}$/);
        expect(await payerOf(moved)).toBe(same);
        expect(await payerOf({ payerIdentity: undefined })).toBeUndefined();
        const proxy = {
          accountProxyRouted: true,
          aiCreditsRouted: false,
          payerIdentity: 'account-proxy:conn-1',
        };
        const proxied = await payerOf(proxy);
        expect(await payerOf({ ...proxy, sdkModel: 'claude-other' })).toBe(
          proxied,
        );
        const others = [
          same,
          proxied,
          await payerOf({ payerIdentity: 'credits:acct-2' }),
          await payerOf({ sdkModel: 'gw-other' }),
          await payerOf(
            {},
            {
              owner: {
                kind: 'organization',
                organizationId: '0b5e1a52-6f0f-4f7e-9d2a-3c1b2a4d5e6f',
              },
            },
          ),
          await payerOf(proxy, { chosenBy: 'ws-1/wt-1/chat-1' }),
          await payerOf(proxy, { settings: 'account-proxy:conn-1:on:spread' }),
        ];
        expect(new Set(others).size).toBe(others.length);
      });

      it('keeps the route when the attest request ends after resolving, and drops one resolved after a cancel', async () => {
        const kept = jest.fn();
        const controller = new AbortController();
        await leaseChatTurnRoute(
          { ...BINDING, route: 'aiCredits' },
          'claude-credits',
          { workOwner: { kind: 'personal' } },
          controller.signal,
          undefined,
          {
            resolveHelperInvocation: ((
              _m: unknown,
              _r: unknown,
              o: {
                signal: AbortSignal;
              },
            ) => {
              const held = invocation(kept);
              o.signal.addEventListener('abort', held.dispose);
              return Promise.resolve(held);
            }) as never,
          },
        );
        controller.abort();
        expect(kept).not.toHaveBeenCalled();

        const dropped = jest.fn();
        const cancelled = new AbortController();
        await expect(
          leaseChatTurnRoute(
            { ...BINDING, route: 'aiCredits' },
            'claude-credits',
            { workOwner: { kind: 'personal' } },
            cancelled.signal,
            undefined,
            {
              resolveHelperInvocation: (() => {
                cancelled.abort();
                return Promise.resolve(invocation(dropped));
              }) as never,
            },
          ),
        ).rejects.toThrow(/cancelled/);
        expect(dropped).toHaveBeenCalledTimes(1);
      });

      it('resolves an organization gateway lease with the chat\'s "My subscription" choice', async () => {
        const resolveHelperInvocation = jest.fn(() =>
          Promise.resolve(invocation()),
        );
        await leaseChatTurnRoute(
          { ...BINDING, route: 'modelGateway' },
          'claude-org',
          {
            subscriptionBillingOverride: true,
            workOwner: { kind: 'personal' },
          },
          signal(),
          undefined,
          { resolveHelperInvocation: resolveHelperInvocation as never },
        );
        expect(resolveHelperInvocation).toHaveBeenCalledWith(
          'claude-org',
          undefined,
          expect.objectContaining({ subscriptionBillingOverride: true }),
        );
        expect(resolveHelperInvocation).toHaveBeenLastCalledWith(
          expect.anything(),
          undefined,
          expect.not.objectContaining({
            accountProxyParentSessionId: expect.anything() as unknown,
          }),
        );
      });

      it("sends the daemon a fixed message, never the resolver's own text", async () => {
        const failure = new Error('acct-secret@example.com has no balance');
        const error: unknown = await leaseChatTurnRoute(
          { ...BINDING, route: 'aiCredits' },
          'claude-credits',
          { workOwner: { kind: 'personal' } },
          signal(),
          undefined,
          {
            resolveHelperInvocation: () => Promise.reject(failure),
          },
        ).catch((thrown: unknown) => thrown);
        expect(error).toMatchObject({
          message: 'The desktop could not lease a route for this turn.',
          cause: failure,
        });
      });

      it('refuses a route that runs on another provider, and releases it', async () => {
        const dispose = jest.fn();
        await expect(
          leaseChatTurnRoute(
            { ...BINDING, route: 'aiCredits' },
            'gpt-credits',
            { workOwner: { kind: 'personal' } },
            signal(),
            undefined,
            {
              resolveHelperInvocation: (() =>
                Promise.resolve({
                  ...invocation(dispose),
                  harness: 'codex',
                })) as never,
            },
          ),
        ).rejects.toThrow(/another provider/);
        expect(dispose).toHaveBeenCalledTimes(1);
      });
    });

    describe('a billed route is held for the turn, not for 30 minutes (CAN-6997 r4 m1)', () => {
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
        return {
          harness,
          resolve: helper.resolveHelperInvocation,
          retained,
          released,
          unregistered,
          dispose,
        };
      }

      it.each([
        ['aiCredits', {}],
        ['modelGateway', { modelGatewayRouted: true }],
        ['accountProxy', { accountProxyRouted: true }],
      ] as const)(
        'CAN-9907: a test build leases the %s route itself, and its stand-in still answers the helpers',
        async (route, routed) => {
          const standIn = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4011' };
          const helper = await resolved(
            'claude-opus-5',
            { ...routed, env: { ...BROKER_ENV } },
            true,
            standIn,
          );
          helper.dispose();
          const workOwner = { kind: 'personal' } as const;
          const { attestation } = await createDaemonTurnCredentialIssuer(
            deps({
              servesBilling: () => true,
              routing: () =>
                Promise.resolve({
                  accountProxyRouted: route === 'accountProxy',
                  modelGatewayRouted: route === 'modelGateway',
                }),
              leaseRoute: (binding, model, abort, chat) =>
                leaseChatTurnRoute(
                  binding,
                  model ?? '',
                  chat,
                  abort,
                  undefined,
                  {
                    resolveHelperInvocation: helper.resolve,
                    proxySettings: () => 'on',
                  },
                ),
            }),
          )
            .answer(attest({ ...BINDING, route }, 'claude-opus-5'), signal())
            .then(({ result }) => {
              if (result.status !== 'turnCredential.attested')
                throw new Error(result.status);
              return result;
            });
          expect(attestation).toMatchObject({
            profile: 'default',
            lease: { envOverride: BROKER_ENV },
          });
          await expect(
            helper.resolve('claude-opus-5', undefined, {
              workOwner,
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
        'holds an %s route on %s until the lease is released',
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

      it("leaves a delegate's AI Credits route on its normal expiry", async () => {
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
  describePosix(
    "core-daemon's own answers to the same requests, with no app (CAN-10760)",
    () => {
      const custody = useDaemonCustody();

      it('vouches for a native turn on its own sign-in, with no lease and no credential', async () => {
        const { broker, root } = custody();
        const result = await broker.raise(attest(), signal());
        expect(result.status).toBe('turnCredential.attested');
        if (result.status !== 'turnCredential.attested') return;
        expect(Object.keys(result.attestation).sort()).toEqual([
          'attestationId',
          'binding',
          'profile',
        ]);
        expect(result.attestation).toMatchObject({
          binding: BINDING,
          profile: 'default',
        });
        expect(JSON.stringify(result)).not.toMatch(/sk-|token|oauth/i);
        expect(JSON.stringify(result)).not.toContain(root);
      });

      it.each<
        [
          string,
          Partial<WorkerAgentTurnCredentialBinding>,
          DaemonCustodyOptions,
        ]
      >([
        ['a signed-out login', {}, { status: { authenticated: false } }],
        [
          'a user-supplied key beside the login',
          {},
          { environment: { ANTHROPIC_API_KEY: CUSTODY_KEY_CANARY } },
        ],
        ['the API key route', { route: 'apiKey' }, {}],
        ['the account proxy route', { route: 'accountProxy' }, {}],
        ['the gateway route', { route: 'modelGateway' }, {}],
        ['the AI Credits route', { route: 'aiCredits' }, {}],
        ['a Codex turn', { provider: 'codex' }, {}],
      ])(
        'refuses %s, and puts no credential or path in the answer',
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

      it('takes a release, and holds nothing that a second one could drop', async () => {
        const { broker } = custody();
        const result = await broker.raise(attest(), signal());
        if (result.status !== 'turnCredential.attested')
          throw new Error('Not attested.');
        const { attestationId } = result.attestation;
        for (let i = 0; i < 2; i += 1)
          await expect(
            broker.raise(
              { kind: 'owner.turnCredential.release', attestationId },
              signal(),
            ),
          ).resolves.toEqual({ status: 'turnCredential.released' });
      });
    },
  );
}
