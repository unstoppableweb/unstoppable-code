import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyDispatcherStreamHandlerMap,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  COPILOT_SEALED_IMPORT_FAMILY,
  CopilotVaultGrantSchema,
  type CopilotGrantHead,
  type CopilotGrantResult,
  type CopilotVaultGrant,
} from '@canopy/core-runtime/node/vault';
import {
  CORE_AGENT_COPILOT_RECIPIENT_CHANNELS_MAX,
  CORE_AGENT_COPILOT_RECIPIENT_ERROR_CODE,
  CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_COPILOT_RECIPIENT_POLICIES_MAX,
  CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS,
  CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS,
  vaultError,
  type CanopyErrorKind,
  type CopilotLaunchProjection,
  type CopilotPolicyProjection,
  type CoreAgentCopilotRecipientFrameItem,
  type VaultCopilotGrantResult,
  type VaultCopilotSetupResult,
} from '@canopy/protocol/canopy-core';
import {
  COPILOT_RECIPIENT_LIMITS,
  CopilotLocalRequestSchema,
  type CopilotRecipientOutcome,
} from '@canopy/protocol/copilot-recipient';
import type { DaemonCopilotPilotHandle } from './copilot-pilot';

export interface DaemonCopilotPolicyProjection {
  readonly policy?: CopilotPolicyProjection;
  readonly launch: CopilotLaunchProjection;
}

export interface DaemonCopilotPolicyStore {
  project(projection: DaemonCopilotPolicyProjection): string;
  resolve(
    policyKey: string | undefined,
  ): DaemonCopilotPolicyProjection | undefined;
  release(policyKey: string): void;
}

export function createDaemonCopilotPolicyStore(): DaemonCopilotPolicyStore {
  const projections = new Map<string, DaemonCopilotPolicyProjection>();
  return {
    project(projection) {
      const policyKey = randomUUID();
      projections.set(policyKey, projection);
      return policyKey;
    },
    resolve(policyKey) {
      if (policyKey === undefined) return undefined;
      const projection = projections.get(policyKey);
      if (!projection) throw new Error('Copilot policy unavailable.');
      return projection;
    },
    release(policyKey) {
      projections.delete(policyKey);
    },
  };
}

export interface DaemonCopilotVaultConnectionOptions {
  pilot(): Promise<DaemonCopilotPilotHandle>;
  unseal(family: string, generation: string, envelope: Uint8Array): Uint8Array;
  admitReopen(head: Pick<CopilotGrantHead, 'origin'>): Promise<boolean>;
  setupCommitted?(): void;
  reopened?(
    handle: DaemonCopilotPilotHandle,
    origin: CopilotGrantHead['origin'],
  ): void;
  stopped(): boolean;
  readonly policies: DaemonCopilotPolicyStore;
}

export interface DaemonCopilotVaultConnection {
  readonly module: RuntimeModule;
  reopen(): Promise<void>;
  leaseEnded(leaseId: string): void;
  stop(): void;
}

const RECEIVES_MAX = 32;
const REQUESTS_MAX = 4096;
const STREAM_ITEMS_MAX = 1024;
const STREAM_ITEMS_RESERVED = 2 * CORE_AGENT_COPILOT_RECIPIENT_CHANNELS_MAX;
const LEASE_RECEIVES_MAX = 512;

type Streams = typeof CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS;
type FrameSink = Parameters<
  CanopyDispatcherStreamHandlerMap<Streams>['core.agent.copilotRecipient.frames']
>[2];
type Opened = Extract<
  CopilotRecipientOutcome,
  { kind: 'opened' } | { kind: 'refused' }
>;
type Refusal = Extract<Opened, { kind: 'refused' }>['reason'];

interface Ack {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}
interface Channel {
  readonly id: string;
  readonly lease: Lease;
  readonly abort: AbortController;
  handle?: { receive(encoded: string): Promise<void>; disconnect(): void };
  recipient?: string;
  readonly acks: Map<number, Ack>;
  readonly tokens: Set<string>;
  readonly requests: Set<number>;
  readonly responses: Set<number>;
  closed: boolean;
}
interface Lease {
  readonly id: string;
  frames?: { readonly sink: FrameSink };
  seq: number;
  readonly channels: Map<string, Channel>;
  readonly policies: Set<string>;
  readonly setups: Map<string, AbortController>;
}

function recipientError(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Copilot recipient unavailable.',
    code: CORE_AGENT_COPILOT_RECIPIENT_ERROR_CODE,
    retry: { kind: 'never' },
  });
}

function vaultPermissionDenied(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'The caller is not permitted to perform this operation.',
    retry: { kind: 'never' },
  });
}

function storageUnavailable(): CanopyOperationError {
  return new CanopyOperationError(
    vaultError('core.vault.family.storageUnavailable'),
  );
}

function grantResult(result: CopilotGrantResult): VaultCopilotGrantResult {
  switch (result.kind) {
    case 'blocked':
      return { kind: 'blocked', reason: result.reason };
    case 'ready': {
      const { head } = result;
      return {
        kind: 'ready',
        head: {
          operationId: head.operationId,
          epoch: head.epoch,
          account: {
            host: head.account.host,
            login: head.account.login,
            id: head.account.id,
          },
          origin: head.origin,
          pin: {
            ref: {
              vaultId: head.pin.ref.vaultId,
              entryId: head.pin.ref.entryId,
            },
            revision: head.pin.revision,
          },
          pinGeneration: head.pinGeneration,
        },
      };
    }
    case 'pending':
      return {
        kind: 'pending',
        operationId: result.operationId,
        operation: {
          kind: result.operation.kind,
          origin: result.operation.origin,
        },
      };
    case 'removed':
      return { kind: 'removed' };
    case 'delivered':
      return {
        kind: 'delivered',
        expiresAt: result.expiresAt,
        committedPin: result.committedPin && {
          ref: {
            vaultId: result.committedPin.ref.vaultId,
            entryId: result.committedPin.ref.entryId,
          },
          revision: result.committedPin.revision,
        },
      };
  }
}

function setupResult(
  result: Awaited<ReturnType<DaemonCopilotPilotHandle['pilot']['setup']>>,
): VaultCopilotSetupResult {
  const operation =
    result.setupOperationId === undefined
      ? {}
      : { setupOperationId: result.setupOperationId };
  if (result.kind === 'probe-failed')
    return { kind: 'probe-failed', reason: result.reason, ...operation };
  if (result.kind === 'blocked')
    return { kind: 'blocked', reason: result.reason, ...operation };
  return grantResult(result);
}

function openedOutcome(outcome: CopilotRecipientOutcome): Opened {
  if (outcome.kind === 'opened')
    return {
      kind: 'opened',
      handle: outcome.handle,
      generation: outcome.generation,
    };
  if (outcome.kind === 'refused')
    return {
      kind: 'refused',
      reason: outcome.reason,
      ...(outcome.errorType && { errorType: outcome.errorType }),
    };
  return { kind: 'refused', reason: 'unavailable' };
}

function refused(reason: Refusal): { opened: Opened } {
  return { opened: { kind: 'refused', reason } };
}

function responseTo(encoded: string): number | undefined {
  try {
    const frame: unknown = JSON.parse(encoded);
    return typeof frame === 'object' &&
      frame !== null &&
      'kind' in frame &&
      frame.kind === 'response' &&
      'requestId' in frame &&
      typeof frame.requestId === 'number'
      ? frame.requestId
      : undefined;
  } catch {
    return undefined;
  }
}

function openGrant(
  options: DaemonCopilotVaultConnectionOptions,
  generation: string,
  envelope: string,
): CopilotVaultGrant | undefined {
  const sealed = Buffer.from(envelope, 'utf8');
  let plain: Uint8Array | undefined;
  try {
    plain = options.unseal(COPILOT_SEALED_IMPORT_FAMILY, generation, sealed);
    return CopilotVaultGrantSchema.parse(
      JSON.parse(
        Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength).toString(
          'utf8',
        ),
      ),
    );
  } catch {
    return undefined;
  } finally {
    sealed.fill(0);
    plain?.fill(0);
  }
}

export function createDaemonCopilotVaultConnectionModule(
  options: DaemonCopilotVaultConnectionOptions,
): DaemonCopilotVaultConnection {
  const leases = new Map<string, Lease>();
  let stopped = false;
  const halted = (): boolean => stopped || options.stopped();

  function leaseFor(leaseId: string): Lease {
    let lease = leases.get(leaseId);
    if (!lease) {
      lease = {
        id: leaseId,
        seq: 0,
        channels: new Map(),
        policies: new Set(),
        setups: new Map(),
      };
      leases.set(leaseId, lease);
    }
    return lease;
  }
  function recipientLease(context: CanopyHandlerContext): Lease {
    const leaseId = context.lease?.leaseId;
    if (leaseId === undefined) throw recipientError('permission_denied');
    if (halted()) throw recipientError('unavailable');
    return leaseFor(leaseId);
  }
  function vaultLease(context: CanopyHandlerContext): Lease {
    const leaseId = context.lease?.leaseId;
    if (leaseId === undefined) throw vaultPermissionDenied();
    return leaseFor(leaseId);
  }
  function channelOf(
    context: CanopyHandlerContext,
    channelId: string,
  ): Channel | undefined {
    const leaseId = context.lease?.leaseId;
    return leaseId === undefined
      ? undefined
      : leases.get(leaseId)?.channels.get(channelId);
  }
  async function pilot(): Promise<DaemonCopilotPilotHandle> {
    try {
      return await options.pilot();
    } catch {
      throw storageUnavailable();
    }
  }

  async function reopen(): Promise<void> {
    if (halted()) return;
    const handle = await pilot();
    const status = await handle.pilot.authority.status();
    const origin =
      status.kind === 'ready'
        ? status.head.origin
        : status.kind === 'pending'
          ? status.operation.origin
          : undefined;
    if (
      origin &&
      !halted() &&
      (await options.admitReopen({ origin })) &&
      !halted()
    ) {
      handle.pilot.reopen();
      options.reopened?.(handle, origin);
    }
  }

  async function retireSetup(
    handle: DaemonCopilotPilotHandle,
    result: Awaited<ReturnType<DaemonCopilotPilotHandle['pilot']['setup']>>,
  ): Promise<VaultCopilotSetupResult> {
    const answer = setupResult(result);
    const operationId =
      result.kind === 'pending'
        ? result.operationId
        : result.kind === 'ready'
          ? result.head.operationId
          : result.setupOperationId;
    if (operationId === undefined || halted()) return answer;
    try {
      const { authority } = handle.pilot;
      const status = await authority.status();
      if (
        status.kind === 'pending' &&
        status.operationId === operationId &&
        status.operation.kind === 'create'
      )
        await authority.cancel(operationId);
      else if (
        status.kind === 'ready' &&
        status.head.operationId === operationId &&
        (await authority.remove(status.head.epoch)).kind === 'removed'
      )
        return {
          kind: 'blocked',
          reason: 'changed',
          setupOperationId: operationId,
        };
    } catch {}
    return answer;
  }

  function emit(
    lease: Lease,
    item: CoreAgentCopilotRecipientFrameItem,
    live?: () => boolean,
  ): boolean {
    const frames = lease.frames;
    if (!frames) return false;
    try {
      return frames.sink.emit(item, undefined, live) !== null;
    } catch {
      return false;
    }
  }

  function settle(channel: Channel, token: string, ok: boolean): void {
    if (!channel.tokens.delete(token)) return;
    emit(channel.lease, { kind: 'received', channelId: channel.id, token, ok });
  }

  function closeChannel(channel: Channel, notify: boolean): void {
    if (channel.closed) return;
    channel.closed = true;
    if (channel.lease.channels.get(channel.id) === channel)
      channel.lease.channels.delete(channel.id);
    for (const ack of channel.acks.values()) {
      clearTimeout(ack.timer);
      ack.reject(new Error('Copilot channel unavailable.'));
    }
    channel.acks.clear();
    for (const token of [...channel.tokens]) settle(channel, token, false);
    channel.abort.abort();
    channel.handle?.disconnect();
    if (notify) emit(channel.lease, { kind: 'closed', channelId: channel.id });
  }

  function writer(channel: Channel): (encoded: string) => Promise<void> {
    return (encoded) => {
      if (channel.closed)
        return Promise.reject(new Error('Copilot channel unavailable.'));
      const seq = ++channel.lease.seq;
      const response = responseTo(encoded);
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => closeChannel(channel, true),
          COPILOT_RECIPIENT_LIMITS.callbackMs,
        );
        timer.unref?.();
        channel.acks.set(seq, {
          resolve: () => {
            if (response !== undefined) channel.responses.add(response);
            resolve();
          },
          reject,
          timer,
        });
        const sent = emit(
          channel.lease,
          {
            kind: 'frame',
            channelId: channel.id,
            seq,
            encoded: Buffer.from(encoded, 'utf8').toString('base64'),
          },
          () => !channel.closed,
        );
        if (!sent) closeChannel(channel, false);
      });
    };
  }

  function committed<T extends { kind: string; head?: { origin: string } }>(
    result: T,
  ): T {
    if (result.kind === 'ready' && result.head?.origin === 'setup')
      options.setupCommitted?.();
    return result;
  }

  function releaseLease(lease: Lease): void {
    for (const setup of lease.setups.values()) setup.abort();
    lease.setups.clear();
    for (const channel of [...lease.channels.values()])
      closeChannel(channel, false);
    for (const policyKey of lease.policies) options.policies.release(policyKey);
    lease.policies.clear();
  }
  function endLease(lease: Lease): void {
    releaseLease(lease);
    const frames = lease.frames;
    lease.frames = undefined;
    leases.delete(lease.id);
    frames?.sink.end('error', recipientError('unavailable').payload);
  }

  const module = defineRuntimeModule({
    name: 'core.vault.copilotConnection',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_VAULT_COPILOT_CONNECTION_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_VAULT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
        ...CORE_AGENT_COPILOT_RECIPIENT_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_AGENT_COPILOT_RECIPIENT_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.vault.copilot.connection.status': async () =>
          grantResult(await (await pilot()).pilot.authority.status()),
      },
      instructions: {
        'core.vault.copilot.connection.demand': async () =>
          grantResult(await (await pilot()).pilot.demand()),
        'core.vault.copilot.connection.resume': async ({ operationId }) =>
          grantResult(
            committed(
              await (await pilot()).pilot.authority.resume(operationId),
            ),
          ),
        'core.vault.copilot.connection.cancel': async ({ operationId }) =>
          grantResult(
            await (await pilot()).pilot.authority.cancel(operationId),
          ),
        'core.vault.copilot.connection.removePending': async ({
          operationId,
        }) =>
          grantResult(await (await pilot()).pilot.removePending(operationId)),
        'core.vault.copilot.connection.remove': async ({ epoch }) =>
          grantResult(await (await pilot()).pilot.authority.remove(epoch)),
        'core.vault.copilot.connection.setup': async (
          { setupId, generation, expectedGeneration, envelope },
          context,
        ): Promise<VaultCopilotSetupResult> => {
          const lease = vaultLease(context);
          if (halted()) return { kind: 'blocked', reason: 'unavailable' };
          if (lease.setups.has(setupId))
            return { kind: 'blocked', reason: 'busy' };
          const grant = openGrant(options, generation, envelope);
          if (!grant) return { kind: 'blocked', reason: 'denied' };
          const controller = new AbortController();
          lease.setups.set(setupId, controller);
          const signal = AbortSignal.any([context.signal, controller.signal]);
          try {
            const handle = await pilot();
            if (signal.aborted || halted())
              return { kind: 'blocked', reason: 'unavailable' };
            const result = await handle.pilot.setup(
              grant,
              expectedGeneration,
              signal,
            );
            return signal.aborted
              ? await retireSetup(handle, result)
              : setupResult(committed(result));
          } finally {
            if (lease.setups.get(setupId) === controller)
              lease.setups.delete(setupId);
          }
        },
        'core.vault.copilot.connection.setup.abort': ({ setupId }, context) => {
          vaultLease(context).setups.get(setupId)?.abort();
          return Promise.resolve({});
        },
        'core.vault.copilot.connection.revoke': async () => {
          if (!halted()) (await pilot()).pilot.revoke();
          return {};
        },
        'core.vault.copilot.connection.reopen': async () => {
          await reopen();
          return {};
        },
        'core.vault.copilot.connection.release': (_params, context) => {
          releaseLease(vaultLease(context));
          return Promise.resolve({});
        },
        'core.agent.copilotRecipient.policy.project': (
          { policy, launch },
          context,
        ) => {
          const lease = recipientLease(context);
          if (lease.policies.size >= CORE_AGENT_COPILOT_RECIPIENT_POLICIES_MAX)
            throw recipientError('resource_exhausted');
          const policyKey = options.policies.project({
            ...(policy && { policy }),
            launch,
          });
          lease.policies.add(policyKey);
          return Promise.resolve({ policyKey });
        },
        'core.agent.copilotRecipient.policy.release': (
          { policyKey },
          context,
        ) => {
          const leaseId = context.lease?.leaseId;
          const lease = leaseId === undefined ? undefined : leases.get(leaseId);
          if (lease?.policies.delete(policyKey))
            options.policies.release(policyKey);
          return Promise.resolve({});
        },
        'core.agent.copilotRecipient.open': async (
          { channelId, purpose, audience, policyKey },
          context,
        ) => {
          const lease = recipientLease(context);
          if (!lease.frames || lease.channels.has(channelId))
            throw recipientError('failed_precondition');
          if (policyKey !== undefined && !lease.policies.has(policyKey))
            throw recipientError('failed_precondition');
          if (purpose === 'setup-probe') return refused('purpose');
          let open = 0;
          for (const held of leases.values()) open += held.channels.size;
          if (open >= CORE_AGENT_COPILOT_RECIPIENT_CHANNELS_MAX)
            return refused('limit');
          const channel: Channel = {
            id: channelId,
            lease,
            abort: new AbortController(),
            acks: new Map(),
            tokens: new Set(),
            requests: new Set(),
            responses: new Set(),
            closed: false,
          };
          lease.channels.set(channelId, channel);
          let handle: DaemonCopilotPilotHandle;
          try {
            handle = await options.pilot();
          } catch {
            closeChannel(channel, false);
            return refused('unavailable');
          }
          let result: Awaited<
            ReturnType<DaemonCopilotPilotHandle['pilot']['open']>
          >;
          try {
            result = await handle.pilot.open(
              purpose,
              audience,
              policyKey,
              writer(channel),
              channel.abort.signal,
            );
          } catch {
            const cancelled = channel.closed;
            closeChannel(channel, false);
            return refused(cancelled ? 'cancelled' : 'unavailable');
          }
          if (channel.closed) {
            result.disconnect();
            return refused('cancelled');
          }
          channel.handle = result;
          const opened = openedOutcome(result.opened);
          if (opened.kind === 'opened') channel.recipient = opened.handle;
          else closeChannel(channel, false);
          return { opened };
        },
        'core.agent.copilotRecipient.receive': (
          { channelId, token, encoded },
          context,
        ) => {
          const lease = recipientLease(context);
          const channel = lease.channels.get(channelId);
          const handle = channel?.handle;
          if (
            !channel ||
            !handle ||
            channel.closed ||
            channel.tokens.has(token)
          )
            throw recipientError('failed_precondition');
          let unsettled = 0;
          for (const held of lease.channels.values())
            unsettled += held.tokens.size;
          const buffered = lease.frames?.sink.buffered?.() ?? 0;
          if (
            unsettled >= LEASE_RECEIVES_MAX ||
            buffered + unsettled + 1 + STREAM_ITEMS_RESERVED > STREAM_ITEMS_MAX
          )
            throw recipientError('resource_exhausted');
          const bytes = Buffer.from(encoded, 'base64');
          const text = bytes.toString('utf8');
          const size = bytes.byteLength;
          bytes.fill(0);
          channel.tokens.add(token);
          let requestId: number | undefined;
          if (
            size <= COPILOT_RECIPIENT_LIMITS.frameBytes &&
            channel.tokens.size <= RECEIVES_MAX
          )
            try {
              const parsed = CopilotLocalRequestSchema.safeParse(
                JSON.parse(text),
              );
              if (
                parsed.success &&
                parsed.data.command.handle === channel.recipient &&
                !channel.requests.has(parsed.data.requestId) &&
                channel.requests.size < REQUESTS_MAX
              )
                requestId = parsed.data.requestId;
            } catch {
              requestId = undefined;
            }
          if (requestId === undefined) {
            closeChannel(channel, true);
            return Promise.resolve({});
          }
          const accepted = requestId;
          channel.requests.add(accepted);
          void handle.receive(text).then(
            () => {
              if (channel.responses.delete(accepted))
                settle(channel, token, true);
              else closeChannel(channel, true);
            },
            () => {
              channel.responses.delete(accepted);
              closeChannel(channel, true);
            },
          );
          return Promise.resolve({});
        },
        'core.agent.copilotRecipient.ack': (
          { channelId, seq, ok },
          context,
        ) => {
          const channel = channelOf(context, channelId);
          const ack = channel?.acks.get(seq);
          if (channel && ack) {
            channel.acks.delete(seq);
            clearTimeout(ack.timer);
            if (ok) ack.resolve();
            else {
              ack.reject(new Error('Copilot channel unavailable.'));
              closeChannel(channel, true);
            }
          }
          return Promise.resolve({});
        },
        'core.agent.copilotRecipient.disconnect': ({ channelId }, context) => {
          const channel = channelOf(context, channelId);
          if (channel) closeChannel(channel, false);
          return Promise.resolve({});
        },
      },
      streams: {
        'core.agent.copilotRecipient.frames': (_params, context, sink) => {
          const lease = recipientLease(context);
          if (lease.frames) throw recipientError('failed_precondition');
          const frames = { sink };
          lease.frames = frames;
          return Promise.resolve(() => {
            if (lease.frames !== frames) return;
            lease.frames = undefined;
            for (const channel of [...lease.channels.values()])
              closeChannel(channel, false);
          });
        },
      },
    },
  });

  return {
    module,
    reopen,
    leaseEnded(leaseId) {
      const lease = leases.get(leaseId);
      if (lease) endLease(lease);
    },
    stop() {
      stopped = true;
      for (const lease of [...leases.values()]) endLease(lease);
    },
  };
}
