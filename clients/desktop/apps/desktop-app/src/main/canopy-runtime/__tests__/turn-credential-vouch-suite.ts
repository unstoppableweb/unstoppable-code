import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  isWorkerAgentHostWithdrawal,
  workerAdmitsPromptSuggestions,
  WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION,
  WORKER_AGENT_PROMPT_SUGGESTIONS_REVISION,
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
import {
  CUSTODY_KEY_CANARY,
  custodyAccount,
  useDaemonCustody,
  type DaemonCustodyOptions,
} from './daemon-custody-fixture';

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

interface MainView {
  route: WorkerAgentTurnCredentialRoute;
  signedIn: boolean;
  userKey: boolean;
  baseUrl: string;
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

const CLAUDE_FACTS = {
  route: 'native_subscription',
  quota: 'clear',
  userCredential: false,
  nativeAccountChangedAtMs: null,
  modAdmission: false,
  modSurface: false,
} as const;

function issuerDeps(view: MainView): DaemonTurnCredentialIssuerDeps {
  let next = 0;
  return {
    testProfile: () => Promise.resolve(undefined),
    nativeAuthenticated: () => Promise.resolve(view.signedIn),
    userSuppliedCredential: () => Promise.resolve(view.userKey),
    servesBilling: () => true,
    workOwner: () =>
      Promise.resolve({ owner: { kind: 'personal' }, commit: () => true }),
    claudeRouting: () =>
      Promise.resolve(view.route === 'native' ? undefined : CLAUDE_FACTS),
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
  close(): void;
}

async function connectMain(
  broker: AgentHostRequestBroker,
  view: MainView,
  options: {
    readonly revision?: number;
    readonly tamper?: (
      attestation: WorkerAgentTurnCredentialAttestation,
    ) => unknown;
  } = {},
): Promise<MainOwner> {
  const issuer = createDaemonTurnCredentialIssuer(issuerDeps(view));
  const items: WorkerAgentHostRequestsItem[] = [];
  const inFlight = new Map<string, AbortController>();
  const revision = options.revision ?? 13;
  const params = WorkerAgentHostRequestsParamsSchema.parse({
    ...(revision >= 2 && { proxyFreeHelperRoutes: true }),
    ...(revision >= 3 && { claudeWorkerToolApprovals: true }),
    ...(revision >= 4 && { turnCredentialAttestations: true }),
    ...(revision >= 13 && { turnBilling: true }),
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
      } catch {}
      return;
    }
    if (signal.aborted || outcome !== 'applied') forget?.();
  };

  const release = await broker.handlers().streams['worker.agent.hostRequests'](
    params,
    {} as never,
    {
      emit: (item: WorkerAgentHostRequestsItem) => {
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
  ({
    turnRunId,
    scope: BINDING.scope,
    providerId: 'claude',
    launch: { cwdRootId: 'root-v' },
  }) as unknown as WorkerAgentTurnRunParams;

const noSink = (): Promise<void> => Promise.resolve();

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
        ).toBe(64);
        expect(WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION).toBe(54);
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

      it('main away before or while the turn is bound: the refusal says so, and any other one keeps its own text (CAN-9909)', async () => {
        const DISCONNECTED = 'The app lost its connection for a moment';
        const vouched = async (): Promise<{
          credentials: DaemonTurnCredentials;
          leave: () => void;
        }> => {
          const { broker, credentials } = setup();
          const main = await connectMain(broker, mainView());
          cleanups.push(() => main.close());
          await expect(credentials.attest(BINDING)).resolves.toMatchObject({
            ok: true,
          });
          return { credentials, leave: () => main.close() };
        };
        const bind = (
          credentials: DaemonTurnCredentials,
          worker = liveWorker().worker,
          attempt = ATTEMPT,
        ): Promise<DaemonAgentTurnBinding> =>
          credentials
            .wrap(worker)
            .bindTurn(
              runParams(),
              attempt,
              new AbortController().signal,
              noSink,
            );

        const before = await vouched();
        before.leave();
        await expect(
          bind(before.credentials, undefined, {
            ...ATTEMPT,
            generation: ATTEMPT.generation + 1,
          }),
        ).rejects.toThrow('no credential its owner vouched for');
        await expect(bind(before.credentials)).rejects.toThrow(DISCONNECTED);

        const failing = (leave: () => void): DaemonAgentWorker => ({
          ...liveWorker().worker,
          bindTurn: () => {
            leave();
            return Promise.reject(new Error('No route.'));
          },
        });
        const during = await vouched();
        await expect(
          bind(during.credentials, failing(during.leave)),
        ).rejects.toThrow(DISCONNECTED);

        const after = await vouched();
        const bound = await bind(after.credentials);
        expect(bound.appDisconnected?.()).toBe(false);
        after.leave();
        expect(bound.appDisconnected?.()).toBe(true);

        const connected = await vouched();
        await expect(
          bind(
            connected.credentials,
            failing(() => undefined),
          ),
        ).rejects.toThrow('No route.');
        const closed = await vouched();
        const running = await bind(closed.credentials);
        closed.credentials.close();
        expect(running.ownerLost?.()).toBe(true);
        expect(running.appDisconnected?.()).toBe(false);
        const unused = await vouched();
        unused.credentials.close();
        await expectLaunchRefused(unused.credentials);
      });
    });

    describe('(c) replay', () => {
      it('RED until I1: an attestation answered by a restarted main is released on that main', async () => {
        const { broker, credentials } = setup();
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
        expect(view.attests).toHaveLength(1);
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

    describe('suggested next prompts (CAN-9909 row 222)', () => {
      const attested = async (
        promptSuggestions: DaemonTurnCredentialIssuerDeps['promptSuggestions'],
        binding: WorkerAgentTurnCredentialBinding = BINDING,
      ): Promise<Record<string, unknown>> => {
        const { result } = await createDaemonTurnCredentialIssuer({
          ...issuerDeps(mainView()),
          ...(promptSuggestions && { promptSuggestions }),
        }).answer(
          { kind: 'owner.turnCredential.attest', binding },
          new AbortController().signal,
        );
        if (result.status !== 'turnCredential.attested')
          throw new Error('Not attested.');
        return { ...result.attestation };
      };

      it("main's answer to a Claude or Codex launch says the preference is on, and says nothing otherwise", async () => {
        const codex = { ...BINDING, provider: 'codex' } as const;
        await expect(
          attested(() => Promise.resolve(true)),
        ).resolves.toMatchObject({ promptSuggestions: true });
        const codexOn = await attested(() => Promise.resolve(true), codex);
        expect(codexOn).toMatchObject({ promptSuggestions: true });
        expect(codexOn).not.toHaveProperty('claudeRouting');
        for (const silent of [
          await attested(() => Promise.resolve(false)),
          await attested(() => Promise.reject(new Error('unreadable'))),
          await attested(undefined),
          await attested(() => Promise.resolve(false), codex),
          await attested(() => Promise.reject(new Error('unreadable')), codex),
        ])
          expect(silent).not.toHaveProperty('promptSuggestions');
      });

      it('a Codex launch carries them to a worker at revision 7 with the preference on, never at 6 or with it off', async () => {
        const codex = { ...BINDING, provider: 'codex' } as const;
        const atRevision = (
          revision: number,
          on: boolean,
        ): Promise<Record<string, unknown>> =>
          attested(
            () =>
              Promise.resolve(workerAdmitsPromptSuggestions(revision) && on),
            codex,
          );
        await expect(atRevision(7, true)).resolves.toMatchObject({
          promptSuggestions: true,
        });
        for (const silent of [
          await atRevision(6, true),
          await atRevision(7, false),
          await atRevision(6, false),
        ])
          expect(silent).not.toHaveProperty('promptSuggestions');
      });

      it('a worker admits them from open revision 7, which this one lists', () => {
        expect(WORKER_AGENT_PROMPT_SUGGESTIONS_REVISION).toBe(7);
        for (const older of [1, 5, 6])
          expect(workerAdmitsPromptSuggestions(older)).toBe(false);
        expect(
          workerAdmitsPromptSuggestions(
            WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS[
              'worker.agent.hostRequests'
            ],
          ),
        ).toBe(true);
      });

      const CHAT = { projectId: 'ws-v', worktreeId: 'wt-v', chatId: 'chat-v' };
      const offer = (
        text: string,
      ): Extract<
        WorkerAgentHostActionRequest,
        { kind: 'owner.promptSuggestion.offer' }
      > => ({
        kind: 'owner.promptSuggestion.offer',
        ...CHAT,
        turnUserMessageId: 'user-1',
        text,
      });

      it("shows one through main's own port for the chat's latest turn only", async () => {
        const { takeDaemonPromptSuggestion } =
          await import('../daemon-prompt-suggestion');
        const shown: unknown[] = [];
        const port = {
          publishPromptSuggestion: (...args: unknown[]): void => {
            shown.push(args);
          },
          publishIngestionLag: (): void => undefined,
        };
        const take = (
          latest: () => Promise<string | undefined>,
          signal = new AbortController().signal,
        ): Promise<void> =>
          takeDaemonPromptSuggestion(offer(' Now ship it '), signal, {
            latestUserMessageId: latest,
            interfacePort: () => port,
          });
        await take(() => Promise.resolve('user-2'));
        await take(() => Promise.resolve(undefined));
        await take(() => Promise.reject(new Error('no daemon')));
        const withdrawn = new AbortController();
        await take(() => {
          withdrawn.abort();
          return Promise.resolve('user-1');
        }, withdrawn.signal);
        expect(shown).toEqual([]);
        await take(() => Promise.resolve('user-1'));
        expect(shown).toEqual([
          [
            CHAT,
            {
              type: 'canopy_prompt_suggestion',
              text: 'Now ship it',
              turnUserMessageId: 'user-1',
            },
          ],
        ]);
      });

      it("CAN-9905: shows one for a Bot chat on the Bot's own page, and any other in the main window", async () => {
        const [
          { takeDaemonPromptSuggestion },
          { setBotWindowResolver },
          { setMainWindowResolver },
        ] = await Promise.all([
          import('../daemon-prompt-suggestion'),
          import('../../lib/chat-window'),
          import('../../lib/main-window-focus'),
        ]);
        const page = (id: number): { send: jest.Mock; window: never } => {
          const send = jest.fn();
          return {
            send,
            window: {
              isDestroyed: () => false,
              webContents: {
                id,
                isDestroyed: () => false,
                isCrashed: () => false,
                mainFrame: { isDestroyed: () => false, detached: false },
                send,
              },
            } as never,
          };
        };
        const [main, bot] = [page(1), page(2)];
        let botPage: ReturnType<Parameters<typeof setBotWindowResolver>[0]> =
          bot.window;
        setMainWindowResolver(() => main.window);
        setBotWindowResolver(() => botPage);
        try {
          const shown: number[][] = [];
          for (const projectId of ['app-advisor', CHAT.projectId]) {
            await takeDaemonPromptSuggestion(
              { ...offer('Now ship it'), projectId },
              new AbortController().signal,
              { latestUserMessageId: () => Promise.resolve('user-1') },
            );
            await sleep(30);
            shown.push([main.send, bot.send].map((s) => s.mock.calls.length));
          }
          botPage = null;
          await takeDaemonPromptSuggestion(
            { ...offer('Now ship it'), projectId: 'app-advisor' },
            new AbortController().signal,
            { latestUserMessageId: () => Promise.resolve('user-1') },
          );
          await sleep(30);
          shown.push([main.send, bot.send].map((s) => s.mock.calls.length));
          expect(shown).toEqual([
            [0, 1],
            [1, 1],
            [2, 1],
          ]);
        } finally {
          setMainWindowResolver(() => null);
          setBotWindowResolver(() => null);
        }
      });

      it('never shows one that repeats a secret: the window port keeps its guard', async () => {
        const { takeDaemonPromptSuggestion } =
          await import('../daemon-prompt-suggestion');
        const { windowAgentInterfacePort } =
          await import('../../agent-host-adapters/window-agent-interface-port');
        const { ChatSecretStore, setChatSecretStoreForTests } =
          await import('../../agent-secrets/chat-secret-store');
        const dir = mkdtempSync(join(tmpdir(), 'canopy-l3-suggest-'));
        const store = new ChatSecretStore({
          filePath: (): string => join(dir, 'chat-secrets.json'),
          auditFilePath: (): string => join(dir, 'audit.jsonl'),
          encryption: {
            available: (): boolean => true,
            encrypt: (text): Buffer =>
              Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
            decrypt: (sealed): string =>
              Buffer.from(sealed.map((byte) => byte ^ 0x5a)).toString('utf8'),
          },
        });
        const send = jest.fn();
        const window = {
          isDestroyed: (): boolean => false,
          webContents: {
            id: 1,
            isDestroyed: (): boolean => false,
            isCrashed: (): boolean => false,
            mainFrame: { isDestroyed: (): boolean => false, detached: false },
            send,
          },
        };
        setChatSecretStoreForTests(store);
        try {
          await store.put(CHAT, { API_TOKEN: 'canary-secret-value' });
          const take = (text: string): Promise<void> =>
            takeDaemonPromptSuggestion(
              offer(text),
              new AbortController().signal,
              {
                latestUserMessageId: () => Promise.resolve('user-1'),
                interfacePort: () =>
                  windowAgentInterfacePort(() => window as never),
              },
            );
          await take('Deploy with canary-secret-value');
          await take('Now ship it');
          for (let i = 0; i < 100 && send.mock.calls.length === 0; i += 1)
            await sleep(5);
          await sleep(20);
          expect(JSON.stringify(send.mock.calls)).not.toContain('canary');
          expect(send).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(send.mock.calls)).toContain('Now ship it');
        } finally {
          setChatSecretStoreForTests(null);
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('shows none when the person switched the preference off after the turn', async () => {
        const { takeDaemonPromptSuggestion } =
          await import('../daemon-prompt-suggestion');
        const {
          agentSessionHostPort,
          configureAgentSessionHostPort,
          resetAgentSessionHostPortForTests,
        } = await import('@canopy/core-runtime/node/agent/session');
        type HostPort = ReturnType<typeof agentSessionHostPort>;
        let real: HostPort | undefined;
        try {
          real = agentSessionHostPort();
        } catch {
          real = undefined;
        }
        const off = Object.create(real ?? null, {
          readPreferencesFile: {
            value: () => Promise.resolve({ promptSuggestionsEnabled: false }),
          },
        }) as HostPort;
        const shown: unknown[] = [];
        const port = {
          publishPromptSuggestion: (...args: unknown[]): void => {
            shown.push(args);
          },
          publishIngestionLag: (): void => undefined,
        };
        resetAgentSessionHostPortForTests();
        configureAgentSessionHostPort(off);
        try {
          await takeDaemonPromptSuggestion(
            offer('Now ship it'),
            new AbortController().signal,
            {
              latestUserMessageId: () => Promise.resolve('user-1'),
              interfacePort: () => port,
            },
          );
          expect(shown).toEqual([]);
        } finally {
          resetAgentSessionHostPortForTests();
          if (real) configureAgentSessionHostPort(real);
        }
      });
    });
  });
}

export function describeDaemonCustodyVouch(): void {
  const describePosix = process.platform === 'win32' ? describe.skip : describe;
  describePosix(
    'core-daemon vouches for its own turns, with no app (CAN-10760)',
    () => {
      const custody = useDaemonCustody();
      const bind = (
        credentials: DaemonTurnCredentials,
        worker: DaemonAgentWorker,
        turnRunId?: string,
      ): Promise<DaemonAgentTurnBinding> =>
        credentials
          .wrap(worker)
          .bindTurn(
            runParams(turnRunId),
            ATTEMPT,
            new AbortController().signal,
            noSink,
          );

      it('a signed-in Claude chat runs on that login, with no lease, until its turn ends', async () => {
        const { turnCredentials: credentials } = custody().daemon;
        await expect(credentials.attest(BINDING)).resolves.toMatchObject({
          ok: true,
        });
        const fake = liveWorker();
        const bound = await bind(credentials, fake.worker);
        expect(fake.hostBinds).toEqual(['run-v']);
        expect(credentials.forRun('run-v')).toEqual({
          binding: BINDING,
          profile: 'default',
        });
        fake.settle();
        await bound.result;
        await flush();
        expect(credentials.forRun('run-v')).toBeUndefined();
        expect(credentials.size()).toBe(0);
      });

      it.each<[string, DaemonCustodyOptions, string]>([
        [
          'Claude is signed out',
          { status: { authenticated: false } },
          'owner_refused',
        ],
        [
          'Claude is signed in with an API key',
          { status: { accountKind: 'api_key' } },
          'owner_refused',
        ],
        [
          'the sign-in could not be checked',
          { status: { probeFailed: true } },
          'owner_refused',
        ],
        [
          'a user API key is set beside the login',
          { environment: { ANTHROPIC_API_KEY: CUSTODY_KEY_CANARY } },
          'route_unsupported',
        ],
        [
          'AI Credits are on',
          { preferences: { aiCreditsRoutingMode: 'on' } },
          'route_unsupported',
        ],
        [
          'the preferences cannot be read',
          { preferences: 'unreadable' },
          'route_unsupported',
        ],
        [
          'an organization owns the work',
          { owner: { kind: 'organization', organizationId: 'org-v' } },
          'route_unsupported',
        ],
        [
          'nobody is known to own the work',
          { owner: { kind: 'unknown' } },
          'route_unsupported',
        ],
      ])('refusal: %s', async (_case, options, reason) => {
        const { turnCredentials: credentials } = custody(options).daemon;
        await expect(credentials.attest(BINDING)).resolves.toMatchObject({
          ok: false,
          reason,
        });
        expect(credentials.size()).toBe(0);
        await expectLaunchRefused(credentials);
      });

      it.each<[string, Partial<WorkerAgentTurnCredentialBinding>]>([
        ['an API key', { route: 'apiKey' }],
        ['the account proxy', { route: 'accountProxy' }],
        ['a gateway', { route: 'modelGateway' }],
        ['AI Credits', { route: 'aiCredits' }],
        ["Codex's own login", { provider: 'codex' }],
      ])(
        'a turn on %s is refused, never moved to the Claude login',
        async (_case, route) => {
          const { turnCredentials: credentials } = custody().daemon;
          await expect(
            credentials.attest({ ...BINDING, ...route }),
          ).resolves.toMatchObject({ ok: false, reason: 'route_unsupported' });
          expect(credentials.size()).toBe(0);
          await expectLaunchRefused(credentials);
        },
      );

      it('no app may become the owner, so none is asked to vouch', async () => {
        const { broker, daemon } = custody();
        const view = mainView();
        await expect(connectMain(broker, view)).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        expect(broker.ownerSubscribed()).toBe(false);
        await expect(
          daemon.turnCredentials.attest(BINDING),
        ).resolves.toMatchObject({ ok: true });
        expect(view.attests).toEqual([]);
      });

      it('starts no run once the login is gone, even for a turn already vouched for', async () => {
        const { daemon, signOutOfClaude } = custody();
        const { turnCredentials: credentials } = daemon;
        await expect(credentials.attest(BINDING)).resolves.toMatchObject({
          ok: true,
        });
        await signOutOfClaude();
        const fake = liveWorker();
        await expect(bind(credentials, fake.worker)).rejects.toThrow(
          /Claude login/,
        );
        expect(fake.hostBinds).toEqual([]);
        expect(credentials.size()).toBe(0);
      });

      it('one attestation starts one run, and a bound attempt is not vouched for again', async () => {
        const { turnCredentials: credentials } = custody().daemon;
        await credentials.attest(BINDING);
        const fake = liveWorker();
        const bound = await bind(credentials, fake.worker);
        await expect(bind(credentials, fake.worker, 'run-v2')).rejects.toThrow(
          'no credential its owner vouched for',
        );
        await expect(credentials.attest(BINDING)).resolves.toEqual({
          ok: false,
          reason: 'run_bound',
        });
        expect(fake.hostBinds).toEqual(['run-v']);
        fake.settle();
        await bound.result;
      });

      it('signing out of the Canopy account mid-turn stops the bound run', async () => {
        const { daemon, changeAccount } = custody({
          account: custodyAccount(),
        });
        const { turnCredentials: credentials } = daemon;
        await expect(credentials.attest(BINDING)).resolves.toMatchObject({
          ok: true,
        });
        const bound = await bind(credentials, liveWorker().worker);
        changeAccount({ kind: 'inactive' });
        await expect(bound.result).resolves.toMatchObject({
          status: 'cancelled',
        });
        await flush();
        expect(credentials.forRun('run-v')).toBeUndefined();
        expect(credentials.size()).toBe(0);
      });
    },
  );
}
