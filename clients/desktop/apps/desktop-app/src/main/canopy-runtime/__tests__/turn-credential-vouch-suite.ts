import type { BrowserWindow } from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  isWorkerAgentHostWithdrawal,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialRoute,
  workerAdmitsPromptSuggestions,
  WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION,
  WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  WorkerAgentHostRequestRespondParamsSchema,
  WorkerAgentHostRequestsItemSchema,
  WorkerAgentHostRequestsParamsSchema,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialBinding,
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
import type { DaemonPromptSuggestionDeps } from '../daemon-prompt-suggestion';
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
const PROXY = { ...BINDING, route: 'accountProxy' as const };
const BROKER_ENV = {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'c'.repeat(48)}`,
  ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
  ANTHROPIC_API_KEY: '',
};
const LEASE = { leaseId: crypto.randomUUID(), envOverride: BROKER_ENV };

function standIn<T>(served: object): T;
function standIn(served: object): unknown {
  const made: unknown = Object.assign(Object.create(null), served);
  return made;
}

const signal = (): AbortSignal => new AbortController().signal;

const app = (
  overrides: Partial<DaemonTurnCredentialIssuerDeps> = {},
): DaemonTurnCredentialIssuer =>
  createDaemonTurnCredentialIssuer({
    testProfile: () => Promise.resolve(undefined),
    nativeAuthenticated: () => Promise.resolve(true),
    userSuppliedCredential: () => Promise.resolve(false),
    servesBilling: () => true,
    workOwner: () =>
      Promise.resolve({ owner: { kind: 'personal' }, commit: () => true }),
    routing: () => Promise.resolve(null),
    leaseRoute: () => Promise.reject(new Error('Nothing to lease.')),
    ...overrides,
  });

function liveWorker(): {
  readonly worker: DaemonAgentWorker;
  readonly started: string[];
  readonly finish: (status?: 'completed' | 'cancelled') => void;
} {
  const started: string[] = [];
  const { promise: result, resolve } =
    Promise.withResolvers<WorkerAgentTurnRunResult>();
  const finish = (status: 'completed' | 'cancelled' = 'completed'): void =>
    resolve({ turnRunId: 'run-v', eventCount: 0, status });
  const worker = standIn<DaemonAgentWorker>({
    bindTurn: (params: WorkerAgentTurnRunParams) => {
      started.push(params.turnRunId);
      return Promise.resolve({
        consume: () => Promise.resolve('accepted'),
        revoke: () => {
          finish('cancelled');
          return { consumed: true };
        },
        result,
      });
    },
  });
  return { worker, started, finish };
}

const bind = (
  credentials: DaemonTurnCredentials,
  worker: DaemonAgentWorker,
  turnRunId = 'run-v',
  generation = BINDING.admissionGeneration,
): Promise<DaemonAgentTurnBinding> =>
  credentials.wrap(worker).bindTurn(
    standIn<WorkerAgentTurnRunParams>({
      turnRunId,
      scope: BINDING.scope,
      turnId: 'turn',
      eventNamespace: 'events',
      providerId: 'claude',
      model: 'opus',
      materializationId: null,
      launch: { cwdRootId: 'root-v' },
    }),
    { attemptRef: BINDING.attemptRef, generation },
    signal(),
    () => Promise.resolve(),
  );

async function startsNothing(
  credentials: DaemonTurnCredentials,
): Promise<void> {
  const { worker, started } = liveWorker();
  await expect(bind(credentials, worker)).rejects.toThrow(
    'no credential its owner vouched for',
  );
  expect(started).toEqual([]);
  expect(credentials.size()).toBe(0);
}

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
    routing: async (
      binding,
    ): Promise<
      Awaited<ReturnType<DaemonTurnCredentialIssuerDeps['routing']>>
    > => {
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
        release: (): void => {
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
      if (!(error instanceof Error)) throw error;
      result = {
        status: 'failure',
        message: error.message,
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
    if (!parsed.success) {
      forget?.();
      broker.respond(requestId, {
        status: 'failure',
        message: 'Refused by the wire schema.',
      });
      return;
    }
    if (broker.respond(requestId, parsed.data.result).outcome !== 'applied')
      forget?.();
  };

  const subscribe = broker.handlers().streams['worker.agent.hostRequests'];
  type Subscribed = Parameters<typeof subscribe>;
  const release = await subscribe(
    params,
    standIn<Subscribed[1]>({}),
    standIn<Subscribed[2]>({
      emit: (item: WorkerAgentHostRequestsItem): number => {
        const frame = WorkerAgentHostRequestsItemSchema.parse(item);
        items.push(frame);
        if (isWorkerAgentHostWithdrawal(frame)) {
          inFlight.get(frame.requestId)?.abort();
          inFlight.delete(frame.requestId);
          return 1;
        }
        const work = new AbortController();
        inFlight.set(frame.requestId, work);
        void settle(frame.requestId, frame.request, work.signal).finally(
          (): void => {
            if (inFlight.get(frame.requestId) === work)
              inFlight.delete(frame.requestId);
          },
        );
        return 1;
      },
      end,
    }),
  );
  return {
    issuer,
    items,
    close: (): void => {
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

export function describeTurnCredentialVouch(): void {
  describe('a vouch between the app and the service', () => {
    const asked = (binding: object, more: object = {}): boolean =>
      WorkerAgentHostRequestsItemSchema.safeParse({
        requestId: 'req-1',
        deadlineAt: new Date().toISOString(),
        request: { kind: 'owner.turnCredential.attest', binding, ...more },
      }).success;
    const grant = {
      attestationId: crypto.randomUUID(),
      binding: PROXY,
      profile: 'default',
      lease: LEASE,
    };
    const granted = (change: object): boolean =>
      WorkerAgentHostRequestRespondParamsSchema.safeParse({
        requestId: 'req-1',
        result: {
          status: 'turnCredential.attested',
          attestation: { ...grant, ...change },
        },
      }).success;

    it.each<[string, object]>([
      ['an unknown field', { model: 'x' }],
      ['an unknown scope field', { scope: { ...BINDING.scope, orgId: 'o' } }],
      ['no chat', { scope: { workspaceId: 'w' } }],
      ['an unknown route', { route: 'cloudKey' }],
      ['an unknown provider', { provider: 'gemini' }],
      ['a negative generation', { admissionGeneration: -1 }],
      ['a fractional generation', { admissionGeneration: 1.5 }],
      ['no attempt', { attemptRef: '' }],
    ])('is not asked for with %s', (_case, change) => {
      expect(asked(BINDING)).toBe(true);
      expect(asked({ ...BINDING, ...change })).toBe(false);
    });

    it('is not asked for with a key, of an app that did not promise it, or ended by a made-up id', () => {
      expect(asked(BINDING, { apiKey: 'sk-x' })).toBe(false);
      for (const turnCredentialAttestations of [false, 'true', 1])
        expect(
          WorkerAgentHostRequestsParamsSchema.safeParse({
            turnCredentialAttestations,
          }).success,
        ).toBe(false);
      const release = (attestationId: string): boolean =>
        WorkerAgentHostRequestsItemSchema.safeParse({
          requestId: 'req-1',
          deadlineAt: new Date().toISOString(),
          request: { kind: 'owner.turnCredential.release', attestationId },
        }).success;
      expect(release(crypto.randomUUID())).toBe(true);
      expect(release('not-a-uuid')).toBe(false);
    });

    it.each<[string, object]>([
      ['an unknown field', { token: 'sk-x' }],
      ['a made-up id', { attestationId: 'a-1' }],
      ['an unknown profile', { profile: 'production' }],
      ['an unknown binding field', { binding: { ...PROXY, x: 1 } }],
      ['an unknown lease field', { lease: { ...LEASE, key: 'k' } }],
      ['a made-up lease id', { lease: { ...LEASE, leaseId: 'l' } }],
    ])('is not taken with %s', (_case, change) => {
      expect(granted({})).toBe(true);
      expect(granted(change)).toBe(false);
    });

    it.each<[string, object, WorkerAgentTurnCredentialBinding, string]>([
      ['an unknown field', { x: 1 }, BINDING, 'binding_mismatch'],
      ['an unknown profile', { profile: 'admin' }, BINDING, 'binding_mismatch'],
      ['no binding', { binding: undefined }, BINDING, 'binding_mismatch'],
      [
        'a key of the user',
        { lease: LEASE },
        { ...BINDING, route: 'apiKey' },
        'lease_invalid',
      ],
    ])(
      'starts no run with %s, even when it came past the wire',
      async (_case, change, binding, reason) => {
        const credentials = createDaemonTurnCredentials({
          owner: {
            raise: (request: WorkerAgentHostActionRequest) =>
              Promise.resolve(
                request.kind === 'owner.turnCredential.release'
                  ? { status: 'turnCredential.released' }
                  : standIn<WorkerAgentHostResult>({
                      status: 'turnCredential.attested',
                      attestation: {
                        attestationId: crypto.randomUUID(),
                        binding,
                        profile: 'default',
                        ...change,
                      },
                    }),
              ),
            onOwnerLost: (): (() => void) => () => undefined,
          },
        });
        try {
          await expect(credentials.attest(binding)).resolves.toEqual({
            ok: false,
            reason,
          });
          await startsNothing(credentials);
        } finally {
          credentials.close();
        }
      },
    );

    it('is refused by the app for a chat it cannot describe, and its route given back', async () => {
      const release = jest.fn();
      const issuer = app({
        routing: () =>
          Promise.resolve({
            accountProxyRouted: true,
            modelGatewayRouted: false,
          }),
        leaseRoute: () =>
          Promise.resolve({
            envOverride: BROKER_ENV,
            aiCreditsRouted: false,
            accountProxyRouted: true,
            release,
          }),
      });
      const scope = { ...PROXY.scope, orgId: 'org-x' };
      await expect(
        issuer.answer(
          {
            kind: 'owner.turnCredential.attest',
            binding: { ...PROXY, scope },
          },
          signal(),
        ),
      ).rejects.toThrow('could not vouch');
      expect(issuer.size()).toBe(0);
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  describe('the app owner of a turn', () => {
    const cleanups: (() => void)[] = [];
    afterEach((): void => {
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
    it('never asks an owner that did not advertise attestations', async (): Promise<void> => {
      for (const revision of [1, 2, 3]) {
        const { broker, credentials } = setup();
        const view = mainView();
        const main = await connectMain(broker, view, { revision });
        cleanups.push((): void => main.close());
        await expect(credentials.attest(BINDING)).resolves.toEqual({
          ok: false,
          reason: 'owner_refused',
        });
        expect(main.items).toEqual([]);
        expect(view.attests).toEqual([]);
        await startsNothing(credentials);
      }
    });
    it.each<[string, (a: WorkerAgentTurnCredentialAttestation) => unknown]>([
      ['an extra field', (a): unknown => ({ ...a, upstreamToken: 'sk-ant-x' })],
      ['an unknown profile', (a): unknown => ({ ...a, profile: 'admin' })],
      ['no binding', (a): unknown => without(a, 'binding')],
    ])(
      'a grant with %s never reaches the daemon, and main keeps no lease',
      async (_case, tamper): Promise<void> => {
        const { broker, credentials } = setup();
        const view = mainView({ route: 'accountProxy' });
        const main = await connectMain(broker, view, { tamper });
        cleanups.push((): void => main.close());
        await expect(credentials.attest(PROXY)).resolves.toEqual({
          ok: false,
          reason: 'owner_refused',
        });
        await flush();
        expect(main.issuer.size()).toBe(0);
        expect(liveLeases(view)).toEqual([]);
        expect(credentials.size()).toBe(0);
        await startsNothing(credentials);
      },
    );

    it('timeout: main answers after the deadline, and its late lease is released', async (): Promise<void> => {
      const { broker, credentials } = setup({ attestMs: 40 });
      let open!: () => void;
      const view = mainView({
        route: 'accountProxy',
        gate: new Promise<void>((resolve) => {
          open = resolve;
        }),
      });
      const main = await connectMain(broker, view);
      cleanups.push((): void => main.close());
      await expect(credentials.attest(PROXY)).resolves.toEqual({
        ok: false,
        reason: 'owner_unavailable',
      });
      expect(
        main.items.some((item): boolean => isWorkerAgentHostWithdrawal(item)),
      ).toBe(true);
      open();
      await sleep(10);
      await flush();
      expect(view.leased).toHaveLength(1);
      expect(view.releasedLeases).toEqual(view.leased);
      expect(main.issuer.size()).toBe(0);
      expect(liveLeases(view)).toEqual([]);
      await startsNothing(credentials);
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
    ])('refusal: %s', async (_case, overrides, binding): Promise<void> => {
      const { broker, credentials } = setup();
      const view = mainView(overrides);
      const main = await connectMain(broker, view);
      cleanups.push((): void => main.close());
      await expect(credentials.attest(binding)).resolves.toEqual({
        ok: false,
        reason: 'owner_refused',
      });
      await flush();
      expect(main.issuer.size()).toBe(0);
      expect(liveLeases(view)).toEqual([]);
      expect(credentials.size()).toBe(0);
      await startsNothing(credentials);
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
      async (_case, binding, tamper, reason): Promise<void> => {
        const { broker, credentials } = setup();
        const view = mainView({ route: 'accountProxy' });
        const main = await connectMain(broker, view, { tamper });
        cleanups.push((): void => main.close());
        await expect(credentials.attest(binding)).resolves.toEqual({
          ok: false,
          reason,
        });
        await flush();
        expect(
          main.items.filter(
            (item): boolean =>
              !isWorkerAgentHostWithdrawal(item) &&
              item.request.kind === 'owner.turnCredential.release',
          ),
        ).toHaveLength(1);
        expect(main.issuer.size()).toBe(0);
        expect(liveLeases(view)).toEqual([]);
        await startsNothing(credentials);
      },
    );
    it('main quits mid-turn: the bound run stops and its lease is released', async (): Promise<void> => {
      const { broker, credentials } = setup();
      const view = mainView({ route: 'accountProxy' });
      const main = await connectMain(broker, view);
      cleanups.push((): void => main.close());
      await expect(credentials.attest(PROXY)).resolves.toMatchObject({
        ok: true,
      });
      const fake = liveWorker();
      const bound = await bind(credentials, fake.worker);
      expect(credentials.forRun('run-v')?.env).toEqual(BROKER_ENV);
      main.close();
      await expect(bound.result).resolves.toMatchObject({
        status: 'cancelled',
      });
      expect(credentials.forRun('run-v')).toBeUndefined();
      expect(liveLeases(view)).toEqual([]);
    });
    describe('when main goes away around the start of a turn', () => {
      const LOST = 'The app lost its connection for a moment';
      async function vouched(): Promise<{
        credentials: DaemonTurnCredentials;
        leave: () => void;
      }> {
        const { broker, credentials } = setup();
        const main = await connectMain(broker, mainView());
        cleanups.push((): void => main.close());
        await expect(credentials.attest(BINDING)).resolves.toMatchObject({
          ok: true,
        });
        return { credentials, leave: (): void => main.close() };
      }
      const failing = (leave: () => void): DaemonAgentWorker => ({
        ...liveWorker().worker,
        bindTurn: (): Promise<never> => {
          leave();
          return Promise.reject(new Error('No route.'));
        },
      });

      it('says so before the turn starts, but not for another attempt', async (): Promise<void> => {
        const { credentials, leave } = await vouched();
        leave();
        await expect(
          bind(
            credentials,
            liveWorker().worker,
            'run-v',
            BINDING.admissionGeneration + 1,
          ),
        ).rejects.toThrow('no credential its owner vouched for');
        await expect(bind(credentials, liveWorker().worker)).rejects.toThrow(
          LOST,
        );
      });

      it('says so when the start fails meanwhile, and otherwise keeps the reason', async (): Promise<void> => {
        const during = await vouched();
        await expect(
          bind(during.credentials, failing(during.leave)),
        ).rejects.toThrow(LOST);
        const connected = await vouched();
        await expect(
          bind(
            connected.credentials,
            failing((): void => undefined),
          ),
        ).rejects.toThrow('No route.');
      });

      it('tells a running turn apart from one whose credentials were closed', async (): Promise<void> => {
        const after = await vouched();
        const bound = await bind(after.credentials, liveWorker().worker);
        expect(bound.appDisconnected?.()).toBe(false);
        after.leave();
        expect(bound.appDisconnected?.()).toBe(true);

        const closed = await vouched();
        const running = await bind(closed.credentials, liveWorker().worker);
        closed.credentials.close();
        expect(running.ownerLost?.()).toBe(true);
        expect(running.appDisconnected?.()).toBe(false);

        const unused = await vouched();
        unused.credentials.close();
        await startsNothing(unused.credentials);
      });
    });
    it('an attestation answered by a restarted main is released on that main', async (): Promise<void> => {
      const { broker, credentials } = setup();
      let never!: () => void;
      const first = mainView({
        route: 'accountProxy',
        gate: new Promise<void>((resolve) => {
          never = resolve;
        }),
      });
      const main1 = await connectMain(broker, first);
      cleanups.push((): void => main1.close());
      const outcome = credentials.attest(PROXY);
      await flush();
      expect(first.attests).toHaveLength(1);
      const second = mainView({ route: 'accountProxy' });
      const main2 = await connectMain(broker, second);
      cleanups.push((): void => main2.close());
      await expect(outcome).resolves.toEqual({
        ok: false,
        reason: 'owner_unavailable',
      });
      never();
      await flush();
      expect(second.leased).toHaveLength(1);
      expect(credentials.size()).toBe(0);
      expect(main2.issuer.size()).toBe(0);
      expect(main1.issuer.size()).toBe(0);
      expect(liveLeases(second)).toEqual([]);
      expect(liveLeases(first)).toEqual([]);
      await startsNothing(credentials);
    });
    it('a re-vouch for an attempt whose run is bound is refused before main is asked, and the live lease survives', async (): Promise<void> => {
      const { broker, credentials } = setup();
      const view = mainView({ route: 'accountProxy' });
      const main = await connectMain(broker, view);
      cleanups.push((): void => main.close());
      await expect(credentials.attest(PROXY)).resolves.toMatchObject({
        ok: true,
      });
      const fake = liveWorker();
      const bound = await bind(credentials, fake.worker);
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
      fake.finish();
      await bound.result;
      await flush();
      expect(liveLeases(view)).toEqual([]);
      expect(main.issuer.size()).toBe(0);
    });
  });

  describe('a suggested next prompt', () => {
    const CHAT = { projectId: 'ws-v', worktreeId: 'wt-v', chatId: 'chat-v' };
    const take = async (
      text: string,
      deps: Partial<DaemonPromptSuggestionDeps>,
      withdrawn = signal(),
      projectId = CHAT.projectId,
    ): Promise<void> => {
      const { takeDaemonPromptSuggestion } =
        await import('../daemon-prompt-suggestion');
      await takeDaemonPromptSuggestion(
        {
          kind: 'owner.promptSuggestion.offer',
          ...CHAT,
          projectId,
          turnUserMessageId: 'user-1',
          text,
        },
        withdrawn,
        { latestUserMessageId: () => Promise.resolve('user-1'), ...deps },
      );
    };
    const recorder = (): {
      shown: unknown[];
      interfacePort: () => {
        publishPromptSuggestion: (...args: unknown[]) => void;
        publishIngestionLag: () => void;
      };
    } => {
      const shown: unknown[] = [];
      return {
        shown,
        interfacePort: () => ({
          publishPromptSuggestion: (...args): void => {
            shown.push(args);
          },
          publishIngestionLag: (): void => undefined,
        }),
      };
    };

    it.each(['claude', 'codex'] as const)(
      'is asked of %s only while the preference is on and the service can take it',
      async (provider) => {
        const asks = async (
          promptSuggestions: DaemonTurnCredentialIssuerDeps['promptSuggestions'],
        ): Promise<unknown> => {
          const { result } = await app({ promptSuggestions }).answer(
            {
              kind: 'owner.turnCredential.attest',
              binding: { ...BINDING, provider },
            },
            signal(),
          );
          return result.status === 'turnCredential.attested'
            ? result.attestation.promptSuggestions
            : result;
        };
        await expect(asks(() => Promise.resolve(true))).resolves.toBe(true);
        for (const silent of [
          (): Promise<boolean> => Promise.resolve(false),
          (): Promise<boolean> => Promise.reject(new Error('unreadable')),
          undefined,
        ])
          await expect(asks(silent)).resolves.toBeUndefined();
        const current =
          WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS[
            'worker.agent.hostRequests'
          ];
        expect(
          [1, 6, 7, current].map((revision) =>
            workerAdmitsPromptSuggestions(revision),
          ),
        ).toEqual([false, false, true, true]);
        expect(WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION).toBe(54);
      },
    );

    it('is shown for the latest turn of its chat only', async () => {
      const { shown, interfacePort } = recorder();
      for (const latestUserMessageId of [
        (): Promise<string> => Promise.resolve('user-2'),
        (): Promise<undefined> => Promise.resolve(undefined),
        (): Promise<never> => Promise.reject(new Error('no daemon')),
      ])
        await take('Now ship it', { interfacePort, latestUserMessageId });
      const withdrawn = new AbortController();
      await take(
        'Now ship it',
        {
          interfacePort,
          latestUserMessageId: () => {
            withdrawn.abort();
            return Promise.resolve('user-1');
          },
        },
        withdrawn.signal,
      );
      expect(shown).toEqual([]);
      await take(' Now ship it ', { interfacePort });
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

    const page = (
      id: number,
    ): { readonly send: jest.Mock; readonly window: BrowserWindow } => {
      const send = jest.fn();
      const window = standIn<BrowserWindow>({
        isDestroyed: (): boolean => false,
        webContents: {
          id,
          isDestroyed: (): boolean => false,
          isCrashed: (): boolean => false,
          mainFrame: { isDestroyed: (): boolean => false, detached: false },
          send,
        },
      });
      return { send, window };
    };
    const until = async (happened: () => boolean): Promise<void> => {
      for (let i = 0; i < 400 && !happened(); i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };

    it("is shown on a Bot's own page while that is open, and in the main window otherwise", async () => {
      const { setBotWindowResolver } = await import('../../lib/chat-window');
      const { setMainWindowResolver } =
        await import('../../lib/main-window-focus');
      const [main, bot] = [page(1), page(2)];
      let botPage: BrowserWindow | null = bot.window;
      setMainWindowResolver(() => main.window);
      setBotWindowResolver(() => botPage);
      const shown = (): string[][] =>
        [main, bot].map(({ send }) =>
          ['one', 'two', 'three'].filter((text) =>
            JSON.stringify(send.mock.calls).includes(text),
          ),
        );
      try {
        await take('one', {}, signal(), 'app-advisor');
        await take('two', {});
        await until(() => shown().flat().length === 2);
        expect(shown()).toEqual([['two'], ['one']]);
        botPage = null;
        await take('three', {}, signal(), 'app-advisor');
        await until(() => shown().flat().length === 3);
        expect(shown()).toEqual([['two', 'three'], ['one']]);
      } finally {
        setMainWindowResolver(() => null);
        setBotWindowResolver(() => null);
      }
    });

    it('is not shown when it repeats a secret of the chat', async () => {
      const { windowAgentInterfacePort } =
        await import('../../agent-host-adapters/window-agent-interface-port');
      const { ChatSecretStore, setChatSecretStoreForTests } =
        await import('../../agent-secrets/chat-secret-store');
      const dir = mkdtempSync(join(tmpdir(), 'canopy-suggest-'));
      const mask = (bytes: Buffer): Buffer =>
        Buffer.from(bytes.map((byte) => byte ^ 0x5a));
      const store = new ChatSecretStore({
        filePath: (): string => join(dir, 'chat-secrets.json'),
        auditFilePath: (): string => join(dir, 'audit.jsonl'),
        encryption: {
          available: (): boolean => true,
          encrypt: (text): Buffer => mask(Buffer.from(text, 'utf8')),
          decrypt: (sealed): string => mask(sealed).toString('utf8'),
        },
      });
      const { send, window } = page(1);
      const interfacePort = (): ReturnType<typeof windowAgentInterfacePort> =>
        windowAgentInterfacePort(() => window);
      setChatSecretStoreForTests(store);
      try {
        await store.put(CHAT, { API_TOKEN: 'canary-secret-value' });
        await take('Deploy with canary-secret-value', { interfacePort });
        await take('Now ship it', { interfacePort });
        await until(() => send.mock.calls.length > 0);
        expect(JSON.stringify(send.mock.calls)).toContain('Now ship it');
        expect(JSON.stringify(send.mock.calls)).not.toContain('canary');
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        setChatSecretStoreForTests(null);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is not shown once the preference is off', async () => {
      const {
        agentSessionHostPort,
        hasAgentSessionHostPort,
        configureAgentSessionHostPort,
        resetAgentSessionHostPortForTests,
      } = await import('@canopy/core-runtime/node/agent/session');
      type HostPort = ReturnType<typeof agentSessionHostPort>;
      const real = hasAgentSessionHostPort()
        ? agentSessionHostPort()
        : undefined;
      const { shown, interfacePort } = recorder();
      resetAgentSessionHostPortForTests();
      const off = { promptSuggestionsEnabled: false };
      configureAgentSessionHostPort(
        new Proxy(real ?? standIn<HostPort>({}), {
          get: (port, key): unknown =>
            key === 'readPreferencesFile'
              ? () => Promise.resolve(off)
              : Reflect.get(port, key),
        }),
      );
      try {
        await take('Now ship it', { interfacePort });
        expect(shown).toEqual([]);
      } finally {
        resetAgentSessionHostPortForTests();
        if (real) configureAgentSessionHostPort(real);
      }
    });
  });
}

export function describeDaemonCustodyVouch(): void {
  const describePosix = process.platform === 'win32' ? describe.skip : describe;
  describePosix('a chat turn that the service runs with no app', () => {
    const custody = useDaemonCustody();

    it('runs once on the Claude login, with no lease, until it ends', async () => {
      const { turnCredentials: credentials } = custody().daemon;
      await expect(credentials.attest(BINDING)).resolves.toMatchObject({
        ok: true,
      });
      const { worker, started, finish } = liveWorker();
      const bound = await bind(credentials, worker);
      expect(credentials.forRun('run-v')).toEqual({
        binding: BINDING,
        boundModel: 'opus',
        profile: 'default',
      });
      await expect(bind(credentials, worker, 'run-v2')).rejects.toThrow(
        'no credential its owner vouched for',
      );
      await expect(credentials.attest(BINDING)).resolves.toEqual({
        ok: false,
        reason: 'run_bound',
      });
      expect(started).toEqual(['run-v']);
      finish();
      await bound.result;
      await new Promise((resolve) => setImmediate(resolve));
      expect(credentials.forRun('run-v')).toBeUndefined();
      expect(credentials.size()).toBe(0);
    });

    it.each<
      [
        string,
        string,
        DaemonCustodyOptions,
        Partial<WorkerAgentTurnCredentialBinding>,
      ]
    >([
      [
        'Claude is signed out',
        'owner_refused',
        { status: { authenticated: false } },
        {},
      ],
      [
        'Claude is signed in with an API key',
        'owner_refused',
        { status: { accountKind: 'api_key' } },
        {},
      ],
      [
        'the login could not be checked',
        'owner_refused',
        { status: { probeFailed: true } },
        {},
      ],
      [
        'a key of the user is set beside the login',
        'route_unsupported',
        { environment: { ANTHROPIC_API_KEY: CUSTODY_KEY_CANARY } },
        {},
      ],
      [
        'AI Credits are on',
        'route_unsupported',
        { preferences: { aiCreditsRoutingMode: 'on' } },
        {},
      ],
      [
        'the preferences cannot be read',
        'route_unsupported',
        { preferences: 'unreadable' },
        {},
      ],
      [
        'an organization owns the work',
        'route_unsupported',
        { owner: { kind: 'organization', organizationId: 'org-v' } },
        {},
      ],
      [
        'nobody is known to own the work',
        'route_unsupported',
        { owner: { kind: 'unknown' } },
        {},
      ],
      ['it needs an API key', 'route_unsupported', {}, { route: 'apiKey' }],
      [
        'it needs the account proxy',
        'route_unsupported',
        {},
        { route: 'accountProxy' },
      ],
      [
        'it needs a gateway',
        'route_unsupported',
        {},
        { route: 'modelGateway' },
      ],
      ['it needs AI Credits', 'route_unsupported', {}, { route: 'aiCredits' }],
      [
        'it needs the login of Codex',
        'route_unsupported',
        {},
        { provider: 'codex' },
      ],
    ])(
      'does not start when %s (%s)',
      async (_case, reason, options, binding) => {
        const { turnCredentials: credentials } = custody(options).daemon;
        await expect(
          credentials.attest({ ...BINDING, ...binding }),
        ).resolves.toMatchObject({ ok: false, reason });
        await startsNothing(credentials);
      },
    );

    it('is vouched for by the service alone: no app may become its owner', async () => {
      const { broker, daemon } = custody();
      const emit = jest.fn();
      const subscribe = broker.handlers().streams['worker.agent.hostRequests'];
      type Subscribed = Parameters<typeof subscribe>;
      await expect(
        Promise.resolve(
          subscribe(
            WorkerAgentHostRequestsParamsSchema.parse({
              turnCredentialAttestations: true,
              turnBilling: true,
            }),
            standIn<Subscribed[1]>({}),
            standIn<Subscribed[2]>({ emit, end: () => undefined }),
          ),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      expect(broker.ownerSubscribed()).toBe(false);
      await expect(
        daemon.turnCredentials.attest(BINDING),
      ).resolves.toMatchObject({ ok: true });
      expect(emit).not.toHaveBeenCalled();
    });

    it('does not start once the login is gone, though it was vouched for', async () => {
      const { daemon, signOutOfClaude } = custody();
      const { turnCredentials: credentials } = daemon;
      await expect(credentials.attest(BINDING)).resolves.toMatchObject({
        ok: true,
      });
      await signOutOfClaude();
      const { worker, started } = liveWorker();
      await expect(bind(credentials, worker)).rejects.toThrow(/Claude login/);
      expect(started).toEqual([]);
      expect(credentials.size()).toBe(0);
    });

    it('stops when the person signs out of their account', async () => {
      const { daemon, changeAccount } = custody({ account: custodyAccount() });
      const { turnCredentials: credentials } = daemon;
      await expect(credentials.attest(BINDING)).resolves.toMatchObject({
        ok: true,
      });
      const bound = await bind(credentials, liveWorker().worker);
      changeAccount({ kind: 'inactive' });
      await expect(bound.result).resolves.toMatchObject({
        status: 'cancelled',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(credentials.forRun('run-v')).toBeUndefined();
      expect(credentials.size()).toBe(0);
    });
  });
}
