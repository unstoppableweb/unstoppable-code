// CAN-10598 (G-2c): main's AI gateway key callers with the owned-custody
// const on, called by the CAN-8608 golden. The daemon's custody module runs
// in-process behind main's access module (its client seam), over G-2a's
// custody on a real vault store, and probes through the harness's recording
// fetch. Each scenario's legacy value and typed outcome are read where the
// const-off golden reads them.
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
import type { ModelGatewayCredentialPort } from '@canopy/core-runtime/node/github';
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
import {
  createCustodyGatewayValidationPort,
  type GatewayValidationPort,
} from '../../../../core-daemon/src/gateway-credential-validation';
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
  type ModelGatewayHarness,
} from './helpers/model-gateway-credential-harness';
import {
  seed,
  subject,
} from '../../../../../packages/core-runtime/src/node/vault/repository/__tests__/model-gateway-custody-suite';

export interface ModelGatewayCustodyCallersGolden {
  readonly harness: () => ModelGatewayHarness;
  /** Flips main's `MODEL_GATEWAY_OWNED_CUSTODY` for every caller. */
  readonly setOwnedCustody: (on: boolean) => void;
  /** Wraps the daemon's validate port, or restores today's with null. */
  readonly setValidatePort: (
    wrap:
      | ((legacy: GatewayValidationPort) => ModelGatewayCredentialPort)
      | null,
  ) => void;
  /** The daemon's account read keeps its record, marked `policyUnavailable`. */
  readonly setAccountPolicyUnavailable: (unavailable: boolean) => void;
  /** The daemon's validate egress refusal; null allows every target. */
  readonly setValidateEgress: (
    blocked: ((url: string, configured: boolean) => Promise<boolean>) | null,
  ) => void;
  readonly validate: (input: unknown) => Promise<unknown>;
  /** A registered IPC handler's answer. */
  readonly invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  /** Removes main's device gateway file, as a fresh install has none. */
  readonly resetDeviceStore: () => Promise<void>;
  /** The key row's IPC read (`modelGatewayLoadCredential`). */
  readonly loadCredential: (
    organizationId: string,
    baseUrl?: string,
    gatewayId?: string,
  ) => Promise<unknown>;
  /** The validate dispatches' typed records since the last call. */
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

const PROBE = 'core.integration.modelGateway.credential.probe';
const OTHER_URL = 'https://other-gateway.example.test';

/** A key row's times as present or absent: each save stamps its own. */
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
const REJECT = 'core.integration.modelGateway.credential.reject';
const SAVE = 'core.integration.modelGatewayCredential.save';

/**
 * G-2a's custody over a real vault store (the G-1 fixture's subject), its
 * Cloud account read from main's own account store before each call. A
 * forced failure answers first.
 */
async function vaultCustody(deviceOrganizationId: string): Promise<{
  readonly custody: ModelGatewayCustody;
  /** The account document's saved keys' last errors, in record order. */
  lastErrors(): Promise<(string | undefined)[]>;
  force(failure: ModelGatewayCustodyFailure | null): void;
  /**
   * Keeps the daemon's account record as it is now, as one whose
   * provisioning hasn't caught up with main's store, until released.
   */
  holdAccount(): void;
  releaseAccount(): void;
  /** Fails only the device reads, writes still landing, while set. */
  failDeviceReads(failing: boolean): void;
  /** Imports an account document as main's seed does, its times kept. */
  seedAccount(document: ModelGatewayDocument): Promise<unknown>;
  /** Committed writes since the subject opened. */
  writes(): number;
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
    dispose: () => target.dispose(),
  };
}

/** One save run as the golden reads it, the custody's own payloads included. */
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
    let state: Awaited<ReturnType<typeof vaultCustody>>;
    let sentSaves: unknown[];
    /** Each family main seeded, in order. */
    let seeds: string[];
    let admissions: number;
    /** When set, the next save's reply is lost after the daemon answered it. */
    let loseNextSaveReply = false;
    /** When set, the daemon restarts after running the next save, its reply lost. */
    let restartAfterNextSave = false;
    /** The daemon process's epoch; a restart moves it. */
    let daemonEpoch = 1;
    /** When set, the next save answers outcome-unknown once the daemon ran it. */
    let outcomeUnknownNextSave = false;
    /** When set, each admission wait times out, the account still held. */
    let admissionTimesOut = false;
    /** When set, no session can be acquired. */
    let sessionsFail = false;
    /** When set, the next session acquisition runs `onPaused`, then waits. */
    let sessionPause: {
      readonly onPaused: () => void;
      readonly released: Promise<void>;
    } | null = null;
    /** Runs once the daemon answered the next lease, before main reads it. */
    let afterNextLease: (() => Promise<unknown>) | null = null;

    /** Pauses the next session acquisition; the result resumes it. */
    function pauseNextSession(onPaused: () => void): () => Promise<void> {
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      sessionPause = { onPaused, released };
      return async () => {
        release();
        // The resumed acquisition's continuation is microtasks only.
        await new Promise((resolve) => setImmediate(resolve));
      };
    }
    /** Keys each sent save carried. */
    const saveKeys: unknown[] = [];
    /** Every custody operation main sent, in order. */
    const sent: string[] = [];
    /** Every custody query answered, in order. */
    const answered: string[] = [];
    /** Each save the daemon ran, settled whether or not main kept waiting. */
    const daemonSaves: Promise<unknown>[] = [];

    /** The custody probe's egress decision; a default build's unless set. */
    let probeEgress: (baseUrl: string) => Promise<GatewayEgressDecision> = () =>
      Promise.resolve(() => false);

    /** Routes main to a fresh custody module; returns its probe op. */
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
        // A query's deadline metadata is the session's; the dispatcher has none.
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
          answered.push(name);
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
          // As the session client: a save sent is never cancelled on the
          // daemon (no cancel exists for it), and an abort abandons only the
          // reply, for a resend under the same key.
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
        // The events stream, as the daemon's: each committed custody write.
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
        ownedCustody: true,
        credentialRoute: {
          seedFamily: (family) => {
            seeds.push(family);
            return Promise.resolve();
          },
        },
        // The admission wait is the account provisioning landing, unless it
        // times out first.
        admission: () => {
          admissions += 1;
          if (admissionTimesOut) return Promise.resolve(false);
          state.releaseAccount();
          return Promise.resolve(true);
        },
      });
      golden.setValidatePort((legacy) =>
        createCustodyGatewayValidationPort(
          {
            served: true,
            authorize: (input) => state.custody.authorize(input),
            readDevice: () => state.custody.readDevice(),
            probe: (params, signal) =>
              dispatcher.instruction(PROBE, params, {
                caller,
                signal,
              }),
          },
          legacy,
        ),
      );
      return (params) => dispatcher.instruction(PROBE, params, { caller });
    }

    beforeEach(async () => {
      state = await vaultCustody(DEVICE_ORGANIZATION_ID);
      sentSaves = [];
      saveKeys.length = 0;
      sent.length = 0;
      answered.length = 0;
      daemonSaves.length = 0;
      seeds = [];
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
      golden.setOwnedCustody(true);
    });

    afterEach(() => {
      state.dispose();
      golden.setOwnedCustody(false);
      golden.setValidatePort(null);
      golden.setValidateEgress(null);
      resetModelGatewayCustodyAccessForTests();
      resetModelGatewayCustodyCallersForTests();
    });

    /** Runs `run` with the agent host hooks recording each key change. */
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
      });
      try {
        return await run(published);
      } finally {
        resetAgentHostHooksForTests();
        if (composed) configureAgentHostHooks(composed);
      }
    }

    /** The route a broker registration hands the gateway proxy. */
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

    /** Waits for a change the custody's events deliver asynchronously. */
    async function eventually(check: () => boolean): Promise<void> {
      for (let tries = 0; tries < 1000 && !check(); tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      // A wait that ran out fails here, never passes on a stale value.
      if (!check()) throw new Error('The awaited change never arrived');
    }

    async function validateRows(
      organizationId: string,
    ): Promise<{ rows: unknown[]; modelRequests: number[] }> {
      const harness = golden.harness();
      const rows: unknown[] = [];
      const modelRequests: number[] = [];
      const cases: readonly (readonly [
        string,
        string,
        Parameters<ModelGatewayHarness['answer']>[0],
      ])[] = [
        [golden.gatewayUrl, golden.secret, 'models'],
        [golden.gatewayUrl, golden.secret, 401],
        [golden.gatewayUrl, golden.secret, 500],
        [golden.gatewayUrl, golden.secret, 'offline'],
        ['not a url', golden.secret, 'models'],
        [golden.gatewayUrl, '', 'models'],
        [golden.gatewayUrl, '   ', 'models'],
      ];
      for (const [baseUrl, apiKey, answer] of cases) {
        harness.answer(answer);
        harness.resetRequests();
        golden.takeValidations();
        rows.push({
          legacy: await golden.validate({ organizationId, baseUrl, apiKey }),
          typed: golden.takeValidations(),
        });
        modelRequests.push(harness.modelRequests());
      }
      harness.answer('models');
      return { rows, modelRequests };
    }

    it('validates with the legacy bytes: one probe per validate, none for an unusable URL or a blank key', async () => {
      const organizationId = await golden.harness().useTarget('personal');
      golden.setOwnedCustody(false);
      golden.setValidatePort(null);
      const legacy = await validateRows(organizationId);
      custodyRoute();
      golden.setOwnedCustody(true);
      const custody = await validateRows(organizationId);
      expect(custody.rows).toEqual(legacy.rows);
      expect(custody.modelRequests).toEqual([1, 1, 1, 1, 0, 0, 0]);
      expect(legacy.modelRequests).toEqual(custody.modelRequests);
    });

    it('keeps the legacy rejections for a target outside the policy and unavailable storage, with no probe', async () => {
      const harness = golden.harness();
      await harness.useTarget('organization');
      const refusedOf = async (): Promise<unknown> => {
        harness.resetRequests();
        golden.takeValidations();
        const legacy = await golden.validate({
          organizationId: golden.refusedOrganizationId,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        });
        return {
          legacy,
          typed: golden.takeValidations(),
          modelRequests: harness.modelRequests(),
        };
      };
      const personal = await harness.useTarget('personal');
      const storageOf = async (fail: () => () => void): Promise<unknown> => {
        harness.resetRequests();
        golden.takeValidations();
        const restore = fail();
        try {
          const legacy = await golden.validate({
            organizationId: personal,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          });
          return {
            legacy,
            typed: golden.takeValidations(),
            modelRequests: harness.modelRequests(),
          };
        } finally {
          restore();
        }
      };
      const custodyStorage = await storageOf(() => {
        state.force({ kind: 'storageUnavailable' });
        return (): void => state.force(null);
      });
      await harness.useTarget('organization');
      const custodyRefused = await refusedOf();
      golden.setOwnedCustody(false);
      golden.setValidatePort(null);
      const legacyRefused = await refusedOf();
      await harness.useTarget('personal');
      const legacyStorage = await storageOf(() =>
        harness.failSecureStorageReads(),
      );
      expect(custodyRefused).toEqual(legacyRefused);
      expect(custodyStorage).toEqual(legacyStorage);
      expect(custodyRefused).toMatchObject({ modelRequests: 0 });
      expect(custodyStorage).toMatchObject({ modelRequests: 0 });
    });

    it('falls back to today’s validate while the custody answers notSeeded or is not served', async () => {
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

    it('refuses a validate while the account couldn’t persist a newer policy, as today’s validate does, with no probe', async () => {
      const harness = golden.harness();
      const personal = await harness.useTarget('personal');
      const refusedOf = async (): Promise<unknown> => {
        harness.resetRequests();
        golden.takeValidations();
        golden.setAccountPolicyUnavailable(true);
        try {
          return {
            legacy: await golden.validate({
              organizationId: personal,
              baseUrl: golden.gatewayUrl,
              apiKey: golden.secret,
            }),
            typed: golden.takeValidations(),
            modelRequests: harness.modelRequests(),
          };
        } finally {
          golden.setAccountPolicyUnavailable(false);
        }
      };
      const custody = await refusedOf();
      golden.setOwnedCustody(false);
      golden.setValidatePort(null);
      const legacy = await refusedOf();
      expect(custody).toEqual(legacy);
      expect(custody).toMatchObject({
        legacy: { rejected: expect.any(String) as unknown },
        modelRequests: 0,
      });
    });

    it('validates a switched-off IBM Bob device gateway the Bob way, as today’s validate does', async () => {
      const harness = golden.harness();
      await golden.resetDeviceStore();
      await harness.useTarget('device');
      const DeviceRead = z.object({
        organizationId: z.string(),
        gateway: z.object({ revision: z.string() }).loose().nullable(),
      });
      const before = DeviceRead.parse(
        await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
      );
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

    // Local-only refuses the device host outright; self-host exempts only
    // the configured URL, not another port on the device gateway's host.
    it.each([
      { profile: 'local-only', deviceUrl: golden.gatewayUrl },
      { profile: 'self-host', deviceUrl: `${golden.gatewayUrl}:8443` },
    ] as const)(
      'refuses a candidate for a device gateway host a $profile build blocks, with no probe, as today’s validate does, though the custody probe allows the device host',
      async ({ profile, deviceUrl }) => {
        const harness = golden.harness();
        const dataRoot = await mkdtemp(join(tmpdir(), 'gateway-egress-'));
        try {
          await writeFile(
            join(dataRoot, 'local-only.json'),
            JSON.stringify({ allowedHosts: ['allowed.example.com'] }),
          );
          // The daemon's own egress rules, neither stubbed to allow.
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
          const DeviceRead = z.object({
            organizationId: z.string(),
            gateway: z.object({ revision: z.string() }).loose().nullable(),
          });
          const configure = async (): Promise<string> => {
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
            return before.organizationId;
          };
          const refusedOf = async (
            organizationId: string,
          ): Promise<unknown> => {
            harness.resetRequests();
            golden.takeValidations();
            return {
              legacy: await golden.validate({
                organizationId,
                baseUrl: golden.gatewayUrl,
                apiKey: golden.secret,
              }),
              typed: golden.takeValidations(),
              modelRequests: harness.modelRequests(),
            };
          };
          const deviceOrganizationId = await configure();
          const custody = await refusedOf(deviceOrganizationId);
          // The custody probe's own decision allows the device host: only
          // the validate's refusal kept the candidate from it.
          harness.resetRequests();
          await expect(
            probe({
              organizationId: deviceOrganizationId,
              baseUrl: golden.gatewayUrl,
              apiKey: golden.secret,
            }),
          ).resolves.toMatchObject({ status: 'connected' });
          expect(harness.modelRequests()).toBe(1);
          golden.setOwnedCustody(false);
          golden.setValidatePort(null);
          const legacy = await refusedOf(await configure());
          expect(custody).toEqual(legacy);
          expect(custody).toMatchObject({
            legacy: { resolved: { valid: false } },
            modelRequests: 0,
          });
        } finally {
          await rm(dataRoot, { recursive: true, force: true });
        }
      },
    );

    it('reports a connect’s custody outage, repair and outcome-unknown save as their own settings errors, hosted and device', async () => {
      const harness = golden.harness();
      const { connectDesktopGateway } =
        await import('../services/ai-gateway-settings');
      const settingsPayload = (error: unknown): unknown =>
        error instanceof SettingsOperationError
          ? error.toPayload()
          : `unexpected: ${String(error)}`;
      // Each prepares its target, then returns its connect.
      const connects = {
        hosted: async (): Promise<() => Promise<unknown>> => {
          const personal = await harness.useTarget('personal');
          return () =>
            connectDesktopGateway(
              harness.hostedSession(),
              'account.settings.ai-gateway.connect',
              {
                expectedOrganizationId: personal,
                baseUrl: golden.gatewayUrl,
                apiKey: golden.secret,
              },
            ).then((value) => ({ value }), settingsPayload);
        },
        device: async (): Promise<() => Promise<unknown>> => {
          await golden.resetDeviceStore();
          await harness.useTarget('device');
          const before = z
            .object({
              organizationId: z.string(),
              gateway: z.object({ revision: z.string() }).nullable(),
            })
            .parse(await golden.invoke(IPC_CHANNELS.localModelGatewayRead));
          await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
            expectedOrganizationId: before.organizationId,
            expectedRevision: before.gateway?.revision ?? 'absent',
            baseUrl: golden.gatewayUrl,
          });
          return () =>
            golden.invoke(IPC_CHANNELS.localModelGatewayConnect, {
              expectedOrganizationId: before.organizationId,
              baseUrl: golden.gatewayUrl,
              apiKey: golden.secret,
            });
        },
      };
      const rows: Record<string, unknown> = {};
      for (const [path, prepare] of Object.entries(connects)) {
        const connect = await prepare();
        sessionsFail = true;
        try {
          rows[`${path} outage`] = await connect();
        } finally {
          sessionsFail = false;
        }
        state.force({ kind: 'notSeeded' });
        try {
          rows[`${path} repair`] = await connect();
        } finally {
          state.force(null);
        }
        const writes = state.writes();
        outcomeUnknownNextSave = true;
        rows[`${path} outcome unknown`] = {
          answer: await connect(),
          // The daemon stored the key whose reply main never had.
          stored: state.writes() > writes,
        };
      }
      const outage = {
        code: 'failed',
        serverCode: 'background_service_unavailable',
        message: 'Background service is unavailable for AI gateway keys.',
      };
      const repair = {
        code: 'failed',
        serverCode: MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded,
        message:
          "Couldn't load AI gateway keys on this computer. Unlock secure storage if asked, then try again.",
      };
      const uncertain = { code: 'uncertain' };
      expect(rows).toEqual({
        'hosted outage': outage,
        'hosted repair': repair,
        'hosted outcome unknown': { answer: uncertain, stored: true },
        'device outage': { ok: false, error: outage },
        'device repair': { ok: false, error: repair },
        'device outcome unknown': {
          answer: { ok: false, error: uncertain },
          stored: true,
        },
      });
    });

    it('connects an added gateway with saveKey false, probing the candidate once and storing nothing, for a Personal and an OWNER organization', async () => {
      const harness = golden.harness();
      const { connectDesktopGateway } =
        await import('../services/ai-gateway-settings');
      const rows: Record<string, unknown> = {};
      const personal = await harness.useTarget('personal');
      harness.resetRequests();
      rows.personal = {
        result: await connectDesktopGateway(
          harness.hostedSession(),
          'account.settings.ai-gateway.connect',
          {
            expectedOrganizationId: personal,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
            saveKey: false,
          },
        ),
        modelRequests: harness.modelRequests(),
      };
      const owned = await harness.useTarget('organization', { role: 'OWNER' });
      harness.resetRequests();
      rows.owner = {
        result: await connectDesktopGateway(
          harness.hostedSession(),
          'organization.settings.ai-gateway.connect',
          {
            organizationId: owned,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
            saveKey: false,
          },
        ),
        modelRequests: harness.modelRequests(),
      };
      expect(rows).toEqual({
        personal: {
          result: expect.objectContaining({ status: 'connected' }) as unknown,
          modelRequests: 1,
        },
        owner: {
          result: expect.objectContaining({ status: 'connected' }) as unknown,
          modelRequests: 1,
        },
      });
      expect(sentSaves).toEqual([]);
      expect(state.writes()).toBe(0);
    });

    it('probes a new key twice on connect and saves it once through the keyed save', async () => {
      const harness = golden.harness();
      const { connectDesktopGateway } =
        await import('../services/ai-gateway-settings');
      const organizationId = await harness.useTarget('organization', {
        role: 'ADMIN',
      });
      harness.resetRequests();
      const result = await connectDesktopGateway(
        harness.hostedSession(),
        'organization.settings.ai-gateway.connect',
        {
          organizationId,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        },
      );
      expect(result).toMatchObject({ status: 'connected' });
      expect(harness.modelRequests()).toBe(2);
      expect(sentSaves).toHaveLength(1);
      expect(state.writes()).toBe(1);
      // A reconnect without a key re-probes the saved key once, saving nothing.
      harness.resetRequests();
      await expect(
        connectDesktopGateway(
          harness.hostedSession(),
          'organization.settings.ai-gateway.connect',
          { organizationId, baseUrl: golden.gatewayUrl },
        ),
      ).resolves.toMatchObject({ status: 'connected' });
      expect(harness.modelRequests()).toBe(1);
      expect(sentSaves).toHaveLength(1);
    });

    it('reports every save code in the typed outcome, notServed and notSeeded included, and the legacy value beside it', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const personal = await harness.useTarget('personal');
      const save = async (
        input: { organizationId: string; apiKey: string },
        options: Parameters<
          typeof settings.saveModelGatewayCredentialInOrder
        >[1] = {},
      ): Promise<unknown> => {
        harness.resetRequests();
        const run = await settings.saveModelGatewayCredentialInOrder(
          { ...input, baseUrl: golden.gatewayUrl },
          options,
        );
        return {
          run: describeCustodyRun(run),
          modelRequests: harness.modelRequests(),
        };
      };
      const rows: Record<string, unknown> = {};
      rows.saved = await save({
        organizationId: personal,
        apiKey: golden.secret,
      });
      harness.answer(401);
      rows.notSaved = await save({
        organizationId: personal,
        apiKey: 'gw_rejected_key',
      });
      harness.answer('models');
      rows.cleared = await save({ organizationId: personal, apiKey: '' });
      rows.outside = await save({
        organizationId: golden.refusedOrganizationId,
        apiKey: golden.secret,
      });
      rows.accountChanged = await save(
        { organizationId: personal, apiKey: golden.secret },
        { expectedAccountId: 'another-account' },
      );
      const admitted = admissions;
      for (const kind of [
        'storageUnavailable',
        'writeFailed',
        'notServed',
        'notSeeded',
      ] as const) {
        state.force({ kind });
        rows[kind] = await save({
          organizationId: personal,
          apiKey: golden.secret,
        });
      }
      state.force(null);
      const code = (value: string): unknown => ({
        outcome: {
          error: expect.objectContaining({
            code: `core.integration.${value}`,
          }) as unknown,
        },
        legacy: { rejected: expect.any(String) as unknown },
      });
      expect(rows).toEqual({
        saved: {
          run: {
            outcome: {
              result: {
                organizationId: personal,
                action: 'saved',
                validation: { valid: true },
              },
            },
            legacy: { resolved: { valid: true, error: null } },
          },
          modelRequests: 1,
        },
        notSaved: {
          run: {
            outcome: {
              result: {
                organizationId: personal,
                action: 'notSaved',
                validation: { valid: false, errorKind: 'unauthorized' },
              },
            },
            legacy: {
              resolved: {
                valid: false,
                error: 'The gateway rejected this API key.',
              },
            },
          },
          modelRequests: 1,
        },
        cleared: {
          run: {
            outcome: {
              result: { organizationId: personal, action: 'cleared' },
            },
            legacy: { resolved: { valid: false, error: null } },
          },
          modelRequests: 0,
        },
        outside: {
          run: code('modelGatewayCredential.outsideAccountPolicy'),
          modelRequests: 0,
        },
        accountChanged: {
          run: code('modelGatewayCredential.accountChanged'),
          modelRequests: 0,
        },
        storageUnavailable: {
          run: code('modelGatewayCredential.storageUnavailable'),
          modelRequests: 0,
        },
        writeFailed: {
          run: code('modelGatewayCredential.writeFailed'),
          modelRequests: 0,
        },
        notServed: {
          run: code('modelGateway.notServed'),
          modelRequests: 0,
        },
        notSeeded: {
          run: code('modelGateway.notSeeded'),
          modelRequests: 0,
        },
      });
      // A changed account waits for admission once, then answers; notSeeded
      // seeds both families once, then is the repair error.
      // The save's analytics status read and the save itself each seed both
      // families once.
      expect(admitted).toBe(1);
      expect(seeds).toEqual([
        'model-gateway',
        'local-model-gateway',
        'model-gateway',
        'local-model-gateway',
      ]);
      // Main's own payloads for the codes it has.
      expect(rows.outside).toMatchObject({
        run: {
          outcome: {
            error: {
              kind: 'permission_denied',
              message: "The account's policy does not cover this credential.",
            },
          },
        },
      });
      expect(rows.writeFailed).toMatchObject({
        run: {
          outcome: { error: { message: "The gateway key couldn't be saved." } },
        },
      });
    });

    it('reads the key row from the custody status as the legacy read does: the mask, a key for another URL, and none', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const rowsOf = async (): Promise<unknown> => {
        const rows: Record<string, unknown> = {};
        for (const target of ['personal', 'organization'] as const) {
          const organizationId = await harness.useTarget(target);
          await settings.saveModelGatewayCredentialInOrder({
            organizationId,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          });
          rows[target] = withoutTimes([
            await golden.loadCredential(organizationId, golden.gatewayUrl),
            await golden.loadCredential(organizationId, OTHER_URL),
            await golden.loadCredential(organizationId),
          ]);
        }
        return rows;
      };
      const custody = await rowsOf();
      golden.setOwnedCustody(false);
      const legacy = await rowsOf();
      expect(custody).toEqual(legacy);
      expect(custody).toMatchObject({
        personal: [
          { hasKey: true },
          { hasKey: false, keyForOtherUrl: true },
          {},
        ],
      });
      expect(JSON.stringify(custody)).not.toContain(golden.secret);
    });

    it('clears a removed gateway key per scope as the legacy clear does, and answers a switched account unauthorized', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const clearsOf = async (): Promise<unknown> => {
        const organizationId = await harness.useTarget('organization');
        const save = (): Promise<unknown> =>
          settings.saveModelGatewayCredentialInOrder({
            organizationId,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          });
        const clear = async (
          accountId: string,
          url?: string,
        ): Promise<unknown> => ({
          result: await settings.clearModelGatewayCredentialForRemovedGateway(
            organizationId,
            accountId,
            url === undefined
              ? undefined
              : (gatewayUrlFingerprint(url) ?? undefined),
          ),
          hasKey: hasKey(
            await golden.loadCredential(organizationId, golden.gatewayUrl),
          ),
        });
        await save();
        const switched = await clear('another-account');
        const gateway = await clear(HARNESS_ACCOUNT_ID);
        const again = await clear(HARNESS_ACCOUNT_ID);
        await save();
        const elsewhere = await clear(HARNESS_ACCOUNT_ID, OTHER_URL);
        const endpoint = await clear(HARNESS_ACCOUNT_ID, golden.gatewayUrl);
        return { switched, gateway, again, elsewhere, endpoint };
      };
      const custody = await clearsOf();
      const writes = state.writes();
      golden.setOwnedCustody(false);
      const legacy = await clearsOf();
      expect(custody).toEqual(legacy);
      expect(custody).toEqual({
        switched: { result: false, hasKey: true },
        gateway: { result: true, hasKey: false },
        again: { result: true, hasKey: false },
        elsewhere: { result: true, hasKey: true },
        // The gateway still routes at this URL, so its key stays.
        endpoint: { result: true, hasKey: true },
      });
      // Two saves and one clear: nothing written for the refused, empty and
      // unmatched clears.
      expect(writes).toBe(3);
    });

    it('reads, updates and connects the device gateway over the custody as the legacy device store does', async () => {
      const harness = golden.harness();
      const DeviceRead = z.object({
        organizationId: z.string(),
        gateway: z.object({ revision: z.string() }).loose().nullable(),
      });
      const flowOf = async (): Promise<unknown> => {
        // Both start with no device gateway: main's file from earlier
        // scenarios may hold a URL the daemon's read normalizes differently.
        await golden.resetDeviceStore();
        await harness.useTarget('device');
        const read = async (): Promise<z.output<typeof DeviceRead>> =>
          DeviceRead.parse(
            await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
          );
        const before = await read();
        const update = (revision: string, baseUrl: string): Promise<unknown> =>
          golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
            expectedOrganizationId: before.organizationId,
            expectedRevision: revision,
            baseUrl,
          });
        const revision = before.gateway?.revision ?? 'absent';
        const updated = await update(revision, golden.gatewayUrl);
        const after = await read();
        const stale = await update(revision, OTHER_URL);
        harness.resetRequests();
        const connected = await golden.invoke(
          IPC_CHANNELS.localModelGatewayConnect,
          {
            expectedOrganizationId: before.organizationId,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          },
        );
        const probes = harness.modelRequests();
        const row = await golden.loadCredential(
          before.organizationId,
          golden.gatewayUrl,
        );
        // Each store mints its own device id and revisions.
        return JSON.parse(
          JSON.stringify(
            withoutTimes({ updated, after, stale, connected, probes, row }),
            (key, value: unknown) =>
              key === 'revision' && typeof value === 'string'
                ? 'revision'
                : value === before.organizationId
                  ? 'device'
                  : value,
          ),
        );
      };
      const custody = await flowOf();
      golden.setOwnedCustody(false);
      const legacy = await flowOf();
      expect(custody).toEqual(legacy);
      expect(custody).toMatchObject({
        updated: { ok: true },
        after: { gateway: { baseUrl: golden.gatewayUrl } },
        stale: { ok: false },
        connected: { ok: true, value: { status: 'connected' } },
        // The connect's probe, then the save's own.
        probes: 2,
        row: { hasKey: true },
      });
    });

    it('resends a save whose reply was lost under the same key, and the daemon replays its answer', async () => {
      const harness = golden.harness();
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
      expect(saveKeys[0]).toEqual(expect.any(String));
      expect(saveKeys[1]).toBe(saveKeys[0]);
      // One probe and one write: the resend joined the daemon's answer.
      expect(harness.modelRequests()).toBe(1);
      expect(state.writes()).toBe(1);
    });

    it('never resends a save or a blank-key clear to a daemon that restarted after its reply was lost: outcome-unknown', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const personal = await harness.useTarget('personal');
      const save = async (apiKey: string): Promise<unknown> => {
        const sends = saveKeys.length;
        const writes = state.writes();
        restartAfterNextSave = true;
        const run = await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey,
        });
        return {
          run: describeCustodyRun(run),
          sends: saveKeys.length - sends,
          writes: state.writes() - writes,
          hasKey: hasKey(
            await golden.loadCredential(personal, golden.gatewayUrl),
          ),
        };
      };
      const outcomeUnknown = {
        outcome: { error: { code: CANOPY_OUTCOME_UNKNOWN_CODE } },
      };
      expect({
        saved: await save(golden.secret),
        cleared: await save(''),
      }).toMatchObject({
        saved: { run: outcomeUnknown, sends: 1, writes: 1, hasKey: true },
        cleared: { run: outcomeUnknown, sends: 1, writes: 1, hasKey: false },
      });
    });

    it('sends no save or blank-key clear while main’s account store is unreadable, rejecting as the legacy save does', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const accountStore = await import('../lib/canopy-cloud-account-store');
      const personal = await harness.useTarget('personal');
      const replacement = `${golden.secret}-replacement`;
      await settings.saveModelGatewayCredentialInOrder({
        organizationId: personal,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
      // The daemon keeps its owner record: unfenced, it would write for it.
      state.holdAccount();
      const unreadable = jest
        .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
        .mockResolvedValue({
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
        });
      const save = async (apiKey: string): Promise<unknown> => {
        harness.resetRequests();
        const sends = sentSaves.length;
        const writes = state.writes();
        const run = await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey,
        });
        return {
          run: describeCustodyRun(run),
          sends: sentSaves.length - sends,
          writes: state.writes() - writes,
          modelRequests: harness.modelRequests(),
        };
      };
      try {
        const custody = {
          saved: await save(replacement),
          cleared: await save(''),
        };
        golden.setOwnedCustody(false);
        const legacy = {
          saved: await save(replacement),
          cleared: await save(''),
        };
        expect(custody).toEqual(legacy);
        const refused = {
          run: {
            outcome: {
              error: {
                code: 'core.integration.modelGatewayCredential.storageUnavailable',
              },
            },
            legacy: {
              rejected: expect.stringContaining(
                'GatewayCredentialStorageUnavailableError',
              ) as unknown,
            },
          },
          sends: 0,
          writes: 0,
          modelRequests: 0,
        };
        expect(custody).toMatchObject({ saved: refused, cleared: refused });
      } finally {
        unreadable.mockRestore();
        state.releaseAccount();
      }
      golden.setOwnedCustody(true);
      // The key saved before stays the account's.
      expect(
        hasKey(await golden.loadCredential(personal, golden.gatewayUrl)),
      ).toBe(true);
    });

    it('reads the key row and the broker’s lease as legacy does while main’s account store is unreadable, sending neither, and refuses the device gateway on a corrupt account file', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const routing = await import('../agents/ai-credits-routing');
      const accountStore = await import('../lib/canopy-cloud-account-store');
      const DeviceRead = z.object({ organizationId: z.string() }).loose();
      const settled = async (run: () => Promise<unknown>): Promise<unknown> => {
        try {
          return { value: withoutTimes(await run()) };
        } catch (error) {
          return {
            rejected:
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
          };
        }
      };
      const locked = {
        status: 'unavailable' as const,
        error: new Error('Secure storage is locked'),
        secureStorageFailure: {
          version: 1 as const,
          code: 'SECURE_STORAGE_READ_UNAVAILABLE' as const,
          operation: 'read' as const,
          state: 'locked' as const,
          backend: null,
          retryable: true,
        },
      };
      // No secure-storage failure: legacy's device target refuses it.
      const corrupt = {
        status: 'error' as const,
        error: new Error('Account file is corrupt'),
      };
      const flowOf = async (): Promise<unknown> => {
        await golden.resetDeviceStore();
        const organizationId = await harness.useTarget('organization');
        await settings.saveModelGatewayCredentialInOrder({
          organizationId,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        });
        const route = await registeredBrokerRoute(() =>
          routing.buildBrokeredOrgGatewayClaudeEnv(
            {
              origin: 'org-gateway',
              organizationId,
              baseUrl: golden.gatewayUrl,
              modelId: 'org-gateway-model',
              gatewayId: 'anthropic/claude-sonnet-5',
              recommendedHarness: 'claude',
              supportedThinkingLevels: ['off'],
            } as unknown as GatewayModelEntry,
            'broker-unreadable-account',
            golden.gatewayUrl,
          ),
        );
        await harness.useTarget('device');
        const device = DeviceRead.parse(
          await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
        ).organizationId;
        await golden.invoke(IPC_CHANNELS.localModelGatewayConnect, {
          expectedOrganizationId: device,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        });
        const unreadable = async (
          read: typeof locked | typeof corrupt,
        ): Promise<unknown> => {
          const spy = jest
            .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
            .mockResolvedValue(read);
          harness.resetRequests();
          sent.length = 0;
          try {
            return {
              ...(read === locked
                ? {
                    row: await settled(() =>
                      golden.loadCredential(organizationId, golden.gatewayUrl),
                    ),
                    lease: await settled(() => route.resolveToken()),
                  }
                : {}),
              deviceRow: await settled(() =>
                golden.loadCredential(device, golden.gatewayUrl),
              ),
              deviceSave: await settled(async () =>
                describeCustodyRun(
                  await settings.saveModelGatewayCredentialInOrder({
                    organizationId: device,
                    baseUrl: golden.gatewayUrl,
                    apiKey: `${golden.secret}-replacement`,
                  }),
                ),
              ),
              keyCalls: sent.filter((name) =>
                [STATUS, LEASE, SAVE].includes(name),
              ),
              modelRequests: harness.modelRequests(),
            };
          } finally {
            spy.mockRestore();
          }
        };
        const result = {
          locked: await unreadable(locked),
          corrupt: await unreadable(corrupt),
        };
        // Each store mints its own device id.
        return JSON.parse(
          JSON.stringify(result, (_key, value: unknown) =>
            value === device ? 'device' : value,
          ),
        );
      };
      const custody = await flowOf();
      golden.setOwnedCustody(false);
      const legacy = await flowOf();
      expect(custody).toEqual(legacy);
      const failure = { secureStorageFailure: { state: 'locked' } };
      const none = { hasKey: false, storageAvailable: true };
      expect(custody).toMatchObject({
        locked: {
          row: { value: { ...none, ...failure } },
          lease: {
            rejected:
              'GatewayCredentialStorageUnavailableError: Secure storage unavailable',
          },
          deviceRow: { value: { ...none, ...failure } },
          deviceSave: {
            value: {
              outcome: {
                error: {
                  code: 'core.integration.modelGatewayCredential.storageUnavailable',
                },
              },
            },
          },
          keyCalls: [],
          modelRequests: 0,
        },
        corrupt: {
          deviceRow: { value: none },
          deviceSave: {
            value: {
              outcome: {
                error: {
                  code: 'core.integration.modelGatewayCredential.outsideAccountPolicy',
                },
              },
              legacy: {
                rejected: 'Error: AI gateway authorization is unavailable',
              },
            },
          },
          keyCalls: [],
          modelRequests: 0,
        },
      });
    });

    it('reports a save whose reply was lost after the caller aborted as outcome-unknown, never cancelled, when its resend can’t reach the daemon', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const personal = await harness.useTarget('personal');
      const controller = new AbortController();
      // During the daemon's own probe, so after the save was sent; its reply
      // is then lost, and so is the daemon.
      harness.duringNextModelRequest(() => {
        sessionsFail = true;
        controller.abort();
      });
      loseNextSaveReply = true;
      const run = await settings.saveModelGatewayCredentialInOrder(
        {
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        },
        { signal: controller.signal },
      );
      await Promise.all(daemonSaves);
      sessionsFail = false;
      expect({
        run: describeCustodyRun(run),
        resends: saveKeys.length - 1,
        hasKey: hasKey(
          await golden.loadCredential(personal, golden.gatewayUrl),
        ),
      }).toMatchObject({
        run: { outcome: { error: { code: CANOPY_OUTCOME_UNKNOWN_CODE } } },
        resends: 0,
        hasKey: true,
      });
    });

    it('leases the key for each brokered request and rejects a 401 with that lease’s identity only', async () => {
      const harness = golden.harness();
      const routing = await import('../agents/ai-credits-routing');
      const settings = await import('../ipc/settings');
      const organizationId = await harness.useTarget('organization');
      await settings.saveModelGatewayCredentialInOrder({
        organizationId,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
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
      });
      try {
        const entry = {
          origin: 'org-gateway',
          organizationId,
          baseUrl: golden.gatewayUrl,
        } as unknown as GatewayModelEntry;
        const owner = { kind: 'organization', organizationId } as const;
        sent.length = 0;
        const first = await routing.resolveOrgGatewayCredential(entry, owner);
        const second = await routing.resolveOrgGatewayCredential(entry, owner);
        // One lease per resolve, nothing cached between them.
        expect(sent).toEqual([LEASE, LEASE]);
        expect(first.apiKey).toBe(golden.secret);
        expect(second.credentialVersion).toBe(first.credentialVersion);
        // A newer key: a 401 for the older lease is stale and marks nothing.
        await settings.saveModelGatewayCredentialInOrder({
          organizationId,
          baseUrl: golden.gatewayUrl,
          apiKey: `${golden.secret}_newer`,
        });
        const newer = await routing.resolveOrgGatewayCredential(entry, owner);
        await routing.markOrgGatewayCredentialRejected(
          organizationId,
          401,
          first.credentialVersion,
        );
        expect(await state.lastErrors()).toEqual([undefined]);
        // A 403 never records; the newer lease's 401 does.
        await routing.markOrgGatewayCredentialRejected(
          organizationId,
          403,
          newer.credentialVersion,
        );
        await routing.markOrgGatewayCredentialRejected(
          organizationId,
          401,
          newer.credentialVersion,
        );
        expect(await state.lastErrors()).toEqual([
          'Gateway returned HTTP 401.',
        ]);
        // The stale 401 and the newer one each sent a reject; the 403 none.
        expect(sent.filter((name) => name === REJECT)).toHaveLength(2);
        // A rejected key leases nothing: the send is refused before it leaves.
        await expect(
          routing.resolveOrgGatewayCredential(entry, owner),
        ).rejects.toThrow(
          'Add your AI gateway key in Providers before sending.',
        );
        expect(published).toEqual([organizationId]);
      } finally {
        resetAgentHostHooksForTests();
        if (composed) configureAgentHostHooks(composed);
      }
    });

    it('drops a lease the daemon answered after main’s account switched or signed out, so no request sends the old account’s key', async () => {
      const harness = golden.harness();
      const routing = await import('../agents/ai-credits-routing');
      const settings = await import('../ipc/settings');
      const organizationId = await harness.useTarget('organization');
      await settings.saveModelGatewayCredentialInOrder({
        organizationId,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
      const read = await readCanopyCloudAccountWithStatus();
      if (read.status !== 'ok' || !read.entry?.account)
        throw new Error('No signed-in account to switch from');
      const signedIn = read.entry;
      const account = read.entry.account;
      const entry = {
        origin: 'org-gateway',
        organizationId,
        baseUrl: golden.gatewayUrl,
        modelId: 'org-gateway-model',
        gatewayId: 'anthropic/claude-sonnet-5',
        recommendedHarness: 'claude',
        supportedThinkingLevels: ['off'],
      } as unknown as GatewayModelEntry;
      const owner = { kind: 'organization', organizationId } as const;
      const route = await registeredBrokerRoute(() =>
        routing.buildBrokeredOrgGatewayClaudeEnv(
          entry,
          'broker-account-race',
          golden.gatewayUrl,
        ),
      );
      const tokenOf = async (): Promise<string | null> => {
        const answer = await route.resolveToken();
        return answer === null || typeof answer === 'string'
          ? answer
          : answer.token;
      };
      /** The daemon answers each lease for the account main had; main moves on. */
      const leasedAcross = async (
        change: () => Promise<unknown>,
        resolve: () => Promise<unknown>,
      ): Promise<unknown> => {
        await saveCanopyCloudAccount(signedIn);
        sent.length = 0;
        afterNextLease = change;
        let outcome: unknown;
        try {
          outcome = { value: await resolve() };
        } catch (error) {
          outcome = {
            rejected: error instanceof Error ? error.message : String(error),
          };
        }
        return {
          outcome,
          leases: sent.filter((name) => name === LEASE).length,
          changed: afterNextLease === null,
        };
      };
      const switchAccount = (): Promise<unknown> =>
        saveCanopyCloudAccount({
          ...signedIn,
          account: { ...account, id: 'another-account' },
        });
      const before = await tokenOf();
      const brokerSwitched = await leasedAcross(switchAccount, tokenOf);
      const brokerSignedOut = await leasedAcross(
        clearCanopyCloudAccount,
        tokenOf,
      );
      const resolveSwitched = await leasedAcross(switchAccount, async () =>
        Reflect.get(
          await routing.resolveOrgGatewayCredential(entry, owner),
          'apiKey',
        ),
      );
      await saveCanopyCloudAccount(signedIn);
      const after = await tokenOf();
      const refused = 'Add your AI gateway key in Providers before sending.';
      expect({
        before,
        brokerSwitched,
        brokerSignedOut,
        resolveSwitched,
        after,
      }).toEqual({
        before: golden.secret,
        brokerSwitched: { outcome: { value: null }, leases: 1, changed: true },
        brokerSignedOut: { outcome: { value: null }, leases: 1, changed: true },
        resolveSwitched: {
          outcome: { rejected: refused },
          leases: 1,
          changed: true,
        },
        // The account back, its key leases again.
        after: golden.secret,
      });
    });

    it('answers the org-gateway broker’s per-request key as the legacy reload does: none, each request’s own lease, a rotated key, and a 401 for the current key only', async () => {
      const harness = golden.harness();
      const routing = await import('../agents/ai-credits-routing');
      const settings = await import('../ipc/settings');
      const runOf = (): Promise<Record<string, unknown>> =>
        withPublishedChanges(async (published) => {
          const organizationId = await harness.useTarget('organization');
          const save = (apiKey: string): Promise<unknown> =>
            settings.saveModelGatewayCredentialInOrder({
              organizationId,
              baseUrl: golden.gatewayUrl,
              apiKey,
            });
          await save('');
          const entryAt = (baseUrl: string): GatewayModelEntry =>
            ({
              origin: 'org-gateway',
              organizationId,
              baseUrl,
              modelId: 'org-gateway-model',
              gatewayId: 'anthropic/claude-sonnet-5',
              recommendedHarness: 'claude',
              supportedThinkingLevels: ['off'],
            }) as unknown as GatewayModelEntry;
          const route = await registeredBrokerRoute(() =>
            routing.buildBrokeredOrgGatewayClaudeEnv(
              entryAt(golden.gatewayUrl),
              'broker-session',
              golden.gatewayUrl,
            ),
          );
          const slashRoute = await registeredBrokerRoute(() =>
            routing.buildBrokeredOrgGatewayClaudeEnv(
              entryAt(`${golden.gatewayUrl}/`),
              'broker-session-slash',
              golden.gatewayUrl,
            ),
          );
          const tokenOf = async (
            from: BrokerRoute = route,
          ): Promise<{ token: string; version: string } | null> => {
            const answer = await from.resolveToken();
            if (answer === null) return null;
            if (typeof answer === 'string' || !answer.credentialVersion)
              throw new Error('The broker key carries no version');
            return { token: answer.token, version: answer.credentialVersion };
          };
          const row = async (): Promise<unknown> =>
            withoutTimes(
              await golden.loadCredential(organizationId, golden.gatewayUrl),
            );
          const none = await tokenOf();
          await save(golden.secret);
          sent.length = 0;
          const first = await tokenOf();
          const second = await tokenOf();
          const leasesForTwo = sent.filter((name) => name === LEASE).length;
          const slash = await tokenOf(slashRoute);
          await save(`${golden.secret}_rotated`);
          const rotated = await tokenOf();
          if (!first || !second || !rotated)
            throw new Error('The broker had no key to send');
          await route.onCredentialRejected(401, first.version);
          // Each store stamps its own versions; the key is what they share.
          const after = async (): Promise<unknown> => ({
            row: await row(),
            next: (await tokenOf())?.token ?? null,
          });
          const afterStale = await after();
          await route.onCredentialRejected(403, rotated.version);
          const after403 = await after();
          await route.onCredentialRejected(401, rotated.version);
          const afterCurrent = await after();
          await route.onCredentialRejected(401, rotated.version);
          return {
            none,
            first: first.token,
            second: second.token,
            sameVersion: second.version === first.version,
            leasesForTwo,
            slash: slash?.token ?? null,
            rotated: rotated.token,
            rotatedVersion: rotated.version !== first.version,
            afterStale,
            after403,
            afterCurrent,
            published: published.length,
          };
        });
      const custody = await runOf();
      golden.setOwnedCustody(false);
      const legacy = await runOf();
      // The custody's lease reads the URL as the account's rule does (q-4,
      // B'), so a policy URL with a trailing slash still finds its key.
      // Only the custody sends leases.
      expect({
        ...custody,
        slash: legacy.slash,
        leasesForTwo: legacy.leasesForTwo,
      }).toEqual(legacy);
      expect({ custody: custody.slash, legacy: legacy.slash }).toEqual({
        custody: golden.secret,
        legacy: null,
      });
      expect(custody.leasesForTwo).toBe(2);
      expect(custody).toMatchObject({
        none: null,
        first: golden.secret,
        second: golden.secret,
        sameVersion: true,
        rotated: `${golden.secret}_rotated`,
        rotatedVersion: true,
        afterStale: { next: `${golden.secret}_rotated` },
        after403: { next: `${golden.secret}_rotated` },
        afterCurrent: {
          row: { lastError: 'Gateway returned HTTP 401.' },
          next: null,
        },
        // The stale 401 and the 403 record nothing; each 401 for the current
        // key records once, the repeat included, as legacy.
        published: 2,
      });
    });

    it('rejects the leased key for a caller that names no gateway as the legacy rejection does, and for its organization id reported in another case, which legacy missed', async () => {
      const harness = golden.harness();
      const routing = await import('../agents/ai-credits-routing');
      const settings = await import('../ipc/settings');
      // Hex letters, so another case is another string.
      const LETTERED_ORGANIZATION_ID = 'abcdef12-3456-4789-8abc-def012345678';
      /** The organization target, under the lettered id. */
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
      const runOf = (variant: (id: string) => string): Promise<unknown> =>
        withPublishedChanges(async (published) => {
          const organizationId = await useLetteredOrganization();
          await settings.saveModelGatewayCredentialInOrder({
            organizationId,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          });
          // Leased under the saved id; the 401 reports it in `variant`'s case.
          const named = variant(organizationId);
          const entry = {
            origin: 'org-gateway',
            organizationId,
            baseUrl: golden.gatewayUrl,
          } as unknown as GatewayModelEntry;
          const owner = { kind: 'organization', organizationId } as const;
          const leased = await routing
            .resolveOrgGatewayCredential(entry, owner)
            .then(
              (credential) => ({ version: credential.credentialVersion }),
              (error: unknown) => ({
                refused: error instanceof Error ? error.message : 'none',
              }),
            );
          // The Codex session and OpenCode mark with no gateway id.
          if ('version' in leased)
            await routing.markOrgGatewayCredentialRejected(
              named,
              401,
              leased.version,
            );
          return {
            leased: 'version' in leased ? 'leased' : leased,
            row: withoutTimes(
              await golden.loadCredential(organizationId, golden.gatewayUrl),
            ),
            published: [...published],
          };
        });
      const variants = {
        asSaved: (id: string): string => id,
        upperCase: (id: string): string => id.toUpperCase(),
      };
      const rowsOf = async (): Promise<{
        asSaved: unknown;
        upperCase: unknown;
      }> => ({
        asSaved: await runOf(variants.asSaved),
        upperCase: await runOf(variants.upperCase),
      });
      expect(variants.upperCase(LETTERED_ORGANIZATION_ID)).not.toBe(
        LETTERED_ORGANIZATION_ID,
      );
      const custody = await rowsOf();
      golden.setOwnedCustody(false);
      const legacy = await rowsOf();
      // The banners are told the id the key was leased under, either case.
      const rejected = {
        leased: 'leased',
        row: { lastError: 'Gateway returned HTTP 401.' },
        published: [LETTERED_ORGANIZATION_ID],
      };
      expect(custody).toMatchObject({ asSaved: rejected, upperCase: rejected });
      expect(custody.asSaved).toEqual(legacy.asSaved);
      // A recorded difference: legacy looked the report's id up as sent, so
      // another case marked nothing; the custody marks the key it leased.
      expect(legacy.upperCase).toMatchObject({
        leased: 'leased',
        published: [],
      });
      expect(JSON.stringify(legacy.upperCase)).not.toContain('lastError');
    });

    it('rejects a non-default gateway’s leased key for a caller that names no gateway, where the legacy rejection looked in the default’s slot', async () => {
      const harness = golden.harness();
      const routing = await import('../agents/ai-credits-routing');
      const settings = await import('../ipc/settings');
      const runOf = (): Promise<Record<string, unknown>> =>
        withPublishedChanges(async (published) => {
          const organizationId = await harness.useGatewayList([
            LITELLM_GATEWAY_ID,
            LITELLM_2_GATEWAY_ID,
          ]);
          for (const gatewayId of [LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID])
            await settings.saveModelGatewayCredentialInOrder({
              organizationId,
              gatewayId,
              baseUrl: golden.gatewayUrl,
              apiKey: `${golden.secret}_${gatewayId.slice(0, 4)}`,
            });
          const entry = {
            origin: 'org-gateway',
            organizationId,
            baseUrl: golden.gatewayUrl,
            aiGatewayId: LITELLM_2_GATEWAY_ID,
          } as unknown as GatewayModelEntry;
          const owner = { kind: 'organization', organizationId } as const;
          const leased = await routing.resolveOrgGatewayCredential(
            entry,
            owner,
          );
          // The Codex session's and OpenCode's 401: no gateway id.
          await routing.markOrgGatewayCredentialRejected(
            organizationId,
            401,
            leased.credentialVersion,
          );
          const rowOf = async (gatewayId: string): Promise<unknown> =>
            withoutTimes(
              await golden.loadCredential(
                organizationId,
                golden.gatewayUrl,
                gatewayId,
              ),
            );
          return {
            key: leased.apiKey,
            [LITELLM_GATEWAY_ID]: await rowOf(LITELLM_GATEWAY_ID),
            [LITELLM_2_GATEWAY_ID]: await rowOf(LITELLM_2_GATEWAY_ID),
            published: published.length,
          };
        });
      const custody = await runOf();
      golden.setOwnedCustody(false);
      const legacy = await runOf();
      const rejected = { lastError: 'Gateway returned HTTP 401.' };
      // Both send that gateway's own key and never mark the default's.
      expect({ custody, legacy }).toMatchObject({
        custody: {
          key: `${golden.secret}_${LITELLM_2_GATEWAY_ID.slice(0, 4)}`,
        },
        legacy: { key: `${golden.secret}_${LITELLM_2_GATEWAY_ID.slice(0, 4)}` },
      });
      expect(custody[LITELLM_GATEWAY_ID]).toEqual(legacy[LITELLM_GATEWAY_ID]);
      expect(custody[LITELLM_GATEWAY_ID]).not.toMatchObject(rejected);
      // A recorded difference: the lease names the key its 401 rejects; the
      // legacy rejection without a gateway id found no key of that version.
      expect({
        custody: custody[LITELLM_2_GATEWAY_ID],
        published: custody.published,
      }).toMatchObject({ custody: rejected, published: 1 });
      expect({
        legacy: legacy[LITELLM_2_GATEWAY_ID],
        published: legacy.published,
      }).not.toMatchObject({ legacy: rejected });
      expect(legacy.published).toBe(0);
    });

    it('clears a removed gateway’s keys and the key of a gateway that left its URL as the legacy clears do', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const clearsOf = async (): Promise<unknown> => {
        const organizationId = await harness.useGatewayList([
          LITELLM_GATEWAY_ID,
          LITELLM_2_GATEWAY_ID,
          BOB_GATEWAY_ID,
        ]);
        const urls: Record<string, string> = {
          [LITELLM_GATEWAY_ID]: golden.gatewayUrl,
          [LITELLM_2_GATEWAY_ID]: golden.gatewayUrl,
          [BOB_GATEWAY_ID]: SELF_HOSTED_BOB_URL,
        };
        for (const [gatewayId, baseUrl] of Object.entries(urls))
          await settings.saveModelGatewayCredentialInOrder({
            organizationId,
            gatewayId,
            baseUrl,
            apiKey: `${golden.secret}_${gatewayId.slice(0, 4)}`,
            ...(gatewayId === BOB_GATEWAY_ID ? { kind: 'ibm-bob' } : {}),
          });
        const ALL = [LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID, BOB_GATEWAY_ID];
        /**
         * Lists `order` with each gateway's URL fingerprint, as a server
         * that lists gateways reports them: the clears read where each is.
         */
        const list = async (order: readonly string[]): Promise<void> => {
          await harness.useGatewayList(order);
          const read = await readCanopyCloudAccountWithStatus();
          if (read.status !== 'ok' || !read.entry)
            throw new Error('No account to report gateways for');
          const fingerprint = (gatewayId: string): string =>
            gatewayUrlFingerprint(urls[gatewayId] ?? '') ?? '';
          await saveCanopyCloudAccount({
            ...read.entry,
            organizationModelGatewayConfigs: [
              {
                organizationId,
                enabled: true,
                configured: order.length > 0,
                ...(order[0] === undefined
                  ? {}
                  : { baseUrlFingerprint: fingerprint(order[0]) }),
                gateways: order.map((gatewayId) => ({
                  gatewayId,
                  enabled: true,
                  baseUrlFingerprint: fingerprint(gatewayId),
                })),
              },
            ],
          });
        };
        /**
         * The keys still stored, read with every gateway listed again: a
         * gateway the account no longer lists has no key row to read.
         */
        const stored = async (
          listed: readonly string[],
        ): Promise<Record<string, boolean>> => {
          await list(ALL);
          const held: Record<string, boolean> = {};
          for (const [gatewayId, baseUrl] of Object.entries(urls))
            held[gatewayId] = hasKey(
              await golden.loadCredential(organizationId, baseUrl, gatewayId),
            );
          await list(listed);
          return held;
        };
        const clear = (
          accountId: string,
          staleUrl: string | undefined,
          gateway: Parameters<
            typeof settings.clearModelGatewayCredentialForRemovedGateway
          >[3],
        ): Promise<boolean> =>
          settings.clearModelGatewayCredentialForRemovedGateway(
            organizationId,
            accountId,
            staleUrl === undefined
              ? undefined
              : (gatewayUrlFingerprint(staleUrl) ?? undefined),
            gateway,
          );
        const saved = await stored(ALL);
        // Bob leaves the organization's list.
        const withoutBob = [LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID];
        await list(withoutBob);
        const removedSwitched = await clear('another-account', undefined, {
          gatewayId: BOB_GATEWAY_ID,
          removed: true,
        });
        const afterSwitched = await stored(withoutBob);
        const removed = await clear(HARNESS_ACCOUNT_ID, undefined, {
          gatewayId: BOB_GATEWAY_ID,
          removed: true,
        });
        const afterRemoved = await stored(withoutBob);
        // The second LiteLLM leaves its URL: only its key there goes.
        await list([LITELLM_GATEWAY_ID]);
        const moved = await clear(HARNESS_ACCOUNT_ID, golden.gatewayUrl, {
          gatewayId: LITELLM_2_GATEWAY_ID,
          wasDefault: false,
        });
        const afterMoved = await stored([LITELLM_GATEWAY_ID]);
        // The default still routes at that URL, so its key stays.
        const routed = await clear(HARNESS_ACCOUNT_ID, golden.gatewayUrl, {
          gatewayId: LITELLM_GATEWAY_ID,
          wasDefault: true,
        });
        return {
          saved,
          removedSwitched,
          afterSwitched,
          removed,
          afterRemoved,
          moved,
          afterMoved,
          routed,
          afterRouted: await stored([LITELLM_GATEWAY_ID]),
        };
      };
      const custody = await clearsOf();
      golden.setOwnedCustody(false);
      const legacy = await clearsOf();
      expect(custody).toEqual(legacy);
      const all = {
        [LITELLM_GATEWAY_ID]: true,
        [LITELLM_2_GATEWAY_ID]: true,
        [BOB_GATEWAY_ID]: true,
      };
      expect(custody).toMatchObject({
        saved: all,
        afterSwitched: all,
        afterRemoved: { ...all, [BOB_GATEWAY_ID]: false },
        afterMoved: {
          [LITELLM_GATEWAY_ID]: true,
          [LITELLM_2_GATEWAY_ID]: false,
          [BOB_GATEWAY_ID]: false,
        },
        afterRouted: { [LITELLM_GATEWAY_ID]: true },
      });
      expect(custody).toMatchObject({ removed: true, moved: true });
    });

    it('keeps the egress guard’s device hosts as the legacy cache does once primed, and the last hosts over an unreadable read', async () => {
      const harness = golden.harness();
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const store = await import('../lib/local-model-gateway-store');
      const DEVICE_GET = 'core.integration.modelGateway.device.get';
      const deviceGets = (): number =>
        answered.filter((name) => name === DEVICE_GET).length;
      const DeviceRead = z.object({
        organizationId: z.string(),
        gateway: z.object({ revision: z.string() }).loose().nullable(),
      });
      const flowOf = async (custody: boolean): Promise<unknown> => {
        await golden.resetDeviceStore();
        await harness.useTarget('device');
        const cached = custody
          ? callers.getCachedModelGatewayDeviceHosts
          : store.getCachedLocalModelGatewayHosts;
        // The custody's hosts follow its change events; the legacy cache is
        // written in place.
        const settled = async (since: number): Promise<void> => {
          if (!custody) return;
          await eventually(() => deviceGets() > since);
          await new Promise((resolve) => setTimeout(resolve, 0));
        };
        const prime = (): Promise<unknown> =>
          custody
            ? callers.primeModelGatewayDeviceHosts()
            : store.readLocalModelGateway();
        await prime();
        const { organizationId, gateway } = DeviceRead.parse(
          await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
        );
        const update = async (
          revision: string,
          baseUrl: string,
        ): Promise<string[]> => {
          const since = deviceGets();
          await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
            expectedOrganizationId: organizationId,
            expectedRevision: revision,
            baseUrl,
          });
          await settled(since);
          return cached();
        };
        // Nothing has asked the cache since it was primed: the guard's
        // first lookup comes after the change.
        const configured = await update(
          gateway?.revision ?? 'absent',
          golden.gatewayUrl,
        );
        const current = DeviceRead.parse(
          await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
        );
        const moved = await update(
          current.gateway?.revision ?? 'absent',
          OTHER_URL,
        );
        // A device record unreadable from the start allows no host.
        let unreadableAtPrime: string[];
        if (custody) {
          resetModelGatewayCustodyCallersForTests();
          state.force({ kind: 'storageUnavailable' });
          await prime().catch(() => undefined);
          unreadableAtPrime = cached();
          state.force(null);
        } else {
          await golden.resetDeviceStore();
          const restore = await harness.breakDeviceStore();
          await prime().catch(() => undefined);
          unreadableAtPrime = cached();
          await restore();
        }
        return { unreadableAtPrime, configured, moved };
      };
      const custody = await flowOf(true);
      golden.setOwnedCustody(false);
      const legacy = await flowOf(false);
      expect(custody).toEqual(legacy);
      expect(custody).toEqual({
        unreadableAtPrime: [],
        configured: [new URL(golden.gatewayUrl).hostname],
        moved: [new URL(OTHER_URL).hostname],
      });
      // The legacy cache never re-reads once loaded; the custody's re-read
      // that fails keeps the hosts it had.
      golden.setOwnedCustody(true);
      await callers.primeModelGatewayDeviceHosts();
      const primed = callers.getCachedModelGatewayDeviceHosts();
      state.force({ kind: 'storageUnavailable' });
      // An account key the open stream's device cache holds nothing under,
      // so the read reaches the custody's refusal.
      const refusal = await callers
        .readModelGatewayDeviceSnapshot('account-uncached-device-read')
        .then(
          () => 'read',
          (error: unknown) =>
            error instanceof Error ? error.constructor.name : 'unknown',
        );
      state.force(null);
      expect({
        primed,
        refusal,
        afterUnreadable: callers.getCachedModelGatewayDeviceHosts(),
      }).toEqual({
        primed: [new URL(OTHER_URL).hostname],
        refusal: 'GatewayCredentialStorageUnavailableError',
        afterUnreadable: [new URL(OTHER_URL).hostname],
      });
    });

    it('reads and updates the device gateway through the agent action’s device backend as the legacy store does', async () => {
      const harness = golden.harness();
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
      // Only an approval needs a window, and the spy answers it.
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
      const flowOf = async (): Promise<unknown> => {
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
        // Each store mints its own device id and revisions.
        return JSON.parse(
          JSON.stringify(
            { first, staleScope, updated, after, staleRevision },
            (key, value: unknown) =>
              key === 'revision' && typeof value === 'string'
                ? 'revision'
                : value === organizationId
                  ? 'device'
                  : value,
          ),
        );
      };
      try {
        const custody = await flowOf();
        golden.setOwnedCustody(false);
        const legacy = await flowOf();
        expect(custody).toEqual(legacy);
        expect(custody).toMatchObject({
          first: { value: { scope: { expectedOrganizationId: 'device' } } },
          staleScope: { refused: 'Stale gateway scope' },
          updated: { value: { status: 'updated', organizationId: 'device' } },
          after: {
            value: {
              gateway: {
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

    /** A server that lists the Personal gateways, `order` switched on. */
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

    it('names a legacy key for its gateway and lists the Personal gateways holding keys for the stale-key cleanup, as the legacy store does', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const { startModelGatewayStaleKeyCleanup } =
        await import('../lib/model-gateway-stale-key-cleanup');
      const flowOf = async (): Promise<unknown> => {
        const personal = await harness.useTarget('personal');
        // Saved before the server listed gateways: the legacy slot, unnamed.
        await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey: `${golden.secret}_legacy`,
        });
        await listPersonalGateways(personal, [
          LITELLM_GATEWAY_ID,
          LITELLM_2_GATEWAY_ID,
        ]);
        await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          gatewayId: LITELLM_2_GATEWAY_ID,
          baseUrl: golden.gatewayUrl,
          apiKey: `${golden.secret}_second`,
        });
        // Each pass's planned clears, in pass order.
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
          // The first LiteLLM goes off: the cleanup asks about its key.
          await listPersonalGateways(personal, [LITELLM_2_GATEWAY_ID]);
          await eventually(() => passes.length > 1);
        } finally {
          stop();
        }
        // The default changes back with both on: each key is its own.
        await listPersonalGateways(personal, [
          LITELLM_2_GATEWAY_ID,
          LITELLM_GATEWAY_ID,
        ]);
        const keyOf = async (gatewayId: string): Promise<unknown> =>
          withoutTimes(
            await golden.loadCredential(personal, golden.gatewayUrl, gatewayId),
          );
        return {
          planned: passes,
          keys: {
            [LITELLM_GATEWAY_ID]: await keyOf(LITELLM_GATEWAY_ID),
            [LITELLM_2_GATEWAY_ID]: await keyOf(LITELLM_2_GATEWAY_ID),
          },
        };
      };
      const custody = await flowOf();
      golden.setOwnedCustody(false);
      const legacy = await flowOf();
      expect(custody).toEqual(legacy);
      expect(custody).toMatchObject({
        planned: [
          [],
          [
            {
              gatewayId: LITELLM_GATEWAY_ID,
              removedGateway: true,
              confirmRemoval: true,
            },
          ],
        ],
        keys: {
          [LITELLM_GATEWAY_ID]: { hasKey: true },
          [LITELLM_2_GATEWAY_ID]: { hasKey: true },
        },
      });
    });

    /**
     * Signs out, saves a device gateway at `GATEWAY_URL` with a key, then
     * signs the Personal account in; the hosted gateway reads as `hosted`
     * names it, and a hosted write runs `onWrite` first.
     */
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
      const harness = golden.harness();
      await golden.resetDeviceStore();
      await harness.useTarget('device');
      const DeviceRead = z.object({
        organizationId: z.string(),
        gateway: z
          .object({ revision: z.string(), baseUrl: z.string().nullable() })
          .loose()
          .nullable(),
      });
      const before = DeviceRead.parse(
        await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
      );
      await golden.invoke(IPC_CHANNELS.localModelGatewayUpdate, {
        expectedOrganizationId: before.organizationId,
        expectedRevision: before.gateway?.revision ?? 'absent',
        baseUrl: golden.gatewayUrl,
      });
      await golden.invoke(IPC_CHANNELS.localModelGatewayConnect, {
        expectedOrganizationId: before.organizationId,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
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

    /** The device gateway as the store the const selects holds it. */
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

    it('adopts the device key on a move to the account, clearing the device copy only at the revision the move read, as the legacy migration does', async () => {
      const migration =
        await import('../services/local-model-gateway-migration');
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const store = await import('../lib/local-model-gateway-store');
      const flowOf = async (custody: boolean): Promise<unknown> => {
        // The account takes the device's gateway.
        const moved = await deviceGatewayToMigrate({ hostedUrl: null });
        let adopted: unknown;
        try {
          await migration.chooseLocalModelGatewayMigration('device', 'absent');
          adopted = {
            writes: moved.writes,
            account: withoutTimes(
              await golden.loadCredential(moved.personal, golden.gatewayUrl),
            ),
            device: await deviceGatewayNow(),
          };
        } finally {
          moved.restore();
        }
        // The device copy is edited while the move writes the account's.
        const edited = await deviceGatewayToMigrate({
          hostedUrl: null,
          onWrite: async () => {
            const patch = {
              expectedOrganizationId: DEVICE_ORGANIZATION_ID,
              expectedRevision: edited.device.revision,
              displayName: 'Edited meanwhile',
            };
            if (custody) await callers.updateModelGatewayDevice(patch);
            else
              await store.updateLocalModelGateway({
                ...patch,
                expectedOrganizationId:
                  await store.getLocalModelGatewayOrganizationId(),
              });
          },
        });
        try {
          await migration.chooseLocalModelGatewayMigration('device', 'absent');
          return {
            adopted,
            fenced: {
              account: withoutTimes(
                await golden.loadCredential(edited.personal, golden.gatewayUrl),
              ),
              device: await deviceGatewayNow(),
            },
          };
        } finally {
          edited.restore();
        }
      };
      const custody = await flowOf(true);
      golden.setOwnedCustody(false);
      const legacy = await flowOf(false);
      expect(custody).toEqual(legacy);
      expect(custody).toMatchObject({
        adopted: {
          writes: [{ baseUrl: golden.gatewayUrl }],
          account: { hasKey: true },
          device: null,
        },
        fenced: {
          account: { hasKey: true },
          device: { displayName: 'Edited meanwhile' },
        },
      });
    });

    it('shows the conflict notice once per device revision and keeps the account’s gateway once chosen, as the legacy migration does', async () => {
      const migration =
        await import('../services/local-model-gateway-migration');
      const { BrowserWindow } = await import('electron');
      const store = await import('../lib/local-model-gateway-store');
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const access =
        await import('../canopy-runtime/electron-daemon-model-gateway-custody-access');
      // A pass ends at its kept-choice read, or at the notice record once it
      // asked for a window: each counted once settled, in either store.
      let keptReads = 0;
      let noticeRecords = 0;
      const readKept = store.readLocalModelGatewayKeptAccountChoice;
      const recordNotice = store.recordLocalModelGatewayConflictNotice;
      const readDevice = callers.readModelGatewayDeviceSnapshot;
      const recordChoice = access.recordDeviceModelGatewayChoiceInDaemon;
      const spies = [
        jest
          .spyOn(store, 'readLocalModelGatewayKeptAccountChoice')
          .mockImplementation((...args) =>
            readKept(...args).finally(() => {
              keptReads += 1;
            }),
          ),
        jest
          .spyOn(store, 'recordLocalModelGatewayConflictNotice')
          .mockImplementation((...args) =>
            recordNotice(...args).finally(() => {
              noticeRecords += 1;
            }),
          ),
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
        // One pass from a fresh start: it reads the account's gateway, then
        // settles within a few local reads and writes.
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
      let legacy: unknown;
      try {
        custody = await flowOf();
        golden.setOwnedCustody(false);
        legacy = await flowOf();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(custody).toEqual(legacy);
      expect(custody).toMatchObject({
        first: { asked: 1, notices: 1 },
        again: { asked: 1, notices: 1 },
        // Kept: the pass is done before it looks for a window.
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
          // The first device clear misses its fence, as a failed device
          // write leaves it: the account copy lands, the device's stays.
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
        // The second pass is the migration's first backoff retry.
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

    it('cancels a save aborted before it is sent as the legacy save does, and reports a sent save as the daemon stored it', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const runOf = async (
        abortAt: 'beforeSave' | 'session' | 'probe',
      ): Promise<unknown> => {
        const personal = await harness.useTarget('personal');
        await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey: '',
        });
        const controller = new AbortController();
        if (abortAt === 'probe')
          harness.duringNextModelRequest(() => {
            controller.abort();
          });
        const savesBefore = sentSaves.length;
        const session: { resume?: () => Promise<void> } = {};
        const run = await settings.saveModelGatewayCredentialInOrder(
          {
            organizationId: personal,
            baseUrl: golden.gatewayUrl,
            apiKey: golden.secret,
          },
          {
            signal: controller.signal,
            beforeSave: () => {
              if (abortAt === 'beforeSave') controller.abort();
              // Aborted while the save's session is being acquired.
              if (abortAt === 'session')
                session.resume = pauseNextSession(() => {
                  controller.abort();
                });
              return Promise.resolve();
            },
          },
        );
        // The cancel answered first; the session acquired after it sends nothing.
        await session.resume?.();
        // Whatever the daemon was sent has finished before the key is read.
        await Promise.all(daemonSaves);
        return {
          run: describeCustodyRun(run),
          savesSent: sentSaves.length - savesBefore,
          hasKey: hasKey(
            await golden.loadCredential(personal, golden.gatewayUrl),
          ),
        };
      };
      const cancelled = {
        run: {
          outcome: {
            error: {
              code: 'core.integration.modelGatewayCredential.cancelled',
            },
          },
        },
        hasKey: false,
      };
      const custody = {
        beforeSave: await runOf('beforeSave'),
        session: await runOf('session'),
        probe: await runOf('probe'),
      };
      golden.setOwnedCustody(false);
      const legacy = {
        beforeSave: await runOf('beforeSave'),
        probe: await runOf('probe'),
      };
      // Aborted before the send, its session wait included: nothing reaches
      // the daemon, as legacy.
      expect(custody.beforeSave).toEqual(legacy.beforeSave);
      expect(custody.beforeSave).toMatchObject({ ...cancelled, savesSent: 0 });
      expect(custody.session).toEqual(custody.beforeSave);
      expect(legacy.probe).toMatchObject(cancelled);
      // Sent: the daemon's save has no cancel, so it probes and stores, and
      // main reports that (a recorded difference), never a cancel beside a
      // stored key.
      expect(custody.probe).toMatchObject({
        run: { outcome: { result: { action: 'saved' } } },
        savesSent: 1,
        hasKey: true,
      });
    });

    it('rejects only the key a request leased when two gateways’ keys carry the same time, as imported keys can', async () => {
      const harness = golden.harness();
      const routing = await import('../agents/ai-credits-routing');
      const organizationId = await harness.useGatewayList([
        LITELLM_GATEWAY_ID,
        LITELLM_2_GATEWAY_ID,
      ]);
      const keyOf = (gatewayId: string): string =>
        `${golden.secret}_${gatewayId.slice(0, 4)}`;
      // Main's file sequences times per slot only, and its seed keeps them:
      // the default's key (the legacy slot) and the other gateway's share one.
      const record = (
        gatewayId: string,
      ): ModelGatewayDocument['records'][string] => ({
        accountId: HARNESS_ACCOUNT_ID,
        organizationId,
        gatewayId,
        apiKey: keyOf(gatewayId),
        baseUrlAtSave: golden.gatewayUrl,
        updatedAt: '2026-12-18T00:00:00.000Z',
      });
      await state.seedAccount({
        version: 2,
        records: {
          [modelGatewayCredentialKey(HARNESS_ACCOUNT_ID, organizationId)]:
            record(LITELLM_GATEWAY_ID),
          [modelGatewayCredentialKey(
            HARNESS_ACCOUNT_ID,
            organizationId,
            LITELLM_2_GATEWAY_ID,
          )]: record(LITELLM_2_GATEWAY_ID),
        },
      });
      const rowOf = (gatewayId: string): Promise<unknown> =>
        golden.loadCredential(organizationId, golden.gatewayUrl, gatewayId);
      const timeOf = async (gatewayId: string): Promise<unknown> => {
        const row = await rowOf(gatewayId);
        return typeof row === 'object' && row !== null
          ? Reflect.get(row, 'updatedAt')
          : undefined;
      };
      const times = [
        await timeOf(LITELLM_GATEWAY_ID),
        await timeOf(LITELLM_2_GATEWAY_ID),
      ];
      expect(times[0]).toEqual(expect.any(String));
      expect(times[1]).toBe(times[0]);
      const entryFor = (gatewayId: string): GatewayModelEntry =>
        ({
          origin: 'org-gateway',
          organizationId,
          baseUrl: golden.gatewayUrl,
          aiGatewayId: gatewayId,
        }) as unknown as GatewayModelEntry;
      const owner = { kind: 'organization', organizationId } as const;
      const run = await withPublishedChanges(async (published) => {
        const first = await routing.resolveOrgGatewayCredential(
          entryFor(LITELLM_GATEWAY_ID),
          owner,
        );
        const second = await routing.resolveOrgGatewayCredential(
          entryFor(LITELLM_2_GATEWAY_ID),
          owner,
        );
        // The first request's 401 lands after the second lease, naming no
        // gateway, as the Codex session's and OpenCode's do.
        await routing.markOrgGatewayCredentialRejected(
          organizationId,
          401,
          first.credentialVersion,
        );
        const lastErrorOf = async (gatewayId: string): Promise<unknown> => {
          const row = await rowOf(gatewayId);
          return typeof row === 'object' && row !== null
            ? (Reflect.get(row, 'lastError') ?? null)
            : 'no row';
        };
        return {
          keys: [first.apiKey, second.apiKey],
          sameReference: first.credentialVersion === second.credentialVersion,
          errors: {
            [LITELLM_GATEWAY_ID]: await lastErrorOf(LITELLM_GATEWAY_ID),
            [LITELLM_2_GATEWAY_ID]: await lastErrorOf(LITELLM_2_GATEWAY_ID),
          },
          // The other gateway's key still leases.
          next: (
            await routing.resolveOrgGatewayCredential(
              entryFor(LITELLM_2_GATEWAY_ID),
              owner,
            )
          ).apiKey,
          published: published.length,
        };
      });
      expect(run).toEqual({
        keys: [keyOf(LITELLM_GATEWAY_ID), keyOf(LITELLM_2_GATEWAY_ID)],
        sameReference: false,
        errors: {
          [LITELLM_GATEWAY_ID]: 'Gateway returned HTTP 401.',
          [LITELLM_2_GATEWAY_ID]: null,
        },
        next: keyOf(LITELLM_2_GATEWAY_ID),
        published: 1,
      });
    });

    it('names a legacy key for the default the account named before a default change, not the daemon’s newer one, as the legacy claim does', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const { startModelGatewayStaleKeyCleanup } =
        await import('../lib/model-gateway-stale-key-cleanup');
      const flowOf = async (custody: boolean): Promise<unknown> => {
        // An account of its own: no earlier scenario's key shares its slots.
        const personal = await harness.useTarget('personal', {
          accountId: custody ? 'acct-claim-custody' : 'acct-claim-legacy',
        });
        // Saved before the server listed gateways: the legacy slot, unnamed.
        await settings.saveModelGatewayCredentialInOrder({
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey: `${golden.secret}_legacy`,
        });
        await listPersonalGateways(personal, [
          LITELLM_GATEWAY_ID,
          LITELLM_2_GATEWAY_ID,
        ]);
        // The cleanup's first claim fails, so the key is still unnamed when
        // the default changes to the other gateway at the same URL; the
        // daemon's record holds the new default by the time main claims for
        // the account before it.
        const restore = custody
          ? ((): (() => void) => {
              state.force({ kind: 'storageUnavailable' });
              return () => state.force(null);
            })()
          : harness.interceptStoreWrites(() => {
              throw new Error('Store write refused');
            });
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
        const keyOf = async (gatewayId: string): Promise<unknown> =>
          withoutTimes(
            await golden.loadCredential(personal, golden.gatewayUrl, gatewayId),
          );
        return {
          [LITELLM_GATEWAY_ID]: await keyOf(LITELLM_GATEWAY_ID),
          [LITELLM_2_GATEWAY_ID]: await keyOf(LITELLM_2_GATEWAY_ID),
        };
      };
      const custody = await flowOf(true);
      golden.setOwnedCustody(false);
      const legacy = await flowOf(false);
      expect(custody).toEqual(legacy);
      // The key was the earlier default's: the new default never takes it.
      expect(custody).toMatchObject({
        [LITELLM_GATEWAY_ID]: { hasKey: true },
        [LITELLM_2_GATEWAY_ID]: { hasKey: false },
      });
    });

    it.each([
      ['left its URL', false],
      ['was removed', true],
    ] as const)(
      'clears the key of a gateway that %s once the daemon’s account catches up, after one admission wait',
      async (_label, removed) => {
        const harness = golden.harness();
        const settings = await import('../ipc/settings');
        const organizationId = await harness.useGatewayList([
          LITELLM_GATEWAY_ID,
          LITELLM_2_GATEWAY_ID,
        ]);
        const fingerprint = gatewayUrlFingerprint(golden.gatewayUrl) ?? '';
        const movedFingerprint =
          gatewayUrlFingerprint('https://moved-gateway.example.test') ?? '';
        /**
         * The account reporting `order`, each at the gateway URL except the
         * second gateway at `secondFingerprint`.
         */
        const list = async (
          order: readonly string[],
          secondFingerprint = fingerprint,
        ): Promise<void> => {
          await harness.useGatewayList(order);
          const read = await readCanopyCloudAccountWithStatus();
          if (read.status !== 'ok' || !read.entry)
            throw new Error('No account to report gateways for');
          await saveCanopyCloudAccount({
            ...read.entry,
            organizationModelGatewayConfigs: [
              {
                organizationId,
                enabled: true,
                configured: order.length > 0,
                baseUrlFingerprint: fingerprint,
                gateways: order.map((gatewayId) => ({
                  gatewayId,
                  enabled: true,
                  baseUrlFingerprint:
                    gatewayId === LITELLM_2_GATEWAY_ID
                      ? secondFingerprint
                      : fingerprint,
                })),
              },
            ],
          });
        };
        await list([LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID]);
        await settings.saveModelGatewayCredentialInOrder({
          organizationId,
          gatewayId: LITELLM_2_GATEWAY_ID,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        });
        expect(await state.lastErrors()).toHaveLength(1);
        // Main sees the second gateway leave its URL (still listed, so only
        // an endpoint clear deletes its key) or the list; the daemon still
        // reports it at the old URL.
        state.holdAccount();
        if (removed) await list([LITELLM_GATEWAY_ID]);
        else
          await list(
            [LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID],
            movedFingerprint,
          );
        admissions = 0;
        const moved =
          await settings.clearModelGatewayCredentialForRemovedGateway(
            organizationId,
            HARNESS_ACCOUNT_ID,
            removed ? undefined : fingerprint,
            removed
              ? { gatewayId: LITELLM_2_GATEWAY_ID, removed: true }
              : { gatewayId: LITELLM_2_GATEWAY_ID, wasDefault: false },
          );
        expect({
          moved,
          admissions,
          keys: (await state.lastErrors()).length,
        }).toEqual({ moved: true, admissions: 1, keys: 0 });
      },
    );

    it('keeps a moved gateway’s key cleanup pending while an admission times out with the daemon’s account behind, and clears it at the next account change', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const { startModelGatewayStaleKeyCleanup } =
        await import('../lib/model-gateway-stale-key-cleanup');
      const organizationId = await harness.useGatewayList([
        LITELLM_GATEWAY_ID,
        LITELLM_2_GATEWAY_ID,
      ]);
      const fingerprint = gatewayUrlFingerprint(golden.gatewayUrl) ?? '';
      /** One account update reporting `order`, each at the gateway URL. */
      const report = async (order: readonly string[]): Promise<void> => {
        const read = await readCanopyCloudAccountWithStatus();
        if (read.status !== 'ok' || !read.entry)
          throw new Error('No account to report gateways for');
        await saveCanopyCloudAccount({
          ...read.entry,
          organizationModelGatewayConfigs: [
            {
              organizationId,
              enabled: true,
              configured: order.length > 0,
              baseUrlFingerprint: fingerprint,
              gateways: order.map((gatewayId) => ({
                gatewayId,
                enabled: true,
                baseUrlFingerprint: fingerprint,
              })),
            },
          ],
        });
      };
      await report([LITELLM_GATEWAY_ID, LITELLM_2_GATEWAY_ID]);
      await settings.saveModelGatewayCredentialInOrder({
        organizationId,
        gatewayId: LITELLM_2_GATEWAY_ID,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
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
        // Main sees the second gateway leave; the daemon still reports it,
        // and the admission times out before it catches up.
        state.holdAccount();
        admissionTimesOut = true;
        admissions = 0;
        await report([LITELLM_GATEWAY_ID]);
        await eventually(() => passes > 1);
        const unconfirmed = {
          admissions,
          keys: (await state.lastErrors()).length,
        };
        // The next account update tries it again; the daemon catches up.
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
      const settings = await import('../ipc/settings');
      const organizationId = await golden.harness().useTarget('organization');
      await settings.saveModelGatewayCredentialInOrder({
        organizationId,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
      const published: string[] = [];
      const stop = callers.subscribeModelGatewayCustodyKeyChanges((changed) => {
        published.push(changed);
      });
      try {
        // The stream's attach: anything may have changed, either family.
        await eventually(
          () =>
            published.includes(organizationId) &&
            published.includes(DEVICE_ORGANIZATION_ID),
        );
        published.length = 0;
        // A write sent straight to the custody: no success path of main's
        // reports it.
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

    it('reports a sent save the daemon can’t confirm as outcome-unknown, never cancelled, when the caller aborted after sending it', async () => {
      const harness = golden.harness();
      const settings = await import('../ipc/settings');
      const personal = await harness.useTarget('personal');
      const controller = new AbortController();
      harness.duringNextModelRequest(() => {
        controller.abort();
      });
      outcomeUnknownNextSave = true;
      const run = await settings.saveModelGatewayCredentialInOrder(
        {
          organizationId: personal,
          baseUrl: golden.gatewayUrl,
          apiKey: golden.secret,
        },
        { signal: controller.signal },
      );
      await Promise.all(daemonSaves);
      expect({
        run: describeCustodyRun(run),
        hasKey: hasKey(
          await golden.loadCredential(personal, golden.gatewayUrl),
        ),
      }).toMatchObject({
        run: { outcome: { error: { code: CANOPY_OUTCOME_UNKNOWN_CODE } } },
        hasKey: true,
      });
    });

    it('shows a Personal gateway’s models once the custody reports the key an outcome-unknown save stored, as a save that returned does', async () => {
      const harness = golden.harness();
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
        // Only the custody's account event can refresh the Personal keys.
        await eventually(() => shown() > 0);
        // A gateway id's save has no typed outcome; its legacy call rejects.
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

    it('answers a URL another normalization changes as legacy does: a member is refused with no probe, a Personal owner probes the URL normalized once', async () => {
      const harness = golden.harness();
      const probedOf = async (
        target: 'organization' | 'personal',
      ): Promise<unknown> => {
        const organizationId = await harness.useTarget(target);
        harness.answer('models');
        harness.resetRequests();
        golden.takeValidations();
        const legacy = await golden.validate({
          organizationId,
          baseUrl: `${golden.gatewayUrl}/v1/v1`,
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
      const custody = {
        member: await probedOf('organization'),
        personal: await probedOf('personal'),
      };
      golden.setOwnedCustody(false);
      golden.setValidatePort(null);
      const legacy = {
        member: await probedOf('organization'),
        personal: await probedOf('personal'),
      };
      expect(custody).toEqual(legacy);
      // Never a path outside the member's policy URL: refused outright.
      expect(custody.member).toMatchObject({ probed: [] });
      expect(custody.personal).not.toMatchObject({ probed: [] });
    });

    it('classifies an organization the account names as hosted while the device family is unreadable, so OpenCode still leases its key; a device route still fails', async () => {
      const harness = golden.harness();
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const routing = await import('../agents/ai-credits-routing');
      const settings = await import('../ipc/settings');
      const organizationId = await harness.useTarget('organization');
      await settings.saveModelGatewayCredentialInOrder({
        organizationId,
        baseUrl: golden.gatewayUrl,
        apiKey: golden.secret,
      });
      const outcomeOf = (run: () => Promise<unknown>): Promise<unknown> =>
        run().then(
          (value) => ({ value }),
          (error: unknown) => ({
            refused: error instanceof Error ? error.message : 'none',
          }),
        );
      state.failDeviceReads(true);
      try {
        const entry = {
          origin: 'org-gateway',
          organizationId,
          baseUrl: golden.gatewayUrl,
        } as unknown as GatewayModelEntry;
        const owner = { kind: 'organization', organizationId } as const;
        // OpenCode's lease opener: the route's classification, then its key.
        expect({
          hosted: await outcomeOf(() =>
            callers.isModelGatewayDeviceRoute(organizationId.toUpperCase()),
          ),
          key: await outcomeOf(async () => {
            const credential = await routing.resolveOrgGatewayCredential(
              entry,
              owner,
            );
            return 'apiKey' in credential ? credential.apiKey : null;
          }),
          device: await outcomeOf(() =>
            callers.isModelGatewayDeviceRoute(DEVICE_ORGANIZATION_ID),
          ),
          unknown: await outcomeOf(() =>
            callers.isModelGatewayDeviceRoute(golden.refusedOrganizationId),
          ),
        }).toEqual({
          hosted: { value: false },
          key: { value: golden.secret },
          device: { refused: expect.any(String) as unknown },
          unknown: { refused: expect.any(String) as unknown },
        });
      } finally {
        state.failDeviceReads(false);
      }
      // A readable device family answers as before, for either organization.
      await expect(
        callers.isModelGatewayDeviceRoute(organizationId),
      ).resolves.toBe(false);
      await expect(
        callers.isModelGatewayDeviceRoute(DEVICE_ORGANIZATION_ID),
      ).resolves.toBe(true);
    });

    it('drops the device hosts when the re-read after a reported device change fails, and restores them from the next good read', async () => {
      const harness = golden.harness();
      const callers =
        await import('../canopy-runtime/model-gateway-custody-callers');
      const DeviceRead = z.object({
        organizationId: z.string(),
        gateway: z.object({ revision: z.string() }).loose().nullable(),
      });
      await golden.resetDeviceStore();
      await harness.useTarget('device');
      await callers.primeModelGatewayDeviceHosts();
      const before = DeviceRead.parse(
        await golden.invoke(IPC_CHANNELS.localModelGatewayRead),
      );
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
      // The gateway moves; the re-read its change starts can't be answered.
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
      // Within 5 seconds a lookup doesn't read again; after, it does.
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
