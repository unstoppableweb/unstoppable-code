import { randomBytes, randomUUID } from 'node:crypto';
import { COPILOT_SEALED_IMPORT_SWITCH } from '@canopy/core-platform/copilot-sealed-import-switch';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  COPILOT_SEALED_IMPORT_FAMILY,
  type CopilotGrantResult,
} from '@canopy/core-runtime/node/vault';
import {
  CORE_VAULT_COPILOT_CONNECTION_GRANT,
  type VaultCopilotGrantResult,
  type VaultCopilotImportResult,
  type VaultCopilotSetupResult,
} from '@canopy/protocol/canopy-core';
import { COPILOT_VAULT_REFUSALS } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import {
  copilotPolicyProjection,
  createCopilotFrameDemux,
  type CopilotConsumerChannel,
  type CopilotConsumerLaunchOptions,
  type CopilotFrameDemux,
} from '@canopy/desktop-shared/node/copilot/consumer-transport';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { sealsCopilotGrants } from '../canopy-runtime/spawn-seed-server-proof';
import { CopilotVaultUnavailableError } from './connection-proxy';
import type { CopilotVaultConnectionPort } from './vault-connection';
import type {
  CopilotSeedImportAdmission,
  CopilotSeedImportPort,
} from './seed-handoff';

const STATUS = 'core.vault.copilot.connection.status' as const;
const DEMAND = 'core.vault.copilot.connection.demand' as const;
const RESUME = 'core.vault.copilot.connection.resume' as const;
const CANCEL = 'core.vault.copilot.connection.cancel' as const;
const REMOVE_PENDING = 'core.vault.copilot.connection.removePending' as const;
const REMOVE = 'core.vault.copilot.connection.remove' as const;
const SETUP = 'core.vault.copilot.connection.setup' as const;
const SETUP_ABORT = 'core.vault.copilot.connection.setup.abort' as const;
const REVOKE = 'core.vault.copilot.connection.revoke' as const;
const REOPEN = 'core.vault.copilot.connection.reopen' as const;
const RELEASE = 'core.vault.copilot.connection.release' as const;
const IMPORT = 'core.vault.copilot.import' as const;
const RECOVER = 'core.vault.copilot.import.recover' as const;
const POLICY_PROJECT = 'core.agent.copilotRecipient.policy.project' as const;
const POLICY_RELEASE = 'core.agent.copilotRecipient.policy.release' as const;
const OPEN = 'core.agent.copilotRecipient.open' as const;
const RECEIVE = 'core.agent.copilotRecipient.receive' as const;
const ACK = 'core.agent.copilotRecipient.ack' as const;
const DISCONNECT = 'core.agent.copilotRecipient.disconnect' as const;
const FRAMES = 'core.agent.copilotRecipient.frames' as const;
const OPERATIONS = [
  STATUS,
  DEMAND,
  RESUME,
  CANCEL,
  REMOVE_PENDING,
  REMOVE,
  SETUP,
  SETUP_ABORT,
  REVOKE,
  REOPEN,
  RELEASE,
  IMPORT,
  RECOVER,
  POLICY_PROJECT,
  POLICY_RELEASE,
  OPEN,
  RECEIVE,
  ACK,
  DISCONNECT,
  FRAMES,
] as const;

const CALL_TIMEOUT_MS = 10_000;
const SLOW_CALL_TIMEOUT_MS = 120_000;

export function copilotVaultConnectionSelected(os: string | null): boolean {
  return (
    os !== null &&
    Object.prototype.hasOwnProperty.call(COPILOT_SEALED_IMPORT_SWITCH, os) &&
    Reflect.get(COPILOT_SEALED_IMPORT_SWITCH, os) === true &&
    sealsCopilotGrants(os)
  );
}

export function copilotVaultRestartToConnectError(): CopilotVaultUnavailableError {
  return new CopilotVaultUnavailableError({
    kind: 'restart-background-service',
    message: COPILOT_VAULT_REFUSALS['restart-background-service'],
  });
}

export function copilotVaultOwnedElsewhereError(): CopilotVaultUnavailableError {
  return new CopilotVaultUnavailableError({
    kind: 'take-over-background-service',
    message: COPILOT_VAULT_REFUSALS['take-over-background-service'],
  });
}

export type CopilotVaultRouteSessions = Pick<
  ElectronDaemonRouteSessions<ElectronDaemonClient>,
  'run'
>;

function routeUnavailable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "Copilot isn't available while the background service is unreachable.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

function boundedRouteSessions(
  lease: CopilotVaultRouteSessions,
  boundMs: number,
): CopilotVaultRouteSessions {
  return {
    run<T>(
      operation: string,
      work: (
        client: ElectronDaemonClient,
        callOptions: {
          readonly metadata: { readonly deadlineAt: string };
          readonly signal: AbortSignal;
        },
      ) => Promise<T>,
    ): Promise<T> {
      const endsAt = Date.now() + boundMs;
      const bound = AbortSignal.timeout(boundMs);
      return new Promise<T>((resolve, reject) => {
        const expire = (): void => reject(routeUnavailable());
        bound.addEventListener('abort', expire, { once: true });
        lease
          .run(operation, (client, callOptions) => {
            if (bound.aborted) return Promise.reject(routeUnavailable());
            return work(client, {
              metadata: {
                deadlineAt: new Date(
                  Math.min(Date.parse(callOptions.metadata.deadlineAt), endsAt),
                ).toISOString(),
              },
              signal: AbortSignal.any([callOptions.signal, bound]),
            });
          })
          .then(resolve, reject)
          .finally(() => bound.removeEventListener('abort', expire));
      });
    },
  };
}

export function createCopilotVaultRouteSessions(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    | 'operations'
    | 'clientInstanceId'
    | 'grants'
    | 'unavailable'
    | 'notOffered'
    | 'rpcTimeoutMs'
  >,
): {
  readonly sessions: CopilotVaultRouteSessions;
  readonly setupSessions: CopilotVaultRouteSessions;
} {
  const lease = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    ...host,
    rpcTimeoutMs: SLOW_CALL_TIMEOUT_MS,
    operations: OPERATIONS,
    clientInstanceId: 'electron-main:copilot-vault',
    grants: [CORE_VAULT_COPILOT_CONNECTION_GRANT],
    unavailable: routeUnavailable,
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: "The background service doesn't serve Copilot.",
        retry: { kind: 'never' },
      }),
  });
  return {
    sessions: boundedRouteSessions(lease, CALL_TIMEOUT_MS),
    setupSessions: lease,
  };
}

function grantResult(result: VaultCopilotGrantResult): CopilotGrantResult {
  switch (result.kind) {
    case 'blocked':
      return { kind: 'blocked', reason: result.reason };
    case 'ready':
      return { kind: 'ready', head: result.head };
    case 'pending':
      return {
        kind: 'pending',
        operationId: result.operationId,
        operation: result.operation,
      };
    case 'removed':
      return { kind: 'removed' };
    case 'delivered':
      return {
        kind: 'delivered',
        expiresAt: result.expiresAt,
        committedPin: result.committedPin,
      };
  }
}

function importResult(
  result: VaultCopilotImportResult,
): VaultCopilotImportResult {
  switch (result.kind) {
    case 'published':
      return { kind: 'published' };
    case 'refused':
      return { kind: 'refused', reason: result.reason };
    case 'unresolved':
      return { kind: 'unresolved' };
  }
}

type SetupOutcome = Awaited<ReturnType<CopilotVaultConnectionPort['setup']>>;
function setupOutcome(result: VaultCopilotSetupResult): SetupOutcome {
  const operation =
    'setupOperationId' in result && result.setupOperationId !== undefined
      ? { setupOperationId: result.setupOperationId }
      : {};
  if (result.kind === 'probe-failed')
    return { kind: 'probe-failed', reason: result.reason, ...operation };
  if (result.kind === 'blocked')
    return { kind: 'blocked', reason: result.reason, ...operation };
  return grantResult(result);
}

interface Frames {
  readonly client: ElectronDaemonClient;
  readonly demux: CopilotFrameDemux;
  ready: Promise<void>;
  handle?: { close(): void };
  detach?: () => void;
  ended: boolean;
}

export interface CopilotVaultDaemonPortOptions {
  readonly sessions: CopilotVaultRouteSessions;
  readonly setupSessions: CopilotVaultRouteSessions;
  readonly environment: (
    launch: CopilotConsumerLaunchOptions,
  ) => Readonly<Record<string, string | undefined>>;
  readonly ownsDaemon: () => boolean;
  readonly daemonHeldElsewhere: () => Promise<boolean>;
}

export function createCopilotVaultDaemonPort(
  options: CopilotVaultDaemonPortOptions,
): CopilotVaultConnectionPort & CopilotSeedImportPort {
  const { sessions, setupSessions } = options;
  let closed = false;
  let used = false;
  let released: Promise<void> | undefined;
  let control: Promise<void> = Promise.resolve();
  let revokeUnconfirmed = false;
  const policies = new Map<string, ElectronDaemonClient>();
  let frames: Frames | undefined;

  function admit(): void {
    if (closed) throw new CopilotVaultUnavailableError();
  }
  async function typed(error: unknown): Promise<Error> {
    if (error instanceof CopilotVaultUnavailableError) return error;
    if (await options.daemonHeldElsewhere())
      return copilotVaultOwnedElsewhereError();
    return Object.assign(new CopilotVaultUnavailableError(), { cause: error });
  }
  async function call<T>(
    via: CopilotVaultRouteSessions,
    operation: (typeof OPERATIONS)[number],
    work: (
      client: ElectronDaemonClient,
      callOptions: {
        readonly metadata: { readonly deadlineAt: string };
        readonly signal: AbortSignal;
      },
    ) => Promise<T>,
  ): Promise<T> {
    await control;
    admit();
    used = true;
    try {
      return await via.run(operation, work);
    } catch (error) {
      throw await typed(error);
    }
  }
  function sendOrdered(
    operation: typeof REVOKE | typeof REOPEN,
    settled: (ok: boolean) => void,
  ): void {
    if (closed) return;
    used = true;
    control = control.then(async (): Promise<void> => {
      try {
        await sessions.run(operation, (client, callOptions) =>
          client.instruction(operation, {}, callOptions),
        );
        settled(true);
      } catch {
        settled(false);
      }
    });
  }

  function endFrames(entry: Frames): void {
    if (entry.ended) return;
    entry.ended = true;
    if (frames === entry) frames = undefined;
    entry.detach?.();
    entry.handle?.close();
    entry.demux.closeAll();
  }
  async function framesFor(client: ElectronDaemonClient): Promise<Frames> {
    const current = frames;
    if (
      current &&
      current.client === client &&
      !current.ended &&
      !client.signal.aborted
    ) {
      await current.ready;
      if (current.ended) throw new CopilotVaultUnavailableError();
      return current;
    }
    if (current) endFrames(current);
    const entry: Frames = {
      client,
      demux: createCopilotFrameDemux({
        ack: async (channelId, seq, ok) => {
          await client.instruction(
            ACK,
            { channelId, seq, ok },
            { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
          );
        },
      }),
      ready: Promise.resolve(),
      ended: false,
    };
    frames = entry;
    const stop = (): void => endFrames(entry);
    client.signal.addEventListener('abort', stop, { once: true });
    entry.detach = (): void => client.signal.removeEventListener('abort', stop);
    entry.ready = client
      .openStream(
        FRAMES,
        { cursor: null },
        {
          onFrame: (frame): void => {
            if (entry.ended) return;
            if (frame.kind === 'end') endFrames(entry);
            else entry.demux.dispatch(frame.item);
          },
        },
      )
      .then(
        (handle) => {
          entry.handle = handle;
          if (entry.ended) handle.close();
        },
        (error: unknown) => {
          endFrames(entry);
          throw error;
        },
      );
    if (client.signal.aborted) stop();
    await entry.ready;
    if (entry.ended) throw new CopilotVaultUnavailableError();
    return entry;
  }
  function sendDisconnect(
    client: ElectronDaemonClient,
    channelId: string,
  ): void {
    if (client.signal.aborted) return;
    void client
      .instruction(
        DISCONNECT,
        { channelId },
        { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
      )
      .catch(() => undefined);
  }

  function release(): Promise<void> {
    if (released) return released;
    closed = true;
    if (frames) endFrames(frames);
    const wasUsed = used;
    released = (async (): Promise<void> => {
      await control;
      if (!wasUsed) return;
      await sessions
        .run(RELEASE, (client, callOptions) =>
          client.instruction(RELEASE, {}, callOptions),
        )
        .then(
          () => undefined,
          () => undefined,
        );
    })();
    return released;
  }

  return {
    async admitSetup(): Promise<void> {
      const proven = await call(sessions, STATUS, (client) =>
        Promise.resolve(
          client.serverProven === true &&
            client.sealForProvenServer !== undefined,
        ),
      );
      if (!proven) throw copilotVaultRestartToConnectError();
    },
    status: () =>
      call(sessions, STATUS, async (client, callOptions) =>
        grantResult(await client.query(STATUS, {}, callOptions)),
      ),
    demand: () =>
      call(sessions, DEMAND, async (client, callOptions) =>
        grantResult(await client.instruction(DEMAND, {}, callOptions)),
      ),
    resume: (operationId) =>
      call(sessions, RESUME, async (client, callOptions) =>
        grantResult(
          await client.instruction(RESUME, { operationId }, callOptions),
        ),
      ),
    cancel: (operationId) =>
      call(sessions, CANCEL, async (client, callOptions) =>
        grantResult(
          await client.instruction(CANCEL, { operationId }, callOptions),
        ),
      ),
    removePending: (operationId) =>
      call(sessions, REMOVE_PENDING, async (client, callOptions) =>
        grantResult(
          await client.instruction(
            REMOVE_PENDING,
            { operationId },
            callOptions,
          ),
        ),
      ),
    remove: (epoch) =>
      call(sessions, REMOVE, async (client, callOptions) =>
        grantResult(await client.instruction(REMOVE, { epoch }, callOptions)),
      ),
    recoverRuntimeReceipts: () => Promise.resolve(),
    async setup(grant, expectedGeneration, signal): Promise<SetupOutcome> {
      signal.throwIfAborted();
      const setupId = randomUUID();
      const generation = randomBytes(32).toString('hex');
      return call(setupSessions, SETUP, async (client, callOptions) => {
        if (
          client.serverProven !== true ||
          client.sealForProvenServer === undefined
        )
          throw copilotVaultRestartToConnectError();
        signal.throwIfAborted();
        const material = Buffer.from(JSON.stringify(grant), 'utf8');
        let envelope: string;
        try {
          envelope = await client.sealForProvenServer(
            COPILOT_SEALED_IMPORT_FAMILY,
            generation,
            material,
          );
        } catch {
          throw copilotVaultRestartToConnectError();
        } finally {
          material.fill(0);
        }
        signal.throwIfAborted();
        const abort = (): void => {
          if (client.signal.aborted) return;
          void client
            .instruction(
              SETUP_ABORT,
              { setupId },
              { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
            )
            .catch(() => undefined);
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
          return setupOutcome(
            await client.instruction(
              SETUP,
              { setupId, generation, expectedGeneration, envelope },
              callOptions,
            ),
          );
        } finally {
          signal.removeEventListener('abort', abort);
        }
      });
    },
    async admitImport(): Promise<CopilotSeedImportAdmission> {
      try {
        return await call(sessions, IMPORT, (client) =>
          Promise.resolve<CopilotSeedImportAdmission>({
            daemonEpoch: client.identity.daemonEpoch,
            kind:
              client.serverProven === true &&
              client.sealForProvenServer !== undefined
                ? 'ready'
                : 'unproven',
          }),
        );
      } catch (error) {
        if (
          error instanceof CopilotVaultUnavailableError &&
          error.repair === 'take-over-background-service'
        )
          return { kind: 'not-owner' };
        const cause: unknown =
          error instanceof Error ? Reflect.get(error, 'cause') : undefined;
        return cause instanceof CanopyOperationError &&
          cause.payload.kind === 'capability_unavailable'
          ? { kind: 'not-composed' }
          : { kind: 'unavailable' };
      }
    },
    async importSealed(
      generation,
      predecessorGeneration,
      grantBytes,
    ): Promise<VaultCopilotImportResult> {
      try {
        return await call(
          setupSessions,
          IMPORT,
          async (client, callOptions) => {
            if (
              client.serverProven !== true ||
              client.sealForProvenServer === undefined
            )
              throw copilotVaultRestartToConnectError();
            let envelope: string;
            try {
              envelope = await client.sealForProvenServer(
                COPILOT_SEALED_IMPORT_FAMILY,
                generation,
                grantBytes,
              );
            } catch {
              throw copilotVaultRestartToConnectError();
            } finally {
              grantBytes.fill(0);
            }
            return importResult(
              await client.instruction(
                IMPORT,
                { generation, predecessorGeneration, envelope },
                callOptions,
              ),
            );
          },
        );
      } finally {
        grantBytes.fill(0);
      }
    },
    ownsDaemon: () => options.ownsDaemon(),
    recoverImport: () =>
      call(
        setupSessions,
        RECOVER,
        async (client, callOptions) =>
          (await client.instruction(RECOVER, {}, callOptions)).outcome,
      ),
    revoke(): void {
      sendOrdered(REVOKE, (ok) => {
        if (!ok) revokeUnconfirmed = true;
      });
    },
    reopen(): void {
      sendOrdered(REOPEN, (ok) => {
        if (ok) revokeUnconfirmed = false;
      });
    },
    close(): void {
      void release();
    },
    quiesce: release,
    async projectPolicy(request, launch): Promise<string> {
      if (!launch) throw new CopilotVaultUnavailableError();
      const environment = Object.fromEntries(
        Object.entries(options.environment(launch)).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, value]],
        ),
      );
      const params = copilotPolicyProjection(request, {
        ...launch,
        environment,
      });
      return call(sessions, POLICY_PROJECT, async (client, callOptions) => {
        const { policyKey } = await client.instruction(
          POLICY_PROJECT,
          params,
          callOptions,
        );
        policies.set(policyKey, client);
        return policyKey;
      });
    },
    releasePolicy(policyKey): void {
      const client = policies.get(policyKey);
      policies.delete(policyKey);
      if (!client || client.signal.aborted) return;
      void client
        .instruction(
          POLICY_RELEASE,
          { policyKey },
          { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
        )
        .catch(() => undefined);
    },
    async open(
      purpose,
      audience,
      policyKey,
      write,
      signal,
    ): Promise<CopilotConsumerChannel> {
      signal?.throwIfAborted();
      const channelId = randomUUID();
      const receives = new Map<
        string,
        { resolve(): void; reject(error: Error): void }
      >();
      let live = true;
      const settleAll = (): void => {
        live = false;
        for (const pending of receives.values())
          pending.reject(new CopilotVaultUnavailableError());
        receives.clear();
      };
      let stream: Frames | undefined;
      let opened: CopilotConsumerChannel['opened'];
      try {
        opened = await call(
          setupSessions,
          OPEN,
          async (client, callOptions) => {
            if (revokeUnconfirmed) throw new CopilotVaultUnavailableError();
            if (policyKey !== undefined && policies.get(policyKey) !== client)
              throw new CopilotVaultUnavailableError();
            const carrier = await framesFor(client);
            carrier.demux.register(channelId, {
              write,
              received(token, ok): void {
                const pending = receives.get(token);
                if (!pending) return;
                receives.delete(token);
                if (ok) pending.resolve();
                else pending.reject(new CopilotVaultUnavailableError());
              },
              closed: settleAll,
            });
            stream = carrier;
            const result = await client.instruction(
              OPEN,
              {
                channelId,
                purpose,
                audience,
                ...(policyKey === undefined ? {} : { policyKey }),
              },
              {
                metadata: callOptions.metadata,
                signal: signal
                  ? AbortSignal.any([callOptions.signal, signal])
                  : callOptions.signal,
              },
            );
            return result.opened;
          },
        );
      } catch (error) {
        if (stream) {
          stream.demux.unregister(channelId);
          sendDisconnect(stream.client, channelId);
        }
        throw error;
      }
      const carrier = stream;
      if (!carrier || opened.kind !== 'opened') {
        carrier?.demux.unregister(channelId);
        settleAll();
      } else if (!live || carrier.ended) {
        carrier.demux.unregister(channelId);
        settleAll();
        sendDisconnect(carrier.client, channelId);
      }
      const disconnect = (): void => {
        if (!live || !carrier) return;
        carrier.demux.unregister(channelId);
        sendDisconnect(carrier.client, channelId);
      };
      return {
        opened,
        async receive(encoded): Promise<void> {
          if (!live || !carrier || carrier.ended)
            throw new CopilotVaultUnavailableError();
          const token = randomUUID();
          const settled = new Promise<void>((resolve, reject) => {
            receives.set(token, { resolve, reject });
          });
          void settled.catch(() => undefined);
          try {
            await carrier.client.instruction(
              RECEIVE,
              {
                channelId,
                token,
                encoded: Buffer.from(encoded, 'utf8').toString('base64'),
              },
              { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
            );
          } catch (error) {
            receives.delete(token);
            disconnect();
            throw await typed(error);
          }
          return settled;
        },
        disconnect,
      };
    },
  };
}
