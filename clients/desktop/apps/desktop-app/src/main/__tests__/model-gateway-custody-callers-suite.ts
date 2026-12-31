import type { saveModelGatewayCredentialInOrder } from '../ipc/settings';
import type { resolveOrgGatewayCredential } from '../agents/ai-credits-routing';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyInstructionOptions,
} from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  agentHostHooks,
  configureAgentHostHooks,
  resetAgentHostHooksForTests,
  type AgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  encodeModelGatewayDocument,
  gatewayUrlFingerprint,
  modelGatewayCredentialKey,
  type ModelGatewayCustody,
  type ModelGatewayCustodyFailure,
  type ModelGatewayDocument,
} from '@canopy/core-runtime/node/vault';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
  CanopyErrorPayloadSchema,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  VAULT_EXECUTION_READ_GRANT,
} from '@canopy/protocol/canopy-core';
import { SettingsOperationError } from '@canopy/protocol/settings';
import { ModelGatewayCredentialSaveResultSchema } from '@canopy/protocol/canopy-core/core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { z } from 'zod';
import type { GatewayValidationCustody } from '../../../../core-daemon/src/gateway-credential-validation';
import { createDaemonEgressPolicy } from '../../../../core-daemon/src/egress-policy';
import { isGatewayValidateBlocked } from '../../../../core-daemon/src/integration-credential-validate';
import { createDaemonModelGatewayCustodyModule } from '../../../../core-daemon/src/integration-model-gateway-custody';
import {
  gatewayEgressDecision,
  type GatewayEgressDecision,
} from '../../../../core-daemon/src/model-gateway-egress';
import { createModelGatewayProbe } from '../../../../core-daemon/src/model-gateway-probe';
import {
  ModelGatewayCustodyUnavailableError,
  resetModelGatewayCustodyAccessForTests,
  setModelGatewayCustodyRouteForTests,
  type ModelGatewayCustodyClient,
} from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import { resetModelGatewayCustodyCallersForTests } from '../canopy-runtime/model-gateway-custody-callers';
import {
  clearCanopyCloudAccount,
  readCanopyCloudAccountWithStatus,
  saveCanopyCloudAccount,
} from '../lib/canopy-cloud-account-store';
import type { ModelGatewayCredentialSaveRun } from '../lib/model-gateway-credential-save-outcome';
import type { GatewayModelEntry } from '@canopy/protocol/llm-gateway';
import type { AiGatewayAction } from '@canopy/agent-actions';
import {
  BOB_GATEWAY_ID,
  HARNESS_ACCOUNT_ID,
  LITELLM_2_GATEWAY_ID,
  LITELLM_GATEWAY_ID,
  SELF_HOSTED_BOB_URL,
  type HarnessGatewayCustody,
  type ModelGatewayHarness,
} from './helpers/model-gateway-credential-harness';
import {
  seed,
  subject,
} from '../../../../../packages/core-runtime/src/node/vault/repository/__tests__/model-gateway-custody-suite';

export interface ModelGatewayCustodyCallersGolden {
  readonly harness: () => ModelGatewayHarness;
  readonly setValidateCustody: (
    custody: GatewayValidationCustody | null,
  ) => void;
  readonly setAccountPolicyUnavailable: (unavailable: boolean) => void;
  readonly setValidateEgress: (
    blocked: ((url: string, configured: boolean) => Promise<boolean>) | null,
  ) => void;
  readonly validate: (input: unknown) => Promise<unknown>;
  readonly invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  readonly resetDeviceStore: () => Promise<void>;
  readonly loadCredential: (
    organizationId: string,
    baseUrl?: string,
    gatewayId?: string,
  ) => Promise<unknown>;
  readonly takeValidations: () => unknown[];
  readonly gatewayUrl: string;
  readonly refusedOrganizationId: string;
  readonly secret: string;
}

interface BrokerRoute {
  resolveToken(): Promise<
    { token: string; credentialVersion?: string } | string | null
  >;
  onCredentialRejected(status: 401 | 403, version?: string): Promise<void>;
}

const DeviceRead = z.object({
  organizationId: z.string(),
  gateway: z.object({ revision: z.string() }).loose().nullable(),
});
const PROBE = 'core.integration.modelGateway.credential.probe';
const OTHER_URL = 'https://other-gateway.example.test';

function withoutTimes(row: unknown): unknown {
  return JSON.parse(
    JSON.stringify(row, (key, value: unknown) =>
      (key === 'updatedAt' || key === 'lastValidatedAt') &&
      typeof value === 'string'
        ? 'time'
        : value,
    ),
  );
}

const hasKey = (row: unknown): boolean =>
  typeof row === 'object' &&
  row !== null &&
  Reflect.get(row, 'hasKey') === true;
const LEASE = 'core.integration.modelGateway.credential.lease';
const STATUS = 'core.integration.modelGateway.credential.status';
const SAVE = 'core.integration.modelGatewayCredential.save';

async function vaultCustody(deviceOrganizationId: string): Promise<{
  readonly custody: ModelGatewayCustody;
  lastErrors(): Promise<(string | undefined)[]>;
  force(failure: ModelGatewayCustodyFailure | null): void;
  holdAccount(): void;
  releaseAccount(): void;
  failDeviceReads(failing: boolean): void;
  seedAccount(document: ModelGatewayDocument): Promise<unknown>;
  writes(): number;
  readonly attached: HarnessGatewayCustody;
  dispose(): void;
}> {
  const target = await subject({ deviceOrganizationId });
  const real = target.custody;
  let forced: ModelGatewayCustodyFailure | null = null;
  let held = false;
  let deviceReadsFail = false;
  async function syncAccount(): Promise<void> {
    if (held) return;
    const read = await readCanopyCloudAccountWithStatus();
    target.cloud.record =
      read.status === 'ok' && read.entry
        ? readCloudAccountRecord(JSON.parse(JSON.stringify(read.entry)))
        : null;
  }
  function guarded<A extends unknown[], R>(
    run: (...args: A) => Promise<R>,
  ): (...args: A) => Promise<R | ModelGatewayCustodyFailure> {
    return async (...args) => {
      if (forced) return forced;
      await syncAccount();
      return run(...args);
    };
  }
  const custody: ModelGatewayCustody = {
    ...real,
    authorize: guarded((input) => real.authorize(input)),
    save: guarded((input) => real.save(input)),
    clear: guarded((input) => real.clear(input)),
    clearForEndpoint: guarded((input) => real.clearForEndpoint(input)),
    clearForRemovedGateway: guarded((input) =>
      real.clearForRemovedGateway(input),
    ),
    listGatewayIds: guarded((input) => real.listGatewayIds(input)),
    claimLegacy: guarded((input) => real.claimLegacy(input)),
    adoptDevice: guarded((input) => real.adoptDevice(input)),
    status: guarded((input) => real.status(input)),
    lease: guarded((input) => real.lease(input)),
    reject: guarded((input) => real.reject(input)),
    probeKey: guarded((input) => real.probeKey(input)),
    readDevice: async (input) =>
      deviceReadsFail
        ? { kind: 'storageUnavailable' }
        : guarded((read: typeof input) => real.readDevice(read))(input),
    updateDevice: guarded((patch, fence) => real.updateDevice(patch, fence)),
    clearDevice: guarded((input) => real.clearDevice(input)),
    recordConflictNotice: guarded((input) => real.recordConflictNotice(input)),
    readKeptAccountChoice: guarded((input) =>
      real.readKeptAccountChoice(input),
    ),
    recordKeptAccountChoice: guarded((input) =>
      real.recordKeptAccountChoice(input),
    ),
  };
  return {
    custody,
    lastErrors: async () =>
      Object.values((await target.accountDocument())?.records ?? {}).map(
        (record) => record.lastError,
      ),
    force: (failure) => {
      forced = failure;
    },
    holdAccount: () => {
      held = true;
    },
    releaseAccount: () => {
      held = false;
    },
    failDeviceReads: (failing) => {
      deviceReadsFail = failing;
    },
    seedAccount: (document) =>
      seed(target, 'model-gateway', encodeModelGatewayDocument(document)),
    writes: () => target.changes.length,
    attached: {
      custody,
      deviceOrganizationId,
      accountDocument: () => target.accountDocument(),
      deviceDocument: () => target.deviceDocument(),
      failDeviceReads: (failing) => {
        deviceReadsFail = failing;
      },
      writes: () => target.changes.length,
    },
    dispose: () => target.dispose(),
  };
}

function describeCustodyRun(run: ModelGatewayCredentialSaveRun): unknown {
  const outcome =
    run.outcome === null
      ? null
      : run.outcome.ok
        ? {
            result: ModelGatewayCredentialSaveResultSchema.parse(
              run.outcome.result,
            ),
          }
        : { error: CanopyErrorPayloadSchema.parse(run.outcome.error) };
  const legacy =
    'error' in run.legacy
      ? {
          rejected:
            run.legacy.error instanceof Error
              ? `${run.legacy.error.name}: ${run.legacy.error.message}`
              : 'none',
        }
      : { resolved: run.legacy.value };
  return { outcome, legacy };
}

export function registerModelGatewayCustodyCallersSuite(
  golden: ModelGatewayCustodyCallersGolden,
): void {
  describe('gateway key callers over the daemon custody (CAN-10598 G-2c)', () => {
    const DEVICE_ORGANIZATION_ID = '5b0f4a42-0d2e-4f64-9b7d-2b1c5e9a7d10';
    let harness: ModelGatewayHarness;
    let state: Awaited<ReturnType<typeof vaultCustody>>;
    let sentSaves: unknown[];
    let admissions: number;
    let loseNextSaveReply = false;
    let restartAfterNextSave = false;
    let daemonEpoch = 1;
    let outcomeUnknownNextSave = false;
    let admissionTimesOut = false;
    let sessionsFail = false;
    let sessionPause: {
      readonly onPaused: () => void;
      readonly released: Promise<void>;
    } | null = null;
    let afterNextLease: (() => Promise<unknown>) | null = null;

    function pauseNextSession(onPaused: () => void): () => Promise<void> {
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      sessionPause = { onPaused, released };
      return async () => {
        release();
        await new Promise((resolve) => setImmediate(resolve));
      };
    }
    const saveKeys: unknown[] = [];
    const sent: string[] = [];

    const daemonSaves: Promise<unknown>[] = [];

    let probeEgress: (baseUrl: string) => Promise<GatewayEgressDecision> = () =>
      Promise.resolve(() => false);

    function custodyRoute(): (params: unknown) => Promise<unknown> {
      const module = createDaemonModelGatewayCustodyModule({
        custody: state.custody,
        probe: createModelGatewayProbe({
          send: (...args) => globalThis.fetch(...args),
        }),
        blockedByEgress: (baseUrl) => probeEgress(baseUrl),
      });
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: module.definitions,
        handlers: module.handlers,
      });
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:model-gateway-custody',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: [
          CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
          VAULT_EXECUTION_READ_GRANT,
          'core.integration.write',
        ],
      };
      type SentOptions =
        | Partial<Pick<CanopyInstructionOptions, 'metadata' | 'signal'>>
        | undefined;
      const callOptions = (options: SentOptions): CanopyInstructionOptions => ({
        caller,
        ...(options?.metadata ? { metadata: options.metadata } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const client = {
        query: async (
          name: string,
          params: unknown,
          options: SentOptions,
        ): Promise<unknown> => {
          sent.push(name);
          const answer = await dispatcher.query(name, params, {
            caller,
            ...(options?.signal ? { signal: options.signal } : {}),
          });

          const leased = name === LEASE ? afterNextLease : null;
          if (leased) {
            afterNextLease = null;
            await leased();
          }
          return answer;
        },
        instruction: async (
          name: string,
          params: unknown,
          options: SentOptions,
        ): Promise<unknown> => {
          sent.push(name);
          if (name !== SAVE)
            return dispatcher.instruction(name, params, callOptions(options));
          sentSaves.push(params);
          const metadata: unknown = options?.metadata;
          saveKeys.push(
            typeof metadata === 'object' && metadata !== null
              ? Reflect.get(metadata, 'idempotencyKey')
              : undefined,
          );
          const signal = options?.signal;
          if (signal?.aborted)
            throw new CanopyOperationError({
              kind: 'cancelled',
              message: 'The operation was cancelled.',
              retry: { kind: 'never' },
            });
          const committed = dispatcher.instruction(
            name,
            params,
            callOptions({ metadata: options?.metadata }),
          );
          daemonSaves.push(committed.catch(() => undefined));
          if (outcomeUnknownNextSave) {
            outcomeUnknownNextSave = false;
            await committed.catch(() => undefined);
            throw new CanopyOperationError({
              kind: 'unavailable',
              code: CANOPY_OUTCOME_UNKNOWN_CODE,
              message: 'The operation may have completed.',
              retry: { kind: 'never' },
            });
          }
          const answer = await (signal
            ? Promise.race([
                committed,
                new Promise<never>((_, reject) => {
                  signal.addEventListener(
                    'abort',
                    () => {
                      reject(
                        new CanopyOperationError({
                          kind: 'unavailable',
                          message:
                            'The response was abandoned; the operation may have completed. Retry with the same idempotency key.',
                          retry: { kind: 'same_idempotency_key' },
                        }),
                      );
                    },
                    { once: true },
                  );
                }),
              ])
            : committed);
          if (loseNextSaveReply) {
            loseNextSaveReply = false;
            throw new ModelGatewayCustodyUnavailableError();
          }
          if (restartAfterNextSave) {
            restartAfterNextSave = false;
            daemonEpoch += 1;
            throw new ModelGatewayCustodyUnavailableError();
          }
          return answer;
        },
        get identity(): { runtimeId: string; daemonEpoch: string } {
          return { runtimeId: 'runtime', daemonEpoch: `epoch-${daemonEpoch}` };
        },
        openStream: (): Promise<unknown> => {
          const frames = new Set<(frame: unknown) => void>();
          const stop = state.custody.onChange((change) => {
            for (const frame of frames)
              frame({ kind: 'item', item: { family: change.family } });
          });
          return Promise.resolve({
            onFrame: (listener: (frame: unknown) => void): (() => void) => {
              frames.add(listener);
              return () => frames.delete(listener);
            },
            close: stop,
          });
        },
        manifest: { has: (): boolean => true },
      };
      setModelGatewayCustodyRouteForTests({
        client: async () => {
          if (sessionsFail) throw new Error('No session for this test');
          const paused = sessionPause;
          sessionPause = null;
          if (paused) {
            paused.onPaused();
            await paused.released;
          }
          return client as unknown as ModelGatewayCustodyClient;
        },
        isLatched: () => false,
        credentialRoute: {
          seedFamily: () => Promise.resolve(),
        },
        admission: () => {
          admissions += 1;
          if (admissionTimesOut) return Promise.resolve(false);
          state.releaseAccount();
          return Promise.resolve(true);
        },
      });
      golden.setValidateCustody({
        served: true,
        authorize: (input) => state.custody.authorize(input),
        readDevice: () => state.custody.readDevice(),
        probe: (params, signal) =>
          dispatcher.instruction(PROBE, params, {
            caller,
            signal,
          }),
      });
      return (params) => dispatcher.instruction(PROBE, params, { caller });
    }

    beforeEach(async () => {
      harness = golden.harness();
      state = await vaultCustody(DEVICE_ORGANIZATION_ID);
      sentSaves = [];
      saveKeys.length = 0;
      sent.length = 0;

      daemonSaves.length = 0;

      admissions = 0;
      loseNextSaveReply = false;
      restartAfterNextSave = false;
      daemonEpoch = 1;
      outcomeUnknownNextSave = false;
      admissionTimesOut = false;
      sessionsFail = false;
      sessionPause = null;
      afterNextLease = null;
      probeEgress = (): Promise<GatewayEgressDecision> =>
        Promise.resolve(() => false);
      custodyRoute();
      golden.harness().useCustody(state.attached);
    });

    afterEach(() => {
      state.dispose();
      golden.harness().useCustody(null);
      golden.setValidateCustody(null);
      golden.setValidateEgress(null);
      resetModelGatewayCustodyAccessForTests();
      resetModelGatewayCustodyCallersForTests();
    });

    async function withPublishedChanges<T>(
      run: (published: string[]) => Promise<T>,
    ): Promise<T> {
      const published: string[] = [];
      let composed: AgentHostHooks | undefined;
      try {
        composed = agentHostHooks();
      } catch {
        composed = undefined;
      }
      resetAgentHostHooksForTests();
      configureAgentHostHooks({
        wakeLock: { acquire: () => undefined, release: () => undefined },
        publishClaudeModSurfacePush: () => undefined,
        publishModelGatewayCredentialChanged: (changed) => {
          published.push(changed);
        },
        tellOfLostDelegateResults: () => Promise.resolve(),
      });
      try {
        return await run(published);
      } finally {
        resetAgentHostHooksForTests();
        if (composed) configureAgentHostHooks(composed);
      }
    }

    async function registeredBrokerRoute(
      register: () => Promise<unknown>,
    ): Promise<BrokerRoute> {
      const { getCodexGatewayProxyService } =
        await import('@canopy/core-runtime/node/agent/providers/codex');
      let route: BrokerRoute | undefined;
      const spy = jest
        .spyOn(getCodexGatewayProxyService(), 'registerRoute')
        .mockImplementation((options) => {
          if (options.daemon === undefined)
            route = {
              resolveToken: options.resolveToken,
              onCredentialRejected: async (status, version): Promise<void> => {
                await options.onCredentialRejected?.(status, version);
              },
            };
          return Promise.resolve({
            routeId: 'route',
            baseUrl: 'http://127.0.0.1:9/route',
          });
        });
      try {
        await register();
      } finally {
        spy.mockRestore();
      }
      if (!route) throw new Error('No broker route was registered');
      return route;
    }

    async function eventually(check: () => boolean): Promise<void> {
      for (let tries = 0; tries < 1000 && !check(); tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      if (!check()) throw new Error('The awaited change never arrived');
    }

    const { secret, gatewayUrl: url } = golden;
    const anyMessage: unknown = expect.any(String);
    const storageFailure: unknown = expect.stringContaining(
      'GatewayCredentialStorageUnavailableError',
    );
    const firstId = LITELLM_GATEWAY_ID,
      secondId = LITELLM_2_GATEWAY_ID;
    const pair = [firstId, secondId];
    const movedUrl = 'https://moved.example.test';

    const readDevice = async (): Promise<z.output<typeof DeviceRead>> =>
      DeviceRead.parse(await golden.invoke(IPC_CHANNELS.localModelGatewayRead));
    const connectDevice = (expectedOrganizationId: string): Promise<unknown> =>
      golden.invoke(IPC_CHANNELS.localModelGatewayConnect, {
        expectedOrganizationId,
        baseUrl: url,
        apiKey: secret,
      });
    async function configureDevice(): Promise<string> {
      const { organizationId, gateway } = await readDevice();
      await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
        expectedOrganizationId: organizationId,
        expectedRevision: gateway?.revision ?? 'absent',
        baseUrl: url,
      });
      return organizationId;
    }
    async function addPersonal(): ReturnType<typeof accountNow> {
      const current = await accountNow();
      state.holdAccount();
      await saveCanopyCloudAccount({
        ...current,
        personalOrganizationId: '77777777-7777-4777-8777-777777777777',
      });
      return current;
    }
    function fingerprint(baseUrl: string): string {
      const value = gatewayUrlFingerprint(baseUrl);
      if (!value) throw new Error('Invalid gateway URL');
      return value;
    }
    const gatewayUrl = (id: string): string =>
      id === BOB_GATEWAY_ID ? SELF_HOSTED_BOB_URL : url;
    const keyOf = (id: string): string => secret + '_' + id.slice(0, 4);
    async function reportGateways(
      organizationId: string,
      order: readonly string[],
      secondUrl = url,
    ): Promise<void> {
      await saveCanopyCloudAccount({
        ...(await accountNow()),
        organizationModelGatewayConfigs: [
          {
            organizationId,
            enabled: true,
            configured: order.length > 0,
            baseUrlFingerprint: fingerprint(url),
            gateways: order.map((gatewayId) => ({
              gatewayId,
              enabled: true,
              baseUrlFingerprint: fingerprint(
                gatewayId === secondId ? secondUrl : gatewayUrl(gatewayId),
              ),
            })),
          },
        ],
      });
    }
    async function list(
      order: readonly string[],
      secondUrl = url,
    ): Promise<string> {
      const id = await harness.useGatewayList(order);
      await reportGateways(id, order, secondUrl);
      return id;
    }
    const unknownSave = {
      outcome: { error: { code: CANOPY_OUTCOME_UNKNOWN_CODE } },
    };
    const rejected401 = { lastError: 'Gateway returned HTTP 401.' };
    type Save = typeof saveModelGatewayCredentialInOrder;
    async function saveKey(
      organizationId: string,
      apiKey = secret,
      options?: Parameters<Save>[1],
      gatewayId?: string,
    ): Promise<ModelGatewayCredentialSaveRun> {
      const { saveModelGatewayCredentialInOrder } =
        await import('../ipc/settings');
      return saveModelGatewayCredentialInOrder(
        {
          organizationId,
          baseUrl: url,
          apiKey,
          ...(gatewayId && { gatewayId }),
        },
        options,
      );
    }
    type Account = Parameters<typeof saveCanopyCloudAccount>[0];
    async function accountNow(): Promise<
      Account & { account: NonNullable<Account['account']> }
    > {
      const read = await readCanopyCloudAccountWithStatus();
      if (read.status !== 'ok' || !read.entry?.account)
        throw new Error('No signed-in account');
      return { ...read.entry, account: read.entry.account };
    }
    async function changedAccount(change: string): Promise<void> {
      const current = await accountNow();
      state.holdAccount();
      await saveCanopyCloudAccount({
        ...current,
        ...(change === 'revoked'
          ? { organizations: [], enforcedSettings: [] }
          : change === 'switched'
            ? { account: { ...current.account, id: 'another-account' } }
            : {
                enforcedSettings: (current.enforcedSettings ?? []).map(
                  (row) => ({
                    ...row,
                    policies: row.policies.map((policy) =>
                      policy.kind === 'model-gateway'
                        ? { ...policy, baseUrl: movedUrl }
                        : policy,
                    ),
                  }),
                ),
              }),
      });
    }
    async function savedOrganization(
      role?: 'MEMBER' | 'OWNER',
    ): Promise<string> {
      const id = await harness.useTarget('organization', role ? { role } : {});
      await saveKey(id);
      return id;
    }
    function gateway(organizationId: string, baseUrl = url): GatewayModelEntry {
      return {
        origin: 'org-gateway',
        organizationId,
        baseUrl,
        modelId: 'org-gateway-model',
        gatewayId: 'anthropic/claude-sonnet-5',
        recommendedHarness: 'claude',
        supportedThinkingLevels: ['off'],
        family: 'claude',
        gatewayOnly: true,
        contextWindow: 200000,
        supportsPromptCaching: true,
        toolSchemaProfile: 'standard',
      };
    }
    async function broker(id: string, baseUrl = url): Promise<BrokerRoute> {
      const routing = await import('../agents/ai-credits-routing');
      return registeredBrokerRoute(() =>
        routing.buildBrokeredOrgGatewayClaudeEnv(
          gateway(id, baseUrl),
          'broker-' + baseUrl,
          url,
        ),
      );
    }
    async function chat(
      organizationId: string,
      aiGatewayId?: string,
    ): ReturnType<typeof resolveOrgGatewayCredential> {
      const routing = await import('../agents/ai-credits-routing');
      return routing.resolveOrgGatewayCredential(
        { ...gateway(organizationId), ...(aiGatewayId && { aiGatewayId }) },
        { kind: 'organization', organizationId },
      );
    }
    async function token(route: BrokerRoute): Promise<string | null> {
      const result = await route.resolveToken();
      return result === null || typeof result === 'string'
        ? result
        : result.token;
    }
    const locked = {
      status: 'unavailable',
      error: new Error('Secure storage is locked'),
      secureStorageFailure: {
        version: 1,
        code: 'SECURE_STORAGE_READ_UNAVAILABLE',
        operation: 'read',
        state: 'locked',
        backend: null,
        retryable: true,
      },
    } as const;
    const unavailable =
      'core.integration.modelGatewayCredential.storageUnavailable';
    const outside =
      'core.integration.modelGatewayCredential.outsideAccountPolicy';
    it('refuses validation without probing outside policy or during a custody outage', async () => {
      async function check(
        organizationId: string,
      ): Promise<{ result: unknown; modelRequests: number }> {
        harness.resetRequests();
        const result = await golden.validate({
          organizationId,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        });
        return { result, modelRequests: harness.modelRequests() };
      }
      const personal = await harness.useTarget('personal');
      state.force({ kind: 'storageUnavailable' });
      const custodyStorage = await check(personal);
      state.force(null);
      await harness.useTarget('organization');
      const custodyRefused = await check(golden.refusedOrganizationId);
      expect(custodyRefused.result).toEqual({
        rejected: 'Error: AI gateway authorization is unavailable',
      });
      expect(custodyStorage.result).toEqual({
        rejected:
          'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
      });
      expect(custodyRefused).toMatchObject({ modelRequests: 0 });
      expect(custodyStorage).toMatchObject({ modelRequests: 0 });
    });

    it('uses fallback validation while the custody answers notSeeded or is not served', async () => {
      const organizationId = await golden.harness().useTarget('personal');
      const rows: unknown[] = [];
      for (const failure of [
        { kind: 'notSeeded' },
        { kind: 'notServed' },
      ] as const) {
        state.force(failure);
        golden.harness().resetRequests();
        rows.push({
          legacy: await golden.validate({
            organizationId,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          }),
          modelRequests: golden.harness().modelRequests(),
        });
      }
      state.force(null);
      const connected = {
        legacy: { resolved: { valid: true, error: null } },
        modelRequests: 1,
      };
      expect(rows).toEqual([connected, connected]);
    });

    it('refuses a validate while the account couldn’t persist a newer policy, with no probe', async () => {
      const personal = await harness.useTarget('personal');
      harness.resetRequests();
      golden.takeValidations();
      golden.setAccountPolicyUnavailable(true);
      try {
        await expect(
          golden.validate({
            organizationId: personal,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          }),
        ).resolves.toMatchObject({
          rejected:
            'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
        });
        expect(golden.takeValidations()).toMatchObject([
          { error: { code: 'core.integration.credential.storageUnavailable' } },
        ]);
        expect(harness.modelRequests()).toBe(0);
      } finally {
        golden.setAccountPolicyUnavailable(false);
      }
    });

    it('validates a switched-off IBM Bob device gateway the Bob way', async () => {
      await golden.resetDeviceStore();
      await harness.useTarget('device');

      const before = await readDevice();
      expect(
        await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
          expectedOrganizationId: before.organizationId,
          expectedRevision: before.gateway?.revision ?? 'absent',
          baseUrl: SELF_HOSTED_BOB_URL,
          kind: 'ibm-bob',
          enabled: false,
        }),
      ).toMatchObject({ ok: true, value: { enabled: false } });
      harness.answerIbmBob('models');
      harness.resetRequests();
      const result = await golden.validate({
        organizationId: before.organizationId,
        baseUrl: SELF_HOSTED_BOB_URL,
        apiKey: golden.secret,
      });
      expect({
        result,
        sent: harness.requests
          .filter((request) => request.url.startsWith(SELF_HOSTED_BOB_URL))
          .map((request) => ({
            url: request.url,
            apiKey: request.headers['x-api-key'] ?? null,
            authorization: request.headers.authorization ?? null,
          })),
      }).toEqual({
        result: { resolved: { valid: true, error: null } },
        sent: [
          {
            url: `${SELF_HOSTED_BOB_URL}/v1/model/info`,
            apiKey: golden.secret,
            authorization: null,
          },
        ],
      });
    });

    it.each([
      { profile: 'local-only', deviceUrl: golden.gatewayUrl },
      { profile: 'self-host', deviceUrl: `${golden.gatewayUrl}:8443` },
    ] as const)(
      'refuses a candidate for a device gateway host a $profile build blocks, with no probe, though the custody probe allows the device host',
      async ({ profile, deviceUrl }) => {
        const dataRoot = await mkdtemp(join(tmpdir(), 'gateway-egress-'));
        try {
          await writeFile(
            join(dataRoot, 'local-only.json'),
            JSON.stringify({ allowedHosts: ['allowed.example.com'] }),
          );
          const egressPolicy = createDaemonEgressPolicy(profile);
          golden.setValidateEgress((url, configured) =>
            isGatewayValidateBlocked(url, configured, dataRoot, egressPolicy),
          );
          probeEgress = (baseUrl): Promise<GatewayEgressDecision> =>
            gatewayEgressDecision(baseUrl, {
              dataRoot,
              egressPolicy,
              serverBaseUrl: null,
            });
          const probe = custodyRoute();
          await golden.resetDeviceStore();
          await harness.useTarget('device');

          const before = DeviceRead.parse(
            await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
          );
          expect(
            await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
              expectedOrganizationId: before.organizationId,
              expectedRevision: before.gateway?.revision ?? 'absent',
              baseUrl: deviceUrl,
            }),
          ).toMatchObject({ ok: true });
          const input = {
            organizationId: before.organizationId,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          };
          harness.resetRequests();
          golden.takeValidations();
          await expect(golden.validate(input)).resolves.toMatchObject({
            resolved: { valid: false },
          });
          expect(golden.takeValidations()).toMatchObject([
            { result: { valid: false, errorKind: 'unreachable' } },
          ]);
          expect(harness.modelRequests()).toBe(0);
          await expect(probe(input)).resolves.toMatchObject({
            status: 'connected',
          });
          expect(harness.modelRequests()).toBe(1);
        } finally {
          await rm(dataRoot, { recursive: true, force: true });
        }
      },
    );

    it('reports a connect’s custody outage, repair and outcome-unknown save as their own settings errors, hosted and device', async () => {
      const { connectDesktopGateway } =
        await import('../services/ai-gateway-settings');
      for (const device of [false, true]) {
        if (device) await golden.resetDeviceStore();
        const target = await harness.useTarget(device ? 'device' : 'personal');
        const id = device ? await configureDevice() : target;
        const connect = (): Promise<unknown> =>
          device
            ? connectDevice(id)
            : connectDesktopGateway(
                harness.hostedSession(),
                'account.settings.ai-gateway.connect',
                { expectedOrganizationId: id, baseUrl: url, apiKey: secret },
              ).catch((error: unknown) => {
                if (error instanceof SettingsOperationError)
                  return error.toPayload();
                throw error;
              });
        async function failure(error: object): Promise<void> {
          const answer = await connect();
          expect(answer).toMatchObject(device ? { ok: false, error } : error);
          expect(JSON.stringify(answer)).not.toContain(secret);
        }
        sessionsFail = true;
        await failure({
          code: 'failed',
          serverCode: 'background_service_unavailable',
        });
        sessionsFail = false;
        state.force({ kind: 'notSeeded' });
        await failure({
          code: 'failed',
          serverCode: MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded,
        });
        state.force(null);
        const writes = state.writes();
        outcomeUnknownNextSave = true;
        await failure({ code: 'uncertain' });
        expect(state.writes()).toBeGreaterThan(writes);
      }
    });

    it('connects an added gateway with saveKey false, probing the candidate once and storing nothing, for a Personal and an OWNER organization', async () => {
      const { connectDesktopGateway: connect } =
        await import('../services/ai-gateway-settings');
      const input = { baseUrl: url, apiKey: secret, saveKey: false };
      for (const personal of [true, false]) {
        const id = await harness.useTarget(
          personal ? 'personal' : 'organization',
          { role: 'OWNER' },
        );
        harness.resetRequests();
        const session = harness.hostedSession();
        const result = personal
          ? await connect(session, 'account.settings.ai-gateway.connect', {
              ...input,
              expectedOrganizationId: id,
            })
          : await connect(session, 'organization.settings.ai-gateway.connect', {
              ...input,
              organizationId: id,
            });
        expect(result).toMatchObject({ status: 'connected' });
        expect(harness.modelRequests()).toBe(1);
      }
      expect(sentSaves).toEqual([]);
      expect(state.writes()).toBe(0);
    });

    it('reports every save code in the typed outcome, notServed and notSeeded included, and the legacy value beside it', async () => {
      const personal = await harness.useTarget('personal');
      const other = 'another-account';
      const changed = { expectedAccountId: other };
      const saved = { action: 'saved', validation: { valid: true } };
      const rejected = {
        action: 'notSaved',
        validation: { valid: false, errorKind: 'unauthorized' },
      };
      const success = { valid: true, error: null };
      const run = async (
        organizationId: string,
        apiKey: string,
        options: Parameters<Save>[1] = {},
      ): Promise<unknown> => {
        harness.resetRequests();
        const result = describeCustodyRun(
          await saveKey(organizationId, apiKey, options),
        );
        expect(JSON.stringify(result)).not.toContain(secret);
        return result;
      };
      for (const [input, result, resolved] of [
        [secret, saved, success],
        ['gw_rejected_key', rejected, { valid: false, error: anyMessage }],
        ['', { action: 'cleared' }, { valid: false, error: null }],
      ] as const) {
        harness.answer(result === rejected ? 401 : 'models');
        expect(await run(personal, input)).toEqual({
          outcome: { result: { organizationId: personal, ...result } },
          legacy: { resolved },
        });
        expect(harness.modelRequests()).toBe(input ? 1 : 0);
      }
      function denied(code: string): object {
        return {
          outcome: {
            error: {
              code: 'core.integration.' + code,
              ...(code.endsWith('outsideAccountPolicy') && {
                kind: 'permission_denied',
              }),
            },
          },
          legacy: { rejected: anyMessage },
        };
      }
      expect(await run(golden.refusedOrganizationId, secret)).toMatchObject(
        denied('modelGatewayCredential.outsideAccountPolicy'),
      );
      expect(harness.modelRequests()).toBe(0);
      expect(await run(personal, secret, changed)).toMatchObject(
        denied('modelGatewayCredential.accountChanged'),
      );
      expect(harness.modelRequests()).toBe(0);
      expect(admissions).toBe(0);
      state.holdAccount();
      await harness.useTarget('personal', { accountId: other });
      expect(await run(personal, secret, changed)).toEqual({
        outcome: { result: { organizationId: personal, ...saved } },
        legacy: { resolved: success },
      });
      expect(admissions).toBe(1);
      expect(harness.modelRequests()).toBe(1);
      await harness.useTarget('personal');
      for (const [kind, code] of [
        ['storageUnavailable', 'modelGatewayCredential.storageUnavailable'],
        ['writeFailed', 'modelGatewayCredential.writeFailed'],
        ['notServed', 'modelGateway.notServed'],
        ['notSeeded', 'modelGateway.notSeeded'],
      ] as const) {
        state.force({ kind });
        expect(await run(personal, secret)).toMatchObject(denied(code));
        expect(harness.modelRequests()).toBe(0);
      }
      state.force(null);
    });

    it('masks account keys and flags a key saved for another URL', async () => {
      for (const target of ['personal', 'organization'] as const) {
        const organizationId = await harness.useTarget(target);
        await saveKey(organizationId);
        const custody = withoutTimes([
          await golden.loadCredential(organizationId, golden.gatewayUrl),
          await golden.loadCredential(organizationId, OTHER_URL),
          await golden.loadCredential(organizationId),
        ]);
        const saved = {
          hasKey: true,
          apiKey: 'present',
          maskedSuffix: '…6789',
          organizationId,
          baseUrlAtSave: golden.gatewayUrl,
          updatedAt: 'time',
          lastValidatedAt: 'time',
          storageAvailable: true,
          notUsedOnThisComputer: true,
        };
        expect(custody).toEqual([
          saved,
          {
            hasKey: false,
            apiKey: '',
            organizationId,
            baseUrlAtSave: '',
            storageAvailable: true,
            keyForOtherUrl: true,
            notUsedOnThisComputer: true,
          },
          saved,
        ]);
        expect(JSON.stringify(custody)).not.toContain(golden.secret);
      }
    });

    it('clears a removed gateway key per scope, and answers a switched account unauthorized', async () => {
      const { clearModelGatewayCredentialForRemovedGateway: clear } =
        await import('../ipc/settings');
      const id = await savedOrganization();
      async function check(
        account: string,
        expected: boolean,
        kept: boolean,
        endpoint?: string,
      ): Promise<void> {
        expect(
          await clear(
            id,
            account,
            endpoint ? fingerprint(endpoint) : undefined,
          ),
        ).toBe(expected);
        expect(hasKey(await golden.loadCredential(id, url))).toBe(kept);
      }
      await check('another-account', false, true);
      await check(HARNESS_ACCOUNT_ID, true, false);
      await check(HARNESS_ACCOUNT_ID, true, false);
      await saveKey(id);
      for (const endpoint of [OTHER_URL, url])
        await check(HARNESS_ACCOUNT_ID, true, true, endpoint);
    });

    it('reads, updates and connects the device gateway over the custody', async () => {
      await golden.resetDeviceStore();
      await harness.useTarget('device');
      const { organizationId, gateway } = await readDevice();
      const expectedRevision = gateway?.revision ?? 'absent';
      const update = (baseUrl: string): Promise<unknown> =>
        golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
          expectedOrganizationId: organizationId,
          expectedRevision,
          baseUrl,
        });
      const updated = await update(url);
      const after = await readDevice();
      const stale = await update(OTHER_URL);
      harness.resetRequests();
      const connected = await connectDevice(organizationId);
      const row = await golden.loadCredential(organizationId, url);
      const results = { updated, after, stale, connected, row };
      expect(JSON.stringify(results)).not.toContain(secret);
      expect(results).toMatchObject({
        updated: { ok: true },
        after: { organizationId, gateway: { baseUrl: url } },
        stale: {
          ok: false,
          error: { status: 409, serverCode: 'stale_revision' },
        },
        connected: { ok: true, value: { status: 'connected' } },
        row: {
          hasKey: true,
          apiKey: 'present',
          maskedSuffix: '…6789',
          organizationId,
          baseUrlAtSave: url,
        },
      });
    });

    it('resends a save whose reply was lost under the same key, and the daemon replays its answer', async () => {
      const settings = await import('../ipc/settings');
      const personal = await harness.useTarget('personal');
      harness.resetRequests();
      loseNextSaveReply = true;
      const run = await settings.saveModelGatewayCredentialInOrder({
        organizationId: personal,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
      expect(describeCustodyRun(run)).toMatchObject({
        outcome: { result: { action: 'saved' } },
        legacy: { resolved: { valid: true, error: null } },
      });
      expect(saveKeys).toHaveLength(2);
      expect(saveKeys[0]).toEqual(anyMessage);
      expect(saveKeys[1]).toBe(saveKeys[0]);
      expect(harness.modelRequests()).toBe(1);
      expect(state.writes()).toBe(1);
    });

    it('never resends a save or a blank-key clear to a daemon that restarted after its reply was lost: outcome-unknown', async () => {
      const id = await harness.useTarget('personal');
      for (const key of [secret, '']) {
        const before = saveKeys.length;
        restartAfterNextSave = true;
        expect(describeCustodyRun(await saveKey(id, key))).toMatchObject(
          unknownSave,
        );
        expect(saveKeys.length - before).toBe(1);
        expect(hasKey(await golden.loadCredential(id, url))).toBe(Boolean(key));
      }
    });

    it('sends no save or blank-key clear while main’s account store is unreadable', async () => {
      const store = await import('../lib/canopy-cloud-account-store');
      const id = await harness.useTarget('personal');
      await saveKey(id);
      state.holdAccount();
      const spy = jest
        .spyOn(store, 'readCanopyCloudAccountWithStatus')
        .mockResolvedValue(locked);
      sentSaves.length = 0;
      harness.resetRequests();
      try {
        for (const key of [secret + '-replacement', '']) {
          expect(describeCustodyRun(await saveKey(id, key))).toMatchObject({
            outcome: { error: { code: unavailable } },
            legacy: {
              rejected: storageFailure,
            },
          });
        }
        expect(sentSaves).toEqual([]);
        expect(harness.modelRequests()).toBe(0);
      } finally {
        spy.mockRestore();
        state.releaseAccount();
      }
      expect(hasKey(await golden.loadCredential(id, url))).toBe(true);
    });

    it('reads the key row and the broker’s lease while main’s account store is unreadable, sending neither, and refuses the device gateway on a corrupt account file', async () => {
      const store = await import('../lib/canopy-cloud-account-store');
      await golden.resetDeviceStore();
      const id = await savedOrganization();
      const route = await broker(id);
      await harness.useTarget('device');
      const device = (await readDevice()).organizationId;
      await connectDevice(device);
      const corrupt = {
        status: 'error',
        error: new Error('Account file is corrupt'),
      } as const;
      const row = (organizationId: string): Promise<unknown> =>
        golden.loadCredential(organizationId, url);
      const empty = { hasKey: false, apiKey: '', storageAvailable: true };
      const failure = { secureStorageFailure: { state: 'locked' } };
      for (const read of [locked, corrupt]) {
        const spy = jest
          .spyOn(store, 'readCanopyCloudAccountWithStatus')
          .mockResolvedValue(read);
        harness.resetRequests();
        sent.length = 0;
        try {
          if (read === locked) {
            expect(await row(id)).toMatchObject({
              organizationId: id,
              ...empty,
              ...failure,
            });
            await expect(route.resolveToken()).rejects.toMatchObject({
              name: 'GatewayCredentialStorageUnavailableError',
            });
          }
          expect(await row(device)).toMatchObject({
            organizationId: device,
            ...empty,
            ...(read === locked && failure),
          });
          const result = describeCustodyRun(
            await saveKey(device, secret + '-replacement'),
          );
          expect(result).toMatchObject({
            outcome: {
              error: { code: read === locked ? unavailable : outside },
            },
            ...(read === corrupt && {
              legacy: { rejected: anyMessage },
            }),
          });
          expect(
            sent.filter((name) => [STATUS, LEASE, SAVE].includes(name)),
          ).toEqual([]);
          expect(harness.modelRequests()).toBe(0);
        } finally {
          spy.mockRestore();
        }
      }
    });

    it('reports a save whose reply was lost after the caller aborted as outcome-unknown, never cancelled, when its resend can’t reach the daemon', async () => {
      const id = await harness.useTarget('personal');
      for (const lost of [false, true]) {
        await saveKey(id, '');
        const controller = new AbortController();
        harness.duringNextModelRequest(() => {
          sessionsFail = lost;
          controller.abort();
        });
        loseNextSaveReply = lost;
        outcomeUnknownNextSave = !lost;
        const before = saveKeys.length;
        const run = await saveKey(id, secret, { signal: controller.signal });
        await Promise.all(daemonSaves);
        sessionsFail = false;
        expect(describeCustodyRun(run)).toMatchObject(unknownSave);
        expect(saveKeys.length - before).toBe(1);
        expect(hasKey(await golden.loadCredential(id, url))).toBe(true);
      }
    });

    it('leases the key for each brokered request and rejects a 401 with that lease’s identity only', async () => {
      const { markOrgGatewayCredentialRejected: reject } =
        await import('../agents/ai-credits-routing');
      const id = await savedOrganization();
      await withPublishedChanges(async (published) => {
        sent.length = 0;
        const first = await chat(id);
        expect(first.apiKey).toBe(secret);
        expect((await chat(id)).credentialVersion).toBe(
          first.credentialVersion,
        );
        expect(sent).toEqual([LEASE, LEASE]);
        await saveKey(id, secret + '_newer');
        const newer = await chat(id);
        await reject(id, 401, first.credentialVersion);
        await reject(id, 403, newer.credentialVersion);
        expect(await state.lastErrors()).toEqual([undefined]);
        await reject(id, 401, newer.credentialVersion);
        expect(await state.lastErrors()).toEqual([rejected401.lastError]);
        await expect(chat(id)).rejects.toThrow();
        expect(published).toEqual([id]);
      });
    });

    it('drops a lease the daemon answered after main’s account switched or signed out, so no request sends the old account’s key', async () => {
      const id = await savedOrganization();
      const route = await broker(id);
      const signedIn = await accountNow();
      const swap = (): Promise<unknown> =>
        saveCanopyCloudAccount({
          ...signedIn,
          account: { ...signedIn.account, id: 'another-account' },
        });
      expect(await token(route)).toBe(secret);
      for (const change of [swap, clearCanopyCloudAccount]) {
        afterNextLease = change;
        expect(await token(route)).toBeNull();
        await saveCanopyCloudAccount(signedIn);
      }
      afterNextLease = swap;
      await expect(chat(id)).rejects.toThrow();
      await saveCanopyCloudAccount(signedIn);
      expect(await token(route)).toBe(secret);
    });

    it.each([
      ['MEMBER', 'revoked'],
      ['MEMBER', 'moved'],
      ['OWNER', 'moved'],
    ] as const)(
      'refuses every lease caller once main’s account drops a %s’s gateway (%s), the daemon’s copy stale',
      async (role, change) => {
        const id = await savedOrganization(role);
        const route = await broker(id);
        const before = await accountNow();
        async function allowed(): Promise<void> {
          expect(await token(route)).toBe(secret);
          expect((await chat(id)).apiKey).toBe(secret);
        }
        await allowed();
        await changedAccount(change);
        expect(await token(route)).toBeNull();
        await expect(chat(id)).rejects.toThrow();
        state.releaseAccount();
        await saveCanopyCloudAccount(before);
        await allowed();
      },
    );

    it('refuses a device lease once main’s same account gains a Personal organization, the daemon’s copy stale', async () => {
      const { leaseModelGatewayCredential: lease } =
        await import('../canopy-runtime/model-gateway-custody-callers');
      await harness.useTarget('organization');
      const id = await configureDevice();
      await saveKey(id);
      expect((await lease(id, url))?.token).toBe(secret);
      await addPersonal();
      expect((await lease(id, url))?.token ?? null).toBeNull();
      state.releaseAccount();
    });

    it.each([
      ['MEMBER', 'revoked', 'refused'],
      ['MEMBER', 'moved', 'refused'],
      ['OWNER', 'revoked', 'refused'],
      ['OWNER', 'moved', 'saved'],
      ['MEMBER', 'switched', 'accountChanged'],
    ] as const)(
      'authorizes a %s’s save on main’s account before any probe once it changes (%s), the daemon’s copy stale: %s',
      async (role, change, expected) => {
        const id = await savedOrganization(role);
        const signedIn = await accountNow();
        await changedAccount(change);
        harness.resetRequests();
        sentSaves.length = 0;
        try {
          const result = describeCustodyRun(
            await saveKey(id, secret + '-replacement', {
              expectedAccountId: signedIn.account.id,
            }),
          );
          const allowed = expected === 'saved';
          expect(result).toMatchObject(
            allowed
              ? { legacy: { resolved: { valid: true, error: null } } }
              : {
                  outcome: {
                    error: {
                      code:
                        expected === 'refused'
                          ? outside
                          : 'core.integration.modelGatewayCredential.accountChanged',
                    },
                  },
                  legacy: { rejected: anyMessage },
                },
          );
          expect(harness.modelRequests()).toBe(allowed ? 1 : 0);
          expect(sentSaves).toHaveLength(allowed ? 1 : 0);
        } finally {
          state.releaseAccount();
          await saveCanopyCloudAccount(signedIn);
        }
      },
    );

    it('refuses a device save before any probe once main’s same account gains a Personal organization, the daemon’s copy stale', async () => {
      await harness.useTarget('organization');
      const id = await configureDevice();
      const current = await addPersonal();
      harness.resetRequests();
      try {
        expect(describeCustodyRun(await saveKey(id))).toMatchObject({
          outcome: { error: { code: outside } },
          legacy: { rejected: anyMessage },
        });
        expect(sentSaves).toEqual([]);
        expect(harness.modelRequests()).toBe(0);
      } finally {
        state.releaseAccount();
        await saveCanopyCloudAccount(current);
      }
    });

    it('leases a gateway main’s account has just granted after one admission wait, the daemon’s copy stale', async () => {
      const id = await savedOrganization();
      const current = await accountNow();
      for (const granted of [true, false]) {
        await saveCanopyCloudAccount({
          ...current,
          organizations: [],
          enforcedSettings: [],
        });
        await golden.loadCredential(id, url);
        state.holdAccount();
        if (granted) await saveCanopyCloudAccount(current);
        sent.length = admissions = 0;
        if (granted) expect((await chat(id)).apiKey).toBe(secret);
        else await expect(chat(id)).rejects.toThrow();
        expect(sent.filter((name) => name === LEASE)).toHaveLength(
          granted ? 2 : 1,
        );
        expect(admissions).toBe(granted ? 1 : 0);
        state.releaseAccount();
      }
    });

    it('answers the org-gateway broker’s per-request key: none, each request’s own lease, a rotated key, and a 401 for the current key only', async () => {
      await withPublishedChanges(async (published) => {
        const id = await harness.useTarget('organization');
        await saveKey(id, '');
        const route = await broker(id);
        const slash = await broker(id, url + '/');
        expect(await token(route)).toBeNull();
        await saveKey(id);
        async function lease(): Promise<{
          token: string;
          credentialVersion?: string;
        }> {
          const answer = await route.resolveToken();
          if (
            !answer ||
            typeof answer === 'string' ||
            !answer.credentialVersion
          )
            throw new Error('Missing lease version');
          return answer;
        }
        sent.length = 0;
        const first = await lease();
        expect(first.token).toBe(secret);
        expect(await lease()).toEqual(first);
        expect(sent.filter((name) => name === LEASE)).toHaveLength(2);
        expect(await token(slash)).toBe(secret);
        const next = secret + '_rotated';
        await saveKey(id, next);
        const current = await lease();
        expect(current.token).toBe(next);
        expect(current.credentialVersion).not.toBe(first.credentialVersion);
        await route.onCredentialRejected(401, first.credentialVersion);
        expect(await token(route)).toBe(next);
        await route.onCredentialRejected(403, current.credentialVersion);
        expect(await token(route)).toBe(next);
        await route.onCredentialRejected(401, current.credentialVersion);
        expect(await token(route)).toBeNull();
        expect(await golden.loadCredential(id, url)).toMatchObject(rejected401);
        await route.onCredentialRejected(401, current.credentialVersion);
        expect(published).toHaveLength(2);
      });
    });

    it('rejects the leased key for a caller that names no gateway, and for its organization id reported in another case', async () => {
      const routing = await import('../agents/ai-credits-routing');
      const LETTERED_ORGANIZATION_ID = 'abcdef12-3456-4789-8abc-def012345678';
      const useLetteredOrganization = async (): Promise<string> => {
        const harnessId = await harness.useTarget('organization');
        const read = await readCanopyCloudAccountWithStatus();
        if (read.status !== 'ok' || !read.entry)
          throw new Error('No account to rename the organization in');
        await saveCanopyCloudAccount({
          ...read.entry,
          organizations: read.entry.organizations?.map((organization) =>
            organization.id === harnessId
              ? { ...organization, id: LETTERED_ORGANIZATION_ID }
              : organization,
          ),
          enforcedSettings: read.entry.enforcedSettings?.map((enforced) =>
            enforced.organizationId === harnessId
              ? { ...enforced, organizationId: LETTERED_ORGANIZATION_ID }
              : enforced,
          ),
        });
        harness.grantHostedRole(LETTERED_ORGANIZATION_ID, { role: 'MEMBER' });
        return LETTERED_ORGANIZATION_ID;
      };

      for (const named of [
        LETTERED_ORGANIZATION_ID,
        LETTERED_ORGANIZATION_ID.toUpperCase(),
      ]) {
        await withPublishedChanges(async (published) => {
          const id = await useLetteredOrganization();
          await saveKey(id);
          const { credentialVersion } = await chat(id);
          await routing.markOrgGatewayCredentialRejected(
            named,
            401,
            credentialVersion,
          );
          expect(await golden.loadCredential(id, url)).toMatchObject({
            organizationId: id,
            apiKey: 'present',
            ...rejected401,
          });
          expect(published).toEqual([id]);
        });
      }
    });

    it('rejects a non-default gateway’s leased key for a caller that names no gateway', async () => {
      const routing = await import('../agents/ai-credits-routing');
      await withPublishedChanges(async (published) => {
        const id = await harness.useGatewayList(pair);
        for (const gid of pair) await saveKey(id, keyOf(gid), {}, gid);
        const leased = await chat(id, secondId);
        expect(leased.apiKey).toBe(keyOf(secondId));
        await routing.markOrgGatewayCredentialRejected(
          id,
          401,
          leased.credentialVersion,
        );
        const first = await golden.loadCredential(id, url, firstId);
        expect(first).toMatchObject({ hasKey: true });
        expect(first).not.toMatchObject(rejected401);
        expect(await golden.loadCredential(id, url, secondId)).toMatchObject(
          rejected401,
        );
        expect(published).toHaveLength(1);
      });
    });

    it('clears a removed gateway’s keys and the key of a gateway that left its URL', async () => {
      const {
        clearModelGatewayCredentialForRemovedGateway: clear,
        saveModelGatewayCredentialInOrder: save,
      } = await import('../ipc/settings');
      const all = [...pair, BOB_GATEWAY_ID];
      const id = await harness.useGatewayList(all);
      for (const gatewayId of all)
        await save({
          organizationId: id,
          gatewayId,
          baseUrl: gatewayUrl(gatewayId),
          apiKey: keyOf(gatewayId),
          ...(gatewayId === BOB_GATEWAY_ID ? { kind: 'ibm-bob' } : {}),
        });
      async function keys(): Promise<boolean[]> {
        await list(all);
        const result = [];
        for (const gatewayId of all)
          result.push(
            hasKey(
              await golden.loadCredential(id, gatewayUrl(gatewayId), gatewayId),
            ),
          );
        return result;
      }
      const removed = { gatewayId: BOB_GATEWAY_ID, removed: true } as const;
      expect(await keys()).toEqual([true, true, true]);
      await list(pair);
      expect(await clear(id, 'another-account', undefined, removed)).toBe(true);
      expect(await keys()).toEqual([true, true, true]);
      await list(pair);
      expect(await clear(id, HARNESS_ACCOUNT_ID, undefined, removed)).toBe(
        true,
      );
      expect(await keys()).toEqual([true, true, false]);
      for (const gatewayId of [secondId, firstId]) {
        await list([firstId]);
        expect(
          await clear(id, HARNESS_ACCOUNT_ID, fingerprint(url), {
            gatewayId,
            wasDefault: gatewayId === firstId,
          }),
        ).toBe(true);
        expect(await keys()).toEqual([true, false, false]);
      }
    });

    it('keeps the egress guard’s device hosts once primed, and the last hosts over an unreadable read', async () => {
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const {
        primeModelGatewayDeviceHosts: prime,
        getCachedModelGatewayDeviceHosts: cached,
      } = callers;
      await golden.resetDeviceStore();
      await harness.useTarget('device');
      state.force({ kind: 'storageUnavailable' });
      await prime();
      expect(cached()).toEqual([]);
      state.force(null);
      resetModelGatewayCustodyCallersForTests();
      await prime();
      for (const baseUrl of [url, OTHER_URL]) {
        const { organizationId, gateway } = await readDevice();
        await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
          expectedOrganizationId: organizationId,
          expectedRevision: gateway?.revision ?? 'absent',
          baseUrl,
        });
        await eventually(() => cached()[0] === new URL(baseUrl).hostname);
        expect(cached()).toEqual([new URL(baseUrl).hostname]);
      }
      await prime();
      state.force({ kind: 'storageUnavailable' });
      await expect(
        callers.readModelGatewayDeviceSnapshot('account-uncached-device-read'),
      ).rejects.toMatchObject({
        name: 'GatewayCredentialStorageUnavailableError',
      });
      state.force(null);
      expect(cached()).toEqual([new URL(OTHER_URL).hostname]);
    });

    it('reads and updates the device gateway through the agent action’s device backend', async () => {
      const { executeDesktopAiGateway } =
        await import('../agent-actions/desktop-ai-gateway');
      const prompts = await import('../approvals/prompt-bridge');
      const allow = { kind: 'decision', decision: { behavior: 'allow' } };
      const approvals = jest
        .spyOn(prompts, 'requestApprovalDecision')
        .mockResolvedValue(
          allow as unknown as Awaited<
            ReturnType<typeof prompts.requestApprovalDecision>
          >,
        );
      const call = {
        scope: { workspaceId: 'w', worktreeId: 't', chatId: 'c' },
        host: { settingsWindow: () => ({}) },
      } as unknown as Parameters<typeof executeDesktopAiGateway>[1];
      const run = (action: AiGatewayAction): Promise<unknown> =>
        executeDesktopAiGateway(action, call).then(
          (value) => ({ value }),
          (error: unknown) => ({
            refused: error instanceof Error ? error.message : 'none',
          }),
        );
      const Read = z.object({
        value: z
          .object({ scope: z.object({ expectedOrganizationId: z.string() }) })
          .loose(),
      });
      try {
        await golden.resetDeviceStore();
        await harness.useTarget('device');
        const get = (expectedOrganizationId?: string): Promise<unknown> =>
          run({
            type: 'settings.ai_gateway.get',
            scope: {
              kind: 'personal',
              ...(expectedOrganizationId ? { expectedOrganizationId } : {}),
            },
          });
        const first = await get();
        const organizationId =
          Read.parse(first).value.scope.expectedOrganizationId;
        const update = (
          expectedRevision: string,
          baseUrl: string,
        ): Promise<unknown> =>
          run({
            type: 'settings.ai_gateway.update',
            scope: { kind: 'personal', expectedOrganizationId: organizationId },
            expectedRevision,
            patch: { baseUrl, displayName: 'Device gateway' },
          });
        const staleScope = await get('5b0f4a42-0d2e-4f64-9b7d-2b1c5e9a7d99');
        const updated = await update('absent', golden.gatewayUrl);
        const after = await get(organizationId);
        const staleRevision = await update('absent', OTHER_URL);
        expect({
          first,
          staleScope,
          updated,
          after,
          staleRevision,
        }).toMatchObject({
          first: {
            value: { scope: { expectedOrganizationId: organizationId } },
          },
          staleScope: { refused: 'Stale gateway scope' },
          updated: { value: { status: 'updated', organizationId } },
          after: {
            value: {
              gateway: {
                organizationId,
                baseUrl: golden.gatewayUrl,
                displayName: 'Device gateway',
              },
            },
          },
          staleRevision: { refused: 'Stale gateway revision' },
        });
      } finally {
        approvals.mockRestore();
      }
    });

    async function listPersonalGateways(
      organizationId: string,
      order: readonly string[],
    ): Promise<void> {
      const read = await readCanopyCloudAccountWithStatus();
      if (read.status !== 'ok' || !read.entry)
        throw new Error('No account to list gateways for');
      const gateways = order.map((gatewayId) => ({
        organizationId,
        kind: 'model-gateway' as const,
        gatewayId,
        displayName: `Gateway ${gatewayId.slice(0, 4)}`,
        baseUrl: golden.gatewayUrl,
        gatewayKind: 'litellm' as const,
        models: [
          {
            id: `personal-${gatewayId.slice(0, 4)}`,
            gatewayId: 'anthropic/claude-opus-5.5',
            harness: 'claude' as const,
            label: 'Personal model',
            contextWindow: 200000,
            supportedThinkingLevels: ['off' as const],
            toolSchemaProfile: 'standard' as const,
          },
        ],
        enforced: false,
        promptCachePassthrough: true,
      }));
      const [first] = gateways;
      await saveCanopyCloudAccount({
        ...read.entry,
        capabilities: [AI_GATEWAY_LIST_CAPABILITY],
        personalModelGateways: gateways,
        ...(first ? { personalModelGateway: first } : {}),
        personalModelGatewayConfig: {
          organizationId,
          enabled: first !== undefined,
          baseUrl: first?.baseUrl ?? null,
        },
      });
    }

    it('names a legacy key for its gateway and lists the Personal gateways holding keys for the stale-key cleanup', async () => {
      const { startModelGatewayStaleKeyCleanup } =
        await import('../lib/model-gateway-stale-key-cleanup');

      const id = await harness.useTarget('personal');
      await saveKey(id, secret + '_legacy');
      await listPersonalGateways(id, pair);
      await saveKey(id, secret + '_second', {}, secondId);
      const passes: unknown[][] = [];
      let current: unknown[] = [];
      const stop = startModelGatewayStaleKeyCleanup({
        clear: (endpoint) => {
          current.push(endpoint);
          return Promise.resolve('settled');
        },
        readPersonalGatewayList: () =>
          Promise.reject(new Error('Not read by this pass')),
        onPassSettled: () => {
          passes.push(current);
          current = [];
        },
      });
      try {
        await eventually(() => passes.length > 0);
        await listPersonalGateways(id, [secondId]);
        await eventually(() => passes.length > 1);
      } finally {
        stop();
      }

      expect(passes).toMatchObject([
        [],
        [
          {
            accountId: HARNESS_ACCOUNT_ID,
            organizationId: id,
            gatewayId: firstId,
            removedGateway: true,
            confirmRemoval: true,
          },
        ],
      ]);
      await listPersonalGateways(id, [secondId, firstId]);
      expect(await golden.loadCredential(id, url, firstId)).toMatchObject({
        hasKey: true,
        maskedSuffix: '…gacy',
      });
      expect(await golden.loadCredential(id, url, secondId)).toMatchObject({
        hasKey: true,
        maskedSuffix: '…cond',
      });
    });

    async function deviceGatewayToMigrate(options: {
      hostedUrl: string | null;
      onWrite?: () => Promise<void>;
    }): Promise<{
      personal: string;
      device: { revision: string; baseUrl: string | null };
      writes: unknown[];
      hostedReads(): number;
      restore(): void;
    }> {
      await golden.resetDeviceStore();
      await harness.useTarget('device');
      const DeviceRead = z.object({
        organizationId: z.string(),
        gateway: z
          .object({ revision: z.string(), baseUrl: z.string().nullable() })
          .loose()
          .nullable(),
      });
      await connectDevice(await configureDevice());
      const { gateway } = DeviceRead.parse(
        await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
      );
      if (!gateway) throw new Error('No device gateway to migrate');
      const personal = await harness.useTarget('personal');
      const { getAccountOrganizationSettingsService } =
        await import('../services/account-organization-settings-host');
      const service = getAccountOrganizationSettingsService();
      type Read = Awaited<ReturnType<typeof service.read>>;
      type Write = Awaited<ReturnType<typeof service.write>>;
      const read = jest.spyOn(service, 'read').mockResolvedValue({
        ok: true,
        result: {
          gateway:
            options.hostedUrl === null
              ? null
              : {
                  ...gateway,
                  organizationId: personal,
                  baseUrl: options.hostedUrl,
                  revision: 'account-revision',
                },
        },
      } as unknown as Read);
      const writes: unknown[] = [];
      const write = jest
        .spyOn(service, 'write')
        .mockImplementation(async (request) => {
          await options.onWrite?.();
          writes.push(request.input);
          return { ok: true, result: {} } as unknown as Write;
        });
      return {
        personal,
        device: gateway,
        writes,
        hostedReads: () => read.mock.calls.length,
        restore: () => {
          read.mockRestore();
          write.mockRestore();
        },
      };
    }

    async function deviceGatewayNow(): Promise<unknown> {
      const read = z
        .object({
          gateway: z.object({ baseUrl: z.string() }).loose().nullable(),
        })
        .parse(await golden.invoke(IPC_CHANNELS.localModelGatewayRead));
      return read.gateway === null
        ? null
        : {
            baseUrl: read.gateway.baseUrl,
            displayName: read.gateway.displayName,
          };
    }

    it('adopts the device key on a move to the account, clearing the device copy only at the revision the move read', async () => {
      const migration =
        await import('../services/local-model-gateway-migration');
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const moved = await deviceGatewayToMigrate({ hostedUrl: null });
      const account = {
        hasKey: true,
        apiKey: 'present',
        maskedSuffix: '…6789',
        organizationId: moved.personal,
        baseUrlAtSave: golden.gatewayUrl,
      };
      try {
        await migration.chooseLocalModelGatewayMigration('device', 'absent');
        expect(moved.writes).toMatchObject([
          {
            expectedOrganizationId: moved.personal,
            expectedRevision: 'absent',
            baseUrl: golden.gatewayUrl,
          },
        ]);
        await expect(
          golden.loadCredential(moved.personal, golden.gatewayUrl),
        ).resolves.toMatchObject(account);
        await expect(deviceGatewayNow()).resolves.toBeNull();
      } finally {
        moved.restore();
      }
      const edited = await deviceGatewayToMigrate({
        hostedUrl: null,
        onWrite: async () => {
          const patch = {
            expectedOrganizationId: DEVICE_ORGANIZATION_ID,
            expectedRevision: edited.device.revision,
            displayName: 'Edited meanwhile',
          };
          await callers.updateModelGatewayDevice(patch);
        },
      });
      try {
        await migration.chooseLocalModelGatewayMigration('device', 'absent');
        await expect(
          golden.loadCredential(edited.personal, golden.gatewayUrl),
        ).resolves.toMatchObject({
          ...account,
          organizationId: edited.personal,
        });
        await expect(deviceGatewayNow()).resolves.toMatchObject({
          baseUrl: golden.gatewayUrl,
          displayName: 'Edited meanwhile',
        });
      } finally {
        edited.restore();
      }
    });

    it('shows the conflict notice once per device revision and keeps the account’s gateway once chosen', async () => {
      const migration =
        await import('../services/local-model-gateway-migration');
      const { BrowserWindow } = await import('electron');
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const access =
        await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
      let keptReads = 0;
      let noticeRecords = 0;
      const readDevice = callers.readModelGatewayDeviceSnapshot;
      const recordChoice = access.recordDeviceModelGatewayChoiceInDaemon;
      const spies = [
        jest
          .spyOn(callers, 'readModelGatewayDeviceSnapshot')
          .mockImplementation((...args) =>
            readDevice(...args).finally(() => {
              if (args[0] !== undefined) keptReads += 1;
            }),
          ),
        jest
          .spyOn(access, 'recordDeviceModelGatewayChoiceInDaemon')
          .mockImplementation((...args) =>
            recordChoice(...args).finally(() => {
              if (args[0].choice === 'conflictNotice') noticeRecords += 1;
            }),
          ),
      ];
      const macrotask = (): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, 0));
      const flowOf = async (): Promise<unknown> => {
        const conflict = await deviceGatewayToMigrate({
          hostedUrl: OTHER_URL,
        });
        const notices: string[] = [];
        const live = (): boolean => false;
        const focused = {
          isDestroyed: live,
          webContents: {
            isDestroyed: live,
            isCrashed: live,
            mainFrame: { isDestroyed: live, detached: false },
            send: (channel: string): void => {
              if (channel === IPC_CHANNELS.localModelGatewayMigrationConflict)
                notices.push(channel);
            },
          },
        };
        const focus = jest
          .spyOn(BrowserWindow, 'getFocusedWindow')
          .mockReturnValue(
            focused as unknown as ReturnType<
              typeof BrowserWindow.getFocusedWindow
            >,
          );
        const pass = async (): Promise<number> => {
          const asked = focus.mock.calls.length;
          const kept = keptReads;
          const recorded = noticeRecords;
          const stop = migration.startLocalModelGatewayMigration();
          try {
            await eventually(() => keptReads > kept);
            await macrotask();
            if (focus.mock.calls.length > asked) {
              await eventually(() => noticeRecords > recorded);
              await macrotask();
            }
          } finally {
            stop();
          }
          return focus.mock.calls.length - asked;
        };
        try {
          const first = { asked: await pass(), notices: notices.length };
          const again = { asked: await pass(), notices: notices.length };
          await migration.chooseLocalModelGatewayMigration(
            'account',
            'account-revision',
          );
          const kept = { asked: await pass(), notices: notices.length };
          return { first, again, kept, device: await deviceGatewayNow() };
        } finally {
          focus.mockRestore();
          conflict.restore();
        }
      };
      let custody: unknown;
      try {
        custody = await flowOf();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(custody).toMatchObject({
        first: { asked: 1, notices: 1 },
        again: { asked: 1, notices: 1 },
        kept: { asked: 0, notices: 1 },
        device: { baseUrl: golden.gatewayUrl },
      });
    });

    it('keeps the migration unsettled when the daemon moved the key but kept the device copy, and clears that copy on its next pass', async () => {
      const migration =
        await import('../services/local-model-gateway-migration');
      const access =
        await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
      const moved = await deviceGatewayToMigrate({
        hostedUrl: golden.gatewayUrl,
      });
      const adopt = access.adoptDeviceModelGatewayCredentialInDaemon;
      const answers: unknown[] = [];
      const spy = jest
        .spyOn(access, 'adoptDeviceModelGatewayCredentialInDaemon')
        .mockImplementation(async (input) => {
          const answer = await adopt(
            answers.length === 0
              ? { ...input, deviceRevision: 'superseded' }
              : input,
          );
          answers.push(answer);
          return answer;
        });
      const stop = migration.startLocalModelGatewayMigration();
      try {
        await eventually(() => answers.length > 1);
      } finally {
        stop();
        spy.mockRestore();
        moved.restore();
      }
      expect({
        answers,
        account: withoutTimes(
          await golden.loadCredential(moved.personal, golden.gatewayUrl),
        ),
        device: await deviceGatewayNow(),
      }).toMatchObject({
        answers: [
          { key: 'adopted', deviceCleared: false },
          { key: 'exists', deviceCleared: true },
        ],
        account: { hasKey: true },
        device: null,
      });
    }, 20_000);

    it('cancels a save aborted before it is sent, and reports a sent save as the daemon stored it', async () => {
      const id = await harness.useTarget('personal');
      for (const step of ['beforeSave', 'session', 'probe']) {
        await saveKey(id, '');
        const controller = new AbortController();
        const abort = (): void => controller.abort();
        const sent = step === 'probe';
        if (sent) harness.duringNextModelRequest(abort);
        const before = sentSaves.length;
        const session: { resume?: () => Promise<void> } = {};
        const run = await saveKey(id, secret, {
          signal: controller.signal,
          beforeSave: () => {
            if (step === 'beforeSave') abort();
            if (step === 'session') session.resume = pauseNextSession(abort);
            return Promise.resolve();
          },
        });
        await session.resume?.();
        await Promise.all(daemonSaves);
        expect(describeCustodyRun(run)).toMatchObject({
          outcome: sent
            ? { result: { action: 'saved' } }
            : {
                error: {
                  code: 'core.integration.modelGatewayCredential.cancelled',
                },
              },
        });
        expect(sentSaves.length - before).toBe(sent ? 1 : 0);
        expect(hasKey(await golden.loadCredential(id, url))).toBe(sent);
      }
    });

    it('rejects only the key a request leased when two gateways’ keys carry the same time, as imported keys can', async () => {
      const routing = await import('../agents/ai-credits-routing');
      const id = await harness.useGatewayList(pair);
      const updatedAt = '2026-12-18T00:00:00.000Z';
      const record = (
        gatewayId: string,
      ): ModelGatewayDocument['records'][string] => ({
        accountId: HARNESS_ACCOUNT_ID,
        organizationId: id,
        gatewayId,
        apiKey: keyOf(gatewayId),
        baseUrlAtSave: url,
        updatedAt,
      });
      await state.seedAccount({
        version: 2,
        records: {
          [modelGatewayCredentialKey(HARNESS_ACCOUNT_ID, id)]: record(firstId),
          [modelGatewayCredentialKey(HARNESS_ACCOUNT_ID, id, secondId)]:
            record(secondId),
        },
      });
      const row = (gid: string): Promise<unknown> =>
        golden.loadCredential(id, url, gid);
      for (const gid of pair)
        expect(await row(gid)).toMatchObject({ updatedAt });
      await withPublishedChanges(async (published) => {
        const first = await chat(id, firstId);
        const second = await chat(id, secondId);
        expect(first.apiKey).toBe(keyOf(firstId));
        expect(second.apiKey).toBe(keyOf(secondId));
        expect(second.credentialVersion).not.toBe(first.credentialVersion);
        await routing.markOrgGatewayCredentialRejected(
          id,
          401,
          first.credentialVersion,
        );
        expect(await row(firstId)).toMatchObject(rejected401);
        expect(
          z
            .object({ lastError: z.string().nullish() })
            .parse(await row(secondId)).lastError ?? null,
        ).toBeNull();
        expect((await chat(id, secondId)).apiKey).toBe(second.apiKey);
        expect(published).toHaveLength(1);
      });
    });

    it('names a legacy key for the default the account named before a default change, not the daemon’s newer one', async () => {
      const { startModelGatewayStaleKeyCleanup } =
        await import('../lib/model-gateway-stale-key-cleanup');
      const personal = await harness.useTarget('personal', {
        accountId: 'acct-claim-custody',
      });
      await saveKey(personal, secret + '_legacy');
      await listPersonalGateways(personal, [
        LITELLM_GATEWAY_ID,
        LITELLM_2_GATEWAY_ID,
      ]);
      state.force({ kind: 'storageUnavailable' });
      const restore = (): void => state.force(null);
      let passes = 0;
      const stop = startModelGatewayStaleKeyCleanup({
        clear: () => Promise.resolve('settled'),
        readPersonalGatewayList: () =>
          Promise.reject(new Error('Not read by this pass')),
        onPassSettled: () => {
          passes += 1;
        },
      });
      try {
        await eventually(() => passes > 0);
        restore();
        await listPersonalGateways(personal, [
          LITELLM_2_GATEWAY_ID,
          LITELLM_GATEWAY_ID,
        ]);
        await eventually(() => passes > 1);
      } finally {
        stop();
      }
      for (const gatewayId of [LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID]) {
        const key = await golden.loadCredential(
          personal,
          golden.gatewayUrl,
          gatewayId,
        );
        expect(key).toMatchObject({
          organizationId: personal,
          gatewayId,
          ...(gatewayId === LITELLM_GATEWAY_ID
            ? { hasKey: true, apiKey: 'present', maskedSuffix: '…gacy' }
            : { hasKey: false, apiKey: '' }),
        });
      }
    });

    it.each([
      ['left its URL', false],
      ['was removed', true],
    ] as const)(
      'clears the key of a gateway that %s once the daemon’s account catches up, after one admission wait',
      async (_label, removed) => {
        const { clearModelGatewayCredentialForRemovedGateway: clear } =
          await import('../ipc/settings');
        const id = await list(pair);
        await saveKey(id, secret, {}, secondId);
        expect(await state.lastErrors()).toHaveLength(1);
        state.holdAccount();
        await list(removed ? [firstId] : pair, movedUrl);
        admissions = 0;
        expect(
          await clear(
            id,
            HARNESS_ACCOUNT_ID,
            removed ? undefined : fingerprint(url),
            removed
              ? { gatewayId: secondId, removed: true }
              : { gatewayId: secondId, wasDefault: false },
          ),
        ).toBe(true);
        expect(admissions).toBe(1);
        expect(await state.lastErrors()).toEqual([]);
      },
    );

    it('keeps a moved gateway’s key cleanup pending while an admission times out with the daemon’s account behind, and clears it at the next account change', async () => {
      const { startModelGatewayStaleKeyCleanup } =
        await import('../lib/model-gateway-stale-key-cleanup');
      const organizationId = await harness.useGatewayList(pair);
      const report = (order: readonly string[]): Promise<void> =>
        reportGateways(organizationId, order);
      await report(pair);
      await saveKey(organizationId, secret, {}, secondId);

      expect(await state.lastErrors()).toHaveLength(1);
      let passes = 0;
      const stop = startModelGatewayStaleKeyCleanup({
        readPersonalGatewayList: () =>
          Promise.reject(new Error('Not read for an organization gateway')),
        onPassSettled: () => {
          passes += 1;
        },
      });
      try {
        await eventually(() => passes > 0);
        state.holdAccount();
        admissionTimesOut = true;
        admissions = 0;
        await report([LITELLM_GATEWAY_ID]);
        await eventually(() => passes > 1);
        const unconfirmed = {
          admissions,
          keys: (await state.lastErrors()).length,
        };
        admissionTimesOut = false;
        await report([LITELLM_GATEWAY_ID]);
        await eventually(() => passes > 2);
        expect({
          unconfirmed,
          keys: (await state.lastErrors()).length,
        }).toEqual({ unconfirmed: { admissions: 1, keys: 1 }, keys: 0 });
      } finally {
        stop();
      }
    });

    it('re-reads key rows for each organization main’s account names on every custody change, a write main never heard back from included', async () => {
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const access =
        await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
      const organizationId = await savedOrganization();
      const published: string[] = [];
      const stop = callers.subscribeModelGatewayCustodyKeyChanges((changed) => {
        published.push(changed);
      });
      try {
        await eventually(
          () =>
            published.includes(organizationId) &&
            published.includes(DEVICE_ORGANIZATION_ID),
        );
        published.length = 0;
        await access.clearModelGatewayCredentialInDaemon({
          scope: 'gateway',
          organizationId,
        });
        await eventually(() => published.includes(organizationId));
        expect(published).not.toContain(DEVICE_ORGANIZATION_ID);
      } finally {
        stop();
      }
    });

    it('shows a Personal gateway’s models once the custody reports the key an outcome-unknown save stored, as a save that returned does', async () => {
      const settings = await import('../ipc/settings');
      const { setCurrentModelGatewayAccount, refreshPersonalGatewayKey } =
        await import('../lib/model-gateway-state');
      const { loadCanopyCloudAccount } =
        await import('../lib/canopy-cloud-account-store');
      const { listOrgGatewayModelsForOrganization } =
        await import('@canopy/desktop-shared/lib/org-model-gateway');
      const { AI_GATEWAY_MODELS } =
        await import('@canopy/desktop-shared/types');
      const personal = await harness.useTarget('personal');
      await listPersonalGateways(personal, [LITELLM_GATEWAY_ID]);
      const shown = (): number =>
        listOrgGatewayModelsForOrganization(AI_GATEWAY_MODELS, personal).length;
      setCurrentModelGatewayAccount(await loadCanopyCloudAccount());
      await refreshPersonalGatewayKey();
      const before = shown();
      const stop = settings.startModelGatewayCustodyKeyChangeBroadcasts();
      try {
        outcomeUnknownNextSave = true;
        const run = await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          gatewayId: LITELLM_GATEWAY_ID,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        });
        await Promise.all(daemonSaves);
        await eventually(() => shown() > 0);
        const rejection = 'error' in run.legacy ? run.legacy.error : null;
        expect({
          before,
          outcome: run.outcome,
          rejected: rejection instanceof Error ? rejection.message : null,
        }).toEqual({
          before: 0,
          outcome: null,
          rejected: 'The operation may have completed.',
        });
      } finally {
        stop();
        setCurrentModelGatewayAccount(null);
        await refreshPersonalGatewayKey();
      }
    });

    it('answers a URL with repeated /v1 segments, at the one endpoint it resolves to: a member and a Personal owner each probe the policy endpoint once, and a member is refused with no probe at another path on that origin (CAN-10708)', async () => {
      const probedOf = async (
        target: 'organization' | 'personal',
        baseUrl: string,
      ): Promise<unknown> => {
        const organizationId = await harness.useTarget(target);
        harness.answer('models');
        harness.resetRequests();
        golden.takeValidations();
        const legacy = await golden.validate({
          organizationId,
          baseUrl,
          apiKey: golden.secret,
        });
        const origin = new URL(golden.gatewayUrl).origin;
        return {
          legacy,
          typed: golden.takeValidations(),
          probed: harness.requests
            .map((request) => new URL(request.url))
            .filter((url) => url.origin === origin)
            .map((url) => url.pathname),
        };
      };
      const repeated = `${golden.gatewayUrl}/v1/v1`;
      const elsewhere = `${golden.gatewayUrl}/elsewhere/v1/v1`;
      for (const target of ['organization', 'personal'] as const)
        await expect(probedOf(target, repeated)).resolves.toMatchObject({
          legacy: { resolved: { valid: true } },
          typed: [{ result: { valid: true } }],
          probed: ['/v1/models'],
        });
      await expect(probedOf('organization', elsewhere)).resolves.toMatchObject({
        typed: [
          {
            error: { code: 'core.integration.credential.outsideAccountPolicy' },
          },
        ],
        probed: [],
      });
    });

    it('classifies an organization the account names as hosted while the device family is unreadable, so OpenCode still leases its key; a device route still fails', async () => {
      const { isModelGatewayDeviceRoute: device } =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const id = await savedOrganization();
      state.failDeviceReads(true);
      try {
        expect(await device(id.toUpperCase())).toBe(false);
        expect((await chat(id)).apiKey).toBe(secret);
        for (const other of [
          DEVICE_ORGANIZATION_ID,
          golden.refusedOrganizationId,
        ])
          await expect(device(other)).rejects.toThrow();
      } finally {
        state.failDeviceReads(false);
      }
      expect(await device(id)).toBe(false);
      expect(await device(DEVICE_ORGANIZATION_ID)).toBe(true);
    });

    it('drops the device hosts when the re-read after a reported device change fails, and restores them from the next good read', async () => {
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');

      await golden.resetDeviceStore();
      await harness.useTarget('device');
      await callers.primeModelGatewayDeviceHosts();
      const before = await readDevice();
      await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
        expectedOrganizationId: before.organizationId,
        expectedRevision: before.gateway?.revision ?? 'absent',
        baseUrl: golden.gatewayUrl,
      });
      const hostOf = (url: string): string => new URL(url).hostname;
      await eventually(
        () =>
          callers.getCachedModelGatewayDeviceHosts()[0] ===
          hostOf(golden.gatewayUrl),
      );
      const configured = DeviceRead.parse(
        await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
      );
      state.failDeviceReads(true);
      await callers.updateModelGatewayDevice({
        expectedOrganizationId: configured.organizationId,
        expectedRevision: configured.gateway?.revision ?? 'absent',
        baseUrl: OTHER_URL,
      });
      await eventually(
        () => callers.getCachedModelGatewayDeviceHosts().length === 0,
      );
      state.failDeviceReads(false);
      const soon = callers.getCachedModelGatewayDeviceHosts();
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 6_000);
      try {
        callers.getCachedModelGatewayDeviceHosts();
        await eventually(
          () =>
            callers.getCachedModelGatewayDeviceHosts()[0] === hostOf(OTHER_URL),
        );
      } finally {
        clock.mockRestore();
      }
      expect({
        soon,
        restored: callers.getCachedModelGatewayDeviceHosts(),
      }).toEqual({ soon: [], restored: [hostOf(OTHER_URL)] });
    });
  });
}
