import {
  createCanopyDispatcher,
  type CanopyInstructionOptions,
} from '@canopy/core-runtime';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/daemon';
import type {
  ModelGatewayCustody,
  ModelGatewayCustodyFailure,
  ModelGatewayDocument,
} from '@canopy/core-runtime/node/vault';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
  VAULT_EXECUTION_READ_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createDaemonModelGatewayCustodyModule } from '../../../../../core-daemon/src/integration-model-gateway-custody';
import { createModelGatewayProbe } from '../../../../../core-daemon/src/model-gateway-probe';
import {
  resetModelGatewayCustodyAccessForTests,
  setModelGatewayCustodyRouteForTests,
  type ModelGatewayCustodyClient,
} from '../../canopy-runtime/electron-daemon-model-gateway-custody-access';
import { resetModelGatewayCustodyCallersForTests } from '../../canopy-runtime/model-gateway-custody-callers';
import { readCanopyCloudAccountWithStatus } from '../../lib/canopy-cloud-account-store';
import { subject } from '../../../../../../packages/core-runtime/src/node/vault/repository/__tests__/model-gateway-custody-suite';

export interface InProcessGatewayCustody {
  readonly custody: ModelGatewayCustody;
  accountDocument(): Promise<ModelGatewayDocument | null>;
  storedKey(
    organizationId: string,
    baseUrl: string,
    gatewayId?: string,
  ): Promise<string | null>;
  deviceDocument(): Promise<unknown>;
  readonly deviceOrganizationId: string;
  force(failure: ModelGatewayCustodyFailure | null): void;
  failDeviceReads(failing: boolean): void;
  failVaultWrites(failing: boolean): void;
  writes(): number;
  probe(params: unknown, signal?: AbortSignal): Promise<unknown>;
  dispose(): void;
}

const readMainAccount = readCanopyCloudAccountWithStatus;

const DEVICE_ORGANIZATION_ID = '9d3e7c55-6b1a-4f0e-8c2d-5a4b3c2d1e0f';

const CALLER: CanopyCallerDescriptor = {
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

export async function installInProcessGatewayCustody(): Promise<InProcessGatewayCustody> {
  let vaultWritesFail = false;
  const target = await subject({
    deviceOrganizationId: DEVICE_ORGANIZATION_ID,
    faults: {
      beforeWrite: () => {
        if (vaultWritesFail) throw new Error('Injected vault write failure');
      },
    },
  });
  const real = target.custody;
  let forced: ModelGatewayCustodyFailure | null = null;
  let deviceReadsFail = false;
  async function syncAccount(): Promise<void> {
    const read = await readMainAccount();
    target.cloud.record =
      read.status === 'ok' && read.entry
        ? readCloudAccountRecord(JSON.parse(JSON.stringify(read.entry)))
        : null;
  }
  function synced<A extends unknown[], R>(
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
    authorize: synced((input) => real.authorize(input)),
    save: synced((input) => real.save(input)),
    clear: synced((input) => real.clear(input)),
    clearForEndpoint: synced((input) => real.clearForEndpoint(input)),
    clearForRemovedGateway: synced((input) =>
      real.clearForRemovedGateway(input),
    ),
    listGatewayIds: synced((input) => real.listGatewayIds(input)),
    claimLegacy: synced((input) => real.claimLegacy(input)),
    adoptDevice: synced((input) => real.adoptDevice(input)),
    status: synced((input) => real.status(input)),
    lease: synced((input) => real.lease(input)),
    reject: synced((input) => real.reject(input)),
    probeKey: synced((input) => real.probeKey(input)),
    readDevice: async (input) =>
      deviceReadsFail
        ? { kind: 'storageUnavailable' }
        : synced((read: typeof input) => real.readDevice(read))(input),
    updateDevice: synced((patch, fence) => real.updateDevice(patch, fence)),
    clearDevice: synced((input) => real.clearDevice(input)),
    recordConflictNotice: synced((input) => real.recordConflictNotice(input)),
    readKeptAccountChoice: synced((input) => real.readKeptAccountChoice(input)),
    recordKeptAccountChoice: synced((input) =>
      real.recordKeptAccountChoice(input),
    ),
  };
  const module = createDaemonModelGatewayCustodyModule({
    custody,
    probe: createModelGatewayProbe({
      send: (...args) => globalThis.fetch(...args),
    }),
    blockedByEgress: () => Promise.resolve(() => false),
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions,
    handlers: module.handlers,
  });
  type SentOptions =
    | Partial<Pick<CanopyInstructionOptions, 'metadata' | 'signal'>>
    | undefined;
  const client = {
    query: (
      name: string,
      params: unknown,
      sent: SentOptions,
    ): Promise<unknown> =>
      dispatcher.query(name, params, {
        caller: CALLER,
        ...(sent?.signal ? { signal: sent.signal } : {}),
      }),
    instruction: (
      name: string,
      params: unknown,
      sent: SentOptions,
    ): Promise<unknown> =>
      dispatcher.instruction(name, params, {
        caller: CALLER,
        ...(sent?.metadata ? { metadata: sent.metadata } : {}),
        ...(sent?.signal ? { signal: sent.signal } : {}),
      }),
    identity: { runtimeId: 'runtime', daemonEpoch: 'epoch-1' },
    openStream: (): Promise<unknown> => {
      const frames = new Set<(frame: unknown) => void>();
      const stop = real.onChange((change) => {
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
    client: () =>
      Promise.resolve(client as unknown as ModelGatewayCustodyClient),
    isLatched: () => false,
    credentialRoute: { seedFamily: () => Promise.resolve() },
    admission: () => Promise.resolve(true),
  });
  const PROBE = 'core.integration.modelGateway.credential.probe';
  return {
    custody,
    deviceOrganizationId: DEVICE_ORGANIZATION_ID,
    accountDocument: () => target.accountDocument(),
    deviceDocument: () => target.deviceDocument(),
    force: (failure) => {
      forced = failure;
    },
    failDeviceReads: (failing) => {
      deviceReadsFail = failing;
    },
    failVaultWrites: (failing) => {
      vaultWritesFail = failing;
    },
    writes: () => target.changes.length,
    probe: (params, signal) =>
      dispatcher.instruction(PROBE, params, {
        caller: CALLER,
        ...(signal ? { signal } : {}),
      }),
    storedKey: async (organizationId, baseUrl, gatewayId) => {
      const url = normalizeModelGatewayBaseUrl(baseUrl);
      const record = Object.values(
        (await target.accountDocument())?.records ?? {},
      ).find(
        (candidate) =>
          candidate.organizationId === organizationId &&
          normalizeModelGatewayBaseUrl(candidate.baseUrlAtSave) === url &&
          (gatewayId === undefined || candidate.gatewayId === gatewayId),
      );
      return record?.apiKey ?? null;
    },
    dispose: () => {
      target.dispose();
      resetModelGatewayCustodyAccessForTests();
      resetModelGatewayCustodyCallersForTests();
    },
  };
}
