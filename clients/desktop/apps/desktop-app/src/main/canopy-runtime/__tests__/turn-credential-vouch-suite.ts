import { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  isWorkerAgentHostWithdrawal,
  WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  WorkerAgentHostRequestRespondParamsSchema,
  WorkerAgentHostRequestsItemSchema,
  WorkerAgentHostRequestsParamsSchema,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialBinding,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnRunResult,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonAgentTurnBinding,
  DaemonAgentWorker,
} from '../../../../../core-daemon/src/agent-host-worker';
import {
  createDaemonTurnCredentials,
  type DaemonTurnCredentials,
} from '../../../../../core-daemon/src/chat-turn-credentials';
import {
  createDaemonTurnCredentialIssuer,
  type DaemonTurnCredentialIssuer,
  type DaemonTurnCredentialIssuerDeps,
} from '../daemon-turn-credentials';

/*
 * CAN-6995 native_auth option A, end to end over `worker.agent.hostRequests`
 * (CAN-9907 L0 acceptance goldens for #12932). The daemon's credential side
 * raises its vouch requests on the real host request broker; a main owner
 * built on the real issuer answers them the way Electron main's settle loop
 * does: items and answers pass the wire schemas, an answer the daemon did
 * not apply is forgotten, and a closed subscription releases everything.
 *
 * (a) malformed, extra-field and wrong-version requests and grants are
 *     refused on both sides;
 * (b) fail closed: main down, timeout, refusal, attestation mismatch, a
 *     non-loopback broker and a user API key all leave the launch with no
 *     credential, and nothing stays leased;
 * (c) replay: an attestation answered by a restarted main is released
 *     (methodical I1), and a re-vouch for an attempt whose run is already
 *     bound is refused by the daemon before main is asked (security I2).
 *
 * The two tests marked RED fail on the #12932 WIP at b9a774cf0862: they are
 * the acceptance proof for the I1 and I2 fixes.
 */

const BINDING: WorkerAgentTurnCredentialBinding = {
  attemptRef: 'attempt-vouch-1',
  admissionGeneration: 5,
  scope: { workspaceId: 'ws-v', worktreeId: 'wt-v', chatId: 'chat-v' },
  provider: 'claude',
  route: 'native',
};

const PROXY: WorkerAgentTurnCredentialBinding = {
  ...BINDING,
  route: 'accountProxy',
};

const BROKER_ENV = {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'c'.repeat(48)}`,
  ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
  ANTHROPIC_API_KEY: '',
};

const ATTEMPT = {
  attemptRef: BINDING.attemptRef,
  generation: BINDING.admissionGeneration,
};

const flush = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i += 1)
    await new Promise((resolve) => setImmediate(resolve));
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** What main sees and holds: its view of the route and its live leases. */
interface MainView {
  route: WorkerAgentTurnCredentialRoute;
  signedIn: boolean;
  userKey: boolean;
  baseUrl: string;
  /** Holds every answer until the test lets it go. */
  gate?: Promise<void>;
  readonly leased: string[];
  readonly releasedLeases: string[];
  readonly attests: WorkerAgentTurnCredentialBinding[];
}

function mainView(overrides: Partial<MainView> = {}): MainView {
  return {
    route: 'native',
    signedIn: true,
    userKey: false,
    baseUrl: BROKER_ENV.ANTHROPIC_BASE_URL,
    leased: [],
    releasedLeases: [],
    attests: [],
    ...overrides,
  };
}

function issuerDeps(view: MainView): DaemonTurnCredentialIssuerDeps {
  let next = 0;
  return {
    testProfile: () => Promise.resolve(undefined),
    nativeAuthenticated: () => Promise.resolve(view.signedIn),
    userSuppliedCredential: () => Promise.resolve(view.userKey),
    routing: async (binding) => {
      view.attests.push(binding);
      await view.gate;
      if (view.route === 'accountProxy')
        return { accountProxyRouted: true, modelGatewayRouted: false };
      if (view.route === 'aiCredits')
        return { accountProxyRouted: false, modelGatewayRouted: false };
      return null;
    },
    leaseRoute: () => {
      next += 1;
      const id = `lease-${next}`;
      view.leased.push(id);
      return Promise.resolve({
        envOverride: { ...BROKER_ENV, ANTHROPIC_BASE_URL: view.baseUrl },
        aiCreditsRouted: view.route === 'aiCredits',
        accountProxyRouted: view.route === 'accountProxy',
        release: () => {
          view.releasedLeases.push(id);
        },
      });
    },
  };
}

/** A copy of an attestation with one field removed. */
const without = (
  attestation: WorkerAgentTurnCredentialAttestation,
  key: keyof WorkerAgentTurnCredentialAttestation,
): Record<string, unknown> =>
  Object.fromEntries(Object.entries(attestation).filter(([k]) => k !== key));

const liveLeases = (view: MainView): string[] =>
  view.leased.filter((id) => !view.releasedLeases.includes(id));

interface MainOwner {
  readonly issuer: DaemonTurnCredentialIssuer;
  readonly items: WorkerAgentHostRequestsItem[];
  /** Main's subscription ends (quit, crash or a replaced connection). */
  close(): void;
}

/**
 * Electron main's owner for one subscription: it subscribes on the broker's
 * stream with the open params its revision admits, and settles each item as
 * `electron-daemon-owner.ts` `settle()` does.
 */
async function connectMain(
  broker: AgentHostRequestBroker,
  view: MainView,
  options: {
    readonly revision?: number;
    /** A tampering owner: rewrites the attestation before it crosses. */
    readonly tamper?: (
      attestation: WorkerAgentTurnCredentialAttestation,
    ) => unknown;
  } = {},
): Promise<MainOwner> {
  const issuer = createDaemonTurnCredentialIssuer(issuerDeps(view));
  const items: WorkerAgentHostRequestsItem[] = [];
  const inFlight = new Map<string, AbortController>();
  const revision = options.revision ?? 4;
  const params = WorkerAgentHostRequestsParamsSchema.parse({
    ...(revision >= 2 && { proxyFreeHelperRoutes: true }),
    ...(revision >= 3 && { claudeWorkerToolApprovals: true }),
    ...(revision >= 4 && { turnCredentialAttestations: true }),
  });
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    for (const work of inFlight.values()) work.abort();
    inFlight.clear();
    issuer.releaseAll();
  };

  const settle = async (
    requestId: string,
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
  ): Promise<void> => {
    if (
      request.kind !== 'owner.turnCredential.attest' &&
      request.kind !== 'owner.turnCredential.release'
    )
      return;
    let result: unknown;
    let forget: (() => void) | undefined;
    try {
      const answered = await issuer.answer(request, signal);
      forget = answered.forget;
      result =
        options.tamper && answered.result.status === 'turnCredential.attested'
          ? {
              status: 'turnCredential.attested',
              attestation: options.tamper(answered.result.attestation),
            }
          : answered.result;
    } catch (error) {
      if (signal.aborted) return;
      result = {
        status: 'failure',
        message: error instanceof Error ? error.message : 'Refused.',
      };
    }
    if (signal.aborted) {
      forget?.();
      return;
    }
    // The respond instruction's schema guards what crosses to the daemon.
    const parsed = WorkerAgentHostRequestRespondParamsSchema.safeParse({
      requestId,
      result,
    });
    let outcome: string;
    try {
      if (!parsed.success) throw new Error('Refused by the wire schema.');
      ({ outcome } = broker.respond(requestId, parsed.data.result));
    } catch {
      forget?.();
      try {
        broker.respond(requestId, {
          status: 'failure',
          message: 'The desktop could not vouch for this turn.',
        });
      } catch {
        // Already settled or withdrawn.
      }
      return;
    }
    if (signal.aborted || outcome !== 'applied') forget?.();
  };

  const release = await broker.handlers().streams['worker.agent.hostRequests'](
    params,
    {} as never,
    {
      emit: (item: WorkerAgentHostRequestsItem) => {
        // Main's stream client admits only items the wire schema admits.
        const frame = WorkerAgentHostRequestsItemSchema.parse(item);
        items.push(frame);
        if (isWorkerAgentHostWithdrawal(frame)) {
          inFlight.get(frame.requestId)?.abort();
          inFlight.delete(frame.requestId);
          return 1;
        }
        const work = new AbortController();
        inFlight.set(frame.requestId, work);
        void settle(frame.requestId, frame.request, work.signal).finally(() => {
          if (inFlight.get(frame.requestId) === work)
            inFlight.delete(frame.requestId);
        });
        return 1;
      },
      end: () => end(),
    } as never,
  );
  return {
    issuer,
    items,
    close: () => {
      if (typeof release === 'function') release();
      end();
    },
  };
}

function daemonSide(
  broker: AgentHostRequestBroker,
  options: { attestMs?: number } = {},
): DaemonTurnCredentials {
  return createDaemonTurnCredentials({
    owner: {
      raise: (request, signal, raiseOptions) =>
        broker.raise(request, signal, raiseOptions),
      onOwnerLost: (listener) => broker.onOwnerLost(listener),
    },
    ...(options.attestMs !== undefined && { attestMs: options.attestMs }),
  });
}

/** A worker whose bound run stays live until the test settles it. */
function liveWorker(): {
  readonly worker: DaemonAgentWorker;
  readonly hostBinds: string[];
  settle(): void;
} {
  const hostBinds: string[] = [];
  let finish!: (result: WorkerAgentTurnRunResult) => void;
  const result = new Promise<WorkerAgentTurnRunResult>((resolve) => {
    finish = resolve;
  });
  const worker = {
    bindTurn: (params: WorkerAgentTurnRunParams) => {
      hostBinds.push(params.turnRunId);
      const binding: DaemonAgentTurnBinding = {
        consume: () => Promise.resolve('accepted'),
        revoke: () => {
          finish({
            turnRunId: params.turnRunId,
            eventCount: 0,
            status: 'cancelled',
          });
          return { consumed: true };
        },
        result,
      };
      return Promise.resolve(binding);
    },
  } as unknown as DaemonAgentWorker;
  return {
    worker,
    hostBinds,
    settle: () =>
      finish({
        turnRunId: 'run-v',
        eventCount: 1,
        status: 'completed',
      }),
  };
}

const runParams = (turnRunId = 'run-v'): WorkerAgentTurnRunParams =>
  ({ turnRunId, scope: BINDING.scope }) as unknown as WorkerAgentTurnRunParams;

const noSink = (): Promise<void> => Promise.resolve();

/** The launch has no credential: the host is never reached. */
async function expectLaunchRefused(
  credentials: DaemonTurnCredentials,
): Promise<void> {
  const fake = liveWorker();
  await expect(
    credentials
      .wrap(fake.worker)
      .bindTurn(runParams(), ATTEMPT, new AbortController().signal, noSink),
  ).rejects.toThrow('no credential its owner vouched for');
  expect(fake.hostBinds).toEqual([]);
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(options: { ownerWaitMs?: number; attestMs?: number } = {}): {
  broker: AgentHostRequestBroker;
  credentials: DaemonTurnCredentials;
} {
  const broker = new AgentHostRequestBroker({
    ownerWaitMs: options.ownerWaitMs ?? 50,
  });
  const credentials = daemonSide(broker, options);
  cleanups.push(() => broker.close());
  cleanups.push(() => credentials.close());
  return { broker, credentials };
}

/** Run by a registered golden host (electron-daemon-runtime-client.test.ts). */
export function describeTurnCredentialVouch(): void {
  describe('main <-> daemon per-turn credential vouch (CAN-6995 option A, CAN-9907 L0 goldens)', () => {
    describe('(a) schema: malformed, extra-field and wrong-version vouches are refused on both sides', () => {
      const attestRequest = (
        binding: unknown,
        extra: object = {},
      ): unknown => ({
        requestId: 'req-1',
        deadlineAt: new Date().toISOString(),
        request: { kind: 'owner.turnCredential.attest', binding, ...extra },
      });

      it.each<[string, unknown]>([
        ['an extra binding field', { ...BINDING, model: 'x' }],
        [
          'an extra scope field',
          { ...BINDING, scope: { ...BINDING.scope, orgId: 'o' } },
        ],
        ['a missing chat scope', { ...BINDING, scope: { workspaceId: 'w' } }],
        ['an unknown route', { ...BINDING, route: 'cloudKey' }],
        ['an unknown provider', { ...BINDING, provider: 'gemini' }],
        ['a negative generation', { ...BINDING, admissionGeneration: -1 }],
        ['a fractional generation', { ...BINDING, admissionGeneration: 1.5 }],
        ['an empty attempt', { ...BINDING, attemptRef: '' }],
      ])('main never receives an attest request with %s', (_case, binding) => {
        expect(
          WorkerAgentHostRequestsItemSchema.safeParse(attestRequest(binding))
            .success,
        ).toBe(false);
      });

      it('main never receives an attest request with an extra field, or a release of a non-uuid id', () => {
        expect(
          WorkerAgentHostRequestsItemSchema.safeParse(
            attestRequest(BINDING, { apiKey: 'sk-x' }),
          ).success,
        ).toBe(false);
        expect(
          WorkerAgentHostRequestsItemSchema.safeParse({
            requestId: 'req-1',
            deadlineAt: new Date().toISOString(),
            request: {
              kind: 'owner.turnCredential.release',
              attestationId: 'not-a-uuid',
            },
          }).success,
        ).toBe(false);
        expect(
          WorkerAgentHostRequestsItemSchema.safeParse(attestRequest(BINDING))
            .success,
        ).toBe(true);
      });

      const grant = (
        attestation: Record<string, unknown>,
      ): { success: boolean } =>
        WorkerAgentHostRequestRespondParamsSchema.safeParse({
          requestId: 'req-1',
          result: { status: 'turnCredential.attested', attestation },
        });
      const good = {
        attestationId: '6f1c2b8e-4d4a-4c55-9a43-2f0a5a8f7d10',
        binding: PROXY,
        profile: 'default',
        lease: {
          leaseId: '0b6a3c9e-2a8f-4d1e-8c2f-7e5d9a1b3c4d',
          envOverride: BROKER_ENV,
        },
      };

      it.each<[string, Record<string, unknown>]>([
        ['an extra attestation field', { ...good, token: 'sk-x' }],
        ['a non-uuid attestation id', { ...good, attestationId: 'a-1' }],
        ['an unknown profile', { ...good, profile: 'production' }],
        ['an extra binding field', { ...good, binding: { ...PROXY, x: 1 } }],
        [
          'an extra lease field',
          { ...good, lease: { ...good.lease, key: 'k' } },
        ],
        [
          'a non-uuid lease id',
          { ...good, lease: { ...good.lease, leaseId: 'l' } },
        ],
      ])('the daemon never receives a grant with %s', (_case, attestation) => {
        expect(grant(attestation).success).toBe(false);
      });

      it('admits the well-formed grant those cases differ from', () => {
        expect(grant(good).success).toBe(true);
      });

      it('a wrong-version owner can neither promise attestations nor be asked for one', async () => {
        expect(
          WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS[
            'worker.agent.hostRequests'
          ],
        ).toBe(4);
        for (const value of [false, 'true', 1])
          expect(
            WorkerAgentHostRequestsParamsSchema.safeParse({
              turnCredentialAttestations: value,
            }).success,
          ).toBe(false);
        for (const revision of [1, 2, 3]) {
          const { broker, credentials } = setup();
          const view = mainView();
          const main = await connectMain(broker, view, { revision });
          cleanups.push(() => main.close());
          await expect(credentials.attest(BINDING)).resolves.toEqual({
            ok: false,
            reason: 'owner_refused',
          });
          expect(main.items).toEqual([]);
          expect(view.attests).toEqual([]);
          await expectLaunchRefused(credentials);
        }
      });

      it.each<[string, (a: WorkerAgentTurnCredentialAttestation) => unknown]>([
        [
          'an extra field',
          (a): unknown => ({ ...a, upstreamToken: 'sk-ant-x' }),
        ],
        ['an unknown profile', (a): unknown => ({ ...a, profile: 'admin' })],
        ['no binding', (a): unknown => without(a, 'binding')],
      ])(
        'a grant with %s never reaches the daemon, and main keeps no lease',
        async (_case, tamper) => {
          const { broker, credentials } = setup();
          const view = mainView({ route: 'accountProxy' });
          const main = await connectMain(broker, view, { tamper });
          cleanups.push(() => main.close());
          await expect(credentials.attest(PROXY)).resolves.toEqual({
            ok: false,
            reason: 'owner_refused',
          });
          await flush();
          expect(main.issuer.size()).toBe(0);
          expect(liveLeases(view)).toEqual([]);
          expect(credentials.size()).toBe(0);
          await expectLaunchRefused(credentials);
        },
      );

      it.each<[string, Record<string, unknown>]>([
        ['an extra field', { attestationId: crypto.randomUUID(), x: 1 }],
        ['an unknown profile', { profile: 'admin' }],
        ['no binding', { binding: undefined }],
      ])(
        'the daemon itself refuses a grant with %s that bypassed the wire',
        async (_case, patch) => {
          const credentials = createDaemonTurnCredentials({
            owner: {
              raise: (request: WorkerAgentHostActionRequest) =>
                Promise.resolve(
                  request.kind === 'owner.turnCredential.release'
                    ? { status: 'turnCredential.released' }
                    : ({
                        status: 'turnCredential.attested',
                        attestation: {
                          attestationId: crypto.randomUUID(),
                          binding: BINDING,
                          profile: 'default',
                          ...patch,
                        },
                      } as unknown as WorkerAgentHostResult),
                ),
              onOwnerLost: (): (() => void) => () => undefined,
            },
          });
          cleanups.push(() => credentials.close());
          await expect(credentials.attest(BINDING)).resolves.toEqual({
            ok: false,
            reason: 'binding_mismatch',
          });
          expect(credentials.size()).toBe(0);
          await expectLaunchRefused(credentials);
        },
      );

      it('main refuses to vouch for a binding the wire schema would refuse, and drops its lease', async () => {
        const view = mainView({ route: 'accountProxy' });
        const issuer = createDaemonTurnCredentialIssuer(issuerDeps(view));
        await expect(
          issuer.answer(
            {
              kind: 'owner.turnCredential.attest',
              binding: {
                ...PROXY,
                scope: { ...PROXY.scope, orgId: 'org-x' },
              } as WorkerAgentTurnCredentialBinding,
            },
            new AbortController().signal,
          ),
        ).rejects.toThrow('could not vouch');
        expect(issuer.size()).toBe(0);
        expect(view.leased).toHaveLength(1);
        expect(liveLeases(view)).toEqual([]);
      });
    });

    describe('(b) fail closed: the launch gets no credential and nothing stays leased', () => {
      it('main down: no owner subscribed', async () => {
        const { credentials } = setup({ ownerWaitMs: 20 });
        await expect(credentials.attest(BINDING)).resolves.toEqual({
          ok: false,
          reason: 'owner_unavailable',
        });
        expect(credentials.size()).toBe(0);
        await expectLaunchRefused(credentials);
      });

      it('timeout: main answers after the deadline, and its late lease is released', async () => {
        const { broker, credentials } = setup({ attestMs: 40 });
        let open!: () => void;
        const view = mainView({
          route: 'accountProxy',
          gate: new Promise<void>((resolve) => {
            open = resolve;
          }),
        });
        const main = await connectMain(broker, view);
        cleanups.push(() => main.close());
        await expect(credentials.attest(PROXY)).resolves.toEqual({
          ok: false,
          reason: 'owner_unavailable',
        });
        expect(
          main.items.some((item) => isWorkerAgentHostWithdrawal(item)),
        ).toBe(true);
        open();
        await sleep(10);
        await flush();
        expect(main.issuer.size()).toBe(0);
        expect(liveLeases(view)).toEqual([]);
        await expectLaunchRefused(credentials);
      });

      it.each<[string, Partial<MainView>, WorkerAgentTurnCredentialBinding]>([
        ['main is not signed in', { signedIn: false }, BINDING],
        [
          'main sees another route (attestation mismatch)',
          { route: 'accountProxy' },
          BINDING,
        ],
        ['a user API key, bound as native', { userKey: true }, BINDING],
        [
          'a user API key, bound as apiKey',
          { userKey: true },
          { ...BINDING, route: 'apiKey' },
        ],
        [
          'a non-loopback broker',
          { route: 'accountProxy', baseUrl: 'https://api.anthropic.com/v1' },
          PROXY,
        ],
        [
          'a loopback-looking broker on another host',
          {
            route: 'accountProxy',
            baseUrl: `http://10.0.0.5:41234/codex-gateway/${'c'.repeat(48)}`,
          },
          PROXY,
        ],
        [
          'a loopback broker over https',
          {
            route: 'accountProxy',
            baseUrl: `https://127.0.0.1:41234/codex-gateway/${'c'.repeat(48)}`,
          },
          PROXY,
        ],
      ])('refusal: %s', async (_case, overrides, binding) => {
        const { broker, credentials } = setup();
        const view = mainView(overrides);
        const main = await connectMain(broker, view);
        cleanups.push(() => main.close());
        await expect(credentials.attest(binding)).resolves.toEqual({
          ok: false,
          reason: 'owner_refused',
        });
        await flush();
        expect(main.issuer.size()).toBe(0);
        expect(liveLeases(view)).toEqual([]);
        expect(credentials.size()).toBe(0);
        await expectLaunchRefused(credentials);
      });

      it.each<
        [
          string,
          WorkerAgentTurnCredentialBinding,
          (a: WorkerAgentTurnCredentialAttestation) => unknown,
          string,
        ]
      >([
        [
          'an attestation of another chat',
          PROXY,
          (a): unknown => ({
            ...a,
            binding: {
              ...a.binding,
              scope: { ...a.binding.scope, chatId: 'c2' },
            },
          }),
          'binding_mismatch',
        ],
        [
          'an attestation of another generation',
          PROXY,
          (a): unknown => ({
            ...a,
            binding: { ...a.binding, admissionGeneration: 6 },
          }),
          'binding_mismatch',
        ],
        [
          'a non-loopback lease past main',
          PROXY,
          (a): unknown => ({
            ...a,
            lease: {
              leaseId: crypto.randomUUID(),
              envOverride: {
                ...BROKER_ENV,
                ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
              },
            },
          }),
          'lease_invalid',
        ],
        [
          'a user API key lease past main',
          PROXY,
          (a): unknown => ({
            ...a,
            lease: {
              leaseId: crypto.randomUUID(),
              envOverride: { ...BROKER_ENV, ANTHROPIC_API_KEY: 'sk-ant-user' },
            },
          }),
          'lease_invalid',
        ],
        [
          'a routed attestation with no lease',
          PROXY,
          (a): unknown => without(a, 'lease'),
          'lease_invalid',
        ],
      ])(
        'a tampering main: the daemon refuses %s and releases it',
        async (_case, binding, tamper, reason) => {
          const { broker, credentials } = setup();
          const view = mainView({ route: 'accountProxy' });
          const main = await connectMain(broker, view, { tamper });
          cleanups.push(() => main.close());
          await expect(credentials.attest(binding)).resolves.toEqual({
            ok: false,
            reason,
          });
          await flush();
          expect(
            main.items.filter(
              (item) =>
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turnCredential.release',
            ),
          ).toHaveLength(1);
          expect(main.issuer.size()).toBe(0);
          expect(liveLeases(view)).toEqual([]);
          await expectLaunchRefused(credentials);
        },
      );

      it('the daemon refuses an apiKey attestation even from a main that vouches for it', async () => {
        const credentials = createDaemonTurnCredentials({
          owner: {
            raise: (request: WorkerAgentHostActionRequest) =>
              Promise.resolve<WorkerAgentHostResult>(
                request.kind === 'owner.turnCredential.release'
                  ? { status: 'turnCredential.released' }
                  : {
                      status: 'turnCredential.attested',
                      attestation: {
                        attestationId: crypto.randomUUID(),
                        binding: { ...BINDING, route: 'apiKey' },
                        profile: 'default',
                        lease: {
                          leaseId: crypto.randomUUID(),
                          envOverride: { ...BROKER_ENV },
                        },
                      },
                    },
              ),
            onOwnerLost: (): (() => void) => () => undefined,
          },
        });
        cleanups.push(() => credentials.close());
        await expect(
          credentials.attest({ ...BINDING, route: 'apiKey' }),
        ).resolves.toEqual({ ok: false, reason: 'lease_invalid' });
        await expectLaunchRefused(credentials);
      });

      it('main quits mid-turn: the bound run stops and its lease is released', async () => {
        const { broker, credentials } = setup();
        const view = mainView({ route: 'accountProxy' });
        const main = await connectMain(broker, view);
        await expect(credentials.attest(PROXY)).resolves.toMatchObject({
          ok: true,
        });
        const fake = liveWorker();
        const bound = await credentials
          .wrap(fake.worker)
          .bindTurn(runParams(), ATTEMPT, new AbortController().signal, noSink);
        expect(credentials.forRun('run-v')?.env).toEqual(BROKER_ENV);
        main.close();
        await expect(bound.result).resolves.toMatchObject({
          status: 'cancelled',
        });
        expect(credentials.forRun('run-v')).toBeUndefined();
        expect(liveLeases(view)).toEqual([]);
      });
    });

    describe('(c) replay', () => {
      it('RED until I1: an attestation answered by a restarted main is released on that main', async () => {
        const { broker, credentials } = setup();
        // main #1 takes the request and never answers: it is restarting.
        let never!: () => void;
        const first = mainView({
          route: 'accountProxy',
          gate: new Promise<void>((resolve) => {
            never = resolve;
          }),
        });
        const main1 = await connectMain(broker, first);
        cleanups.push(() => main1.close());
        const outcome = credentials.attest(PROXY);
        await flush();
        expect(first.attests).toHaveLength(1);
        // main #2 subscribes: main #1 is lost, and the pending request is
        // replayed to main #2, which vouches and leases.
        const second = mainView({ route: 'accountProxy' });
        const main2 = await connectMain(broker, second);
        cleanups.push(() => main2.close());
        await expect(outcome).resolves.toEqual({
          ok: false,
          reason: 'owner_unavailable',
        });
        never();
        await flush();
        expect(second.leased).toHaveLength(1);
        expect(credentials.size()).toBe(0);
        // The daemon never uses that attestation, so main #2 must not keep it:
        // each restart would otherwise hold a lease until the 64-entry cap
        // refuses every later turn.
        expect(main2.issuer.size()).toBe(0);
        expect(liveLeases(second)).toEqual([]);
        expect(liveLeases(first)).toEqual([]);
      });

      it('a replayed request after main restart never binds a run', async () => {
        const { broker, credentials } = setup();
        let never!: () => void;
        const first = mainView({
          gate: new Promise<void>((resolve) => {
            never = resolve;
          }),
        });
        const main1 = await connectMain(broker, first);
        cleanups.push(() => main1.close());
        const outcome = credentials.attest(BINDING);
        await flush();
        const main2 = await connectMain(broker, mainView());
        cleanups.push(() => main2.close());
        await expect(outcome).resolves.toMatchObject({ ok: false });
        never();
        await expectLaunchRefused(credentials);
      });

      it('RED until I2: a re-vouch for an attempt whose run is bound is refused before main is asked, and the live lease survives', async () => {
        const { broker, credentials } = setup();
        const view = mainView({ route: 'accountProxy' });
        const main = await connectMain(broker, view);
        cleanups.push(() => main.close());
        await expect(credentials.attest(PROXY)).resolves.toMatchObject({
          ok: true,
        });
        const fake = liveWorker();
        const bound = await credentials
          .wrap(fake.worker)
          .bindTurn(runParams(), ATTEMPT, new AbortController().signal, noSink);
        expect(view.attests).toHaveLength(1);
        await expect(credentials.attest(PROXY)).resolves.toMatchObject({
          ok: false,
        });
        await flush();
        // Refused by the daemon: main never saw a second attest request...
        expect(view.attests).toHaveLength(1);
        // ...so it never tore down the lease the live run streams through.
        expect(view.leased).toHaveLength(1);
        expect(liveLeases(view)).toEqual(view.leased);
        expect(main.issuer.size()).toBe(1);
        expect(credentials.forRun('run-v')?.env).toEqual(BROKER_ENV);
        fake.settle();
        await bound.result;
        await flush();
        expect(liveLeases(view)).toEqual([]);
        expect(main.issuer.size()).toBe(0);
      });

      it('one attestation starts one run, and the second bind never reaches the host', async () => {
        const { broker, credentials } = setup();
        const view = mainView({ route: 'accountProxy' });
        const main = await connectMain(broker, view);
        cleanups.push(() => main.close());
        await expect(credentials.attest(PROXY)).resolves.toMatchObject({
          ok: true,
        });
        const fake = liveWorker();
        const worker = credentials.wrap(fake.worker);
        const bound = await worker.bindTurn(
          runParams(),
          ATTEMPT,
          new AbortController().signal,
          noSink,
        );
        await expect(
          worker.bindTurn(
            runParams('run-v2'),
            ATTEMPT,
            new AbortController().signal,
            noSink,
          ),
        ).rejects.toThrow('no credential its owner vouched for');
        expect(fake.hostBinds).toEqual(['run-v']);
        fake.settle();
        await bound.result;
        await flush();
        expect(liveLeases(view)).toEqual([]);
      });
    });
  });
}
