import type {
  WorkerAgentHostActionRequest,
  WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonTurnCredentialIssuer,
  type DaemonTurnCredentialIssuerDeps,
  type TurnCredentialRouteLease,
} from '../daemon-turn-credentials';

/*
 * Electron main's end of native_auth option A (CAN-6995): main vouches for
 * one daemon launch attempt only on its own view of the route, keeps every
 * key, and leases a non-native route as the helper broker's loopback shape
 * for exactly as long as the daemon holds it.
 */

const BINDING: WorkerAgentTurnCredentialBinding = {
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

function deps(
  overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
): DaemonTurnCredentialIssuerDeps & { releases: number } {
  const state = { releases: 0 };
  return Object.assign(state, {
    testProfile: () => Promise.resolve(undefined),
    nativeAuthenticated: () => Promise.resolve(true),
    userSuppliedCredential: () => Promise.resolve(false),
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

/** Registered by a golden host (scripts/golden-suites.mjs counts that file). */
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

    it('refuses when the provider is signed out on the desktop', async () => {
      const issuer = createDaemonTurnCredentialIssuer(
        deps({ nativeAuthenticated: () => Promise.resolve(false) }),
      );
      await expect(issuer.answer(attest(), signal())).rejects.toThrow(
        /not signed in/,
      );
      expect(issuer.size()).toBe(0);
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
      // A second release is a no-op, never a second revoke.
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

    it('vouches through a test-only profile with its mock transport as the lease (condition 5)', async () => {
      const mock = {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:4011',
        ANTHROPIC_AUTH_TOKEN: 'mock',
        ANTHROPIC_API_KEY: 'mock',
      };
      const issuer = createDaemonTurnCredentialIssuer(
        deps({
          testProfile: () => Promise.resolve({ env: mock }),
          // A sandboxed profile is not the user's sign-in; it isn't read.
          nativeAuthenticated: () => Promise.reject(new Error('not read')),
        }),
      );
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
      await expect(
        issuer.answer(attest({ ...BINDING, route: 'aiCredits' }), signal()),
      ).rejects.toThrow(/native route only/);
    });
  });
}
