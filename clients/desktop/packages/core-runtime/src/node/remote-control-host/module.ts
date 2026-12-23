import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES,
  CORE_REMOTE_CONTROL_HOST_INSTRUCTION_DEFINITIONS,
  CORE_REMOTE_CONTROL_HOST_QUERY_DEFINITIONS,
  type CoreRemoteControlHostFile,
} from '@canopy/protocol/canopy-core';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { remoteControlDesktopHostPresent } from './desktop-key';
import { remoteControlHostKeyUnavailable } from './host-key';
import type { RemoteControlHostState } from './state';

/**
 * `core.remoteControl.host.*` (CAN-10761): Remote Control set up through the
 * CLI on a computer without the desktop app. The daemon keeps the key, the
 * on/off setting and the paired devices, and holds the one pending pairing
 * in memory only (`RemoteControlHostState`). Nothing here opens a network
 * connection; the host session that serves a paired browser is a later slice.
 *
 * Invariant: every successful mutation answer implies a flushed write in
 * this call; no mutation trusts the cache for durability. A mutation writes
 * the list even when it already reads as the target state, so a retry after
 * an outcome-unknown answer flushes it again. These write nothing by design:
 * pairing.create, whose pairing lives in memory only, and disable and
 * devices.revoke where no list is kept (Windows), since nothing there can be
 * on or paired.
 *
 * startWriting precedes the first possible side effect, vault open
 * included, and refuses unless the lease is still current; everything
 * before it is a pure read. So a request cancelled, past its deadline or
 * under an ended lease before then changes nothing. It answers `cancelled`
 * or `deadline_exceeded`, except that a lease that ended answers outcome
 * unknown, as for any lease loss; after it, a cancel answers outcome unknown.
 *
 * The pending pairing changes (opened, replaced or ended by a request)
 * only once that request is still current (stillCurrent: its signal,
 * deadline and lease) and any list write it follows has landed. So
 * pairing.create checks just before it opens one, and marks the call
 * dispatched there, since opening ends the earlier link; enable ends the old
 * identity's pairing only once the cleared list is in place, and disable
 * ends it only once "off" is (or may be) in place. A change refused before
 * then leaves the pending pairing and its daemon obligation as they were.
 * devices.revoke never touches it; only its own ten-minute timer, or a read
 * that finds it expired, ends it otherwise.
 *
 * Cancellation is lease- and connection-scoped: a call's signal aborts only
 * when its lease is released or lost, its connection closes, or its deadline
 * passes. A caller's own local abort never reaches the daemon, so a queued
 * change still runs in turn and its outcome is whatever it did; the caller
 * reads status to learn it. The deadline and the lease are checked again
 * just before the first write: the lease registry counts a lease past its
 * expiry as ended even before its eviction timer fires, so a change that
 * reaches its first write late, or under a lease that has ended, changes
 * nothing. Asking the registry ends a lapsed lease, so the lease fence
 * answers that call outcome unknown, as for any lease loss, and the caller
 * reads status. CAN-10872 keeps only the dispatcher's own path.
 *
 * Enable's `existing` attests that the list names an identity and that the
 * vault holds a key, not that the key is that identity's: the host-key
 * family has no read path here, so the two can't be compared. Nothing here
 * uses the key, so a mismatch (an older host.json restored beside a newer
 * key) has no effect until the relay host loads it; CAN-10888 makes that
 * load and enable compare them, and enable then replace the listed key.
 * Until then the recovery is manual: stop the daemon, remove
 * <data>/remote-control/host.json, start it and enable, which makes a fresh
 * key over the unnamed one.
 */

export interface RemoteControlHostModuleOptions {
  readonly state: RemoteControlHostState;
  /** Whether the desktop app keeps its own key here; enable refuses then. */
  readonly desktopKeyPresent: () => Promise<boolean>;
  /** Whether this platform keeps an owner-only host list; enable refuses otherwise. */
  readonly listSupported: boolean;
  /**
   * Whether a call's lease is still current: held, and not past its expiry
   * on the lease registry's own clock. Checked just before the first write.
   */
  readonly leaseCurrent: (leaseId: string) => boolean;
}

function notEnabled(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.notEnabled,
    message: `Turn on ${REMOTE_CONTROL_LABEL} before pairing a device.`,
    retry: { kind: 'never' },
  });
}

function platformUnsupported(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.platformUnsupported,
    message: `${REMOTE_CONTROL_LABEL} on this computer isn't supported on Windows yet. Use the desktop app.`,
    retry: { kind: 'never' },
  });
}

/**
 * An early exit for a request already cancelled (a lost lease or connection)
 * before anything changes.
 */
function stillWanted(signal: AbortSignal): void {
  if (signal.aborted)
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The request was cancelled.',
      retry: { kind: 'never' },
    });
}

function outcomeUnknown(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
  );
}

/**
 * Whether a request is still current: not cancelled, not past its deadline
 * (though the dispatcher's timer may not have fired yet), and its lease
 * still held. Refuses having changed nothing.
 */
function stillCurrent(
  context: CanopyHandlerContext,
  now: number,
  leaseCurrent: (leaseId: string) => boolean,
): void {
  stillWanted(context.signal);
  const { deadlineAt } = context.metadata;
  if (deadlineAt !== undefined && Date.parse(deadlineAt) <= now)
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The request ran past its deadline before anything changed.',
      // As the dispatcher's own deadline before a write: a client keeps
      // deadline_exceeded, never reading it as an unknown outcome.
      retry: { kind: 'never' },
    });
  // A lease that lapsed without a release counts as ended here, though its
  // eviction timer may not have fired yet. Asking the registry ends it, so
  // the lease fence answers the client outcome unknown, as for any lease
  // loss; this code reaches only a caller with no fence.
  if (context.lease === undefined || !leaseCurrent(context.lease.leaseId))
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: "The request's lease ended before anything changed.",
      retry: { kind: 'never' },
    });
}

/**
 * Just before a change's first possible side effect: its first list write,
 * or for enable the vault open. A request already cancelled, or one
 * whose deadline has passed though the dispatcher's timer hasn't fired yet,
 * stops here having changed nothing. From then on the dispatcher answers a
 * lost lease, closed connection or deadline as `core.runtime.outcomeUnknown`
 * rather than `cancelled`, since the change may land (CAN-9199 S28). The
 * caller reads status again.
 */
function startWriting(
  context: CanopyHandlerContext,
  now: number,
  leaseCurrent: (leaseId: string) => boolean,
): void {
  stillCurrent(context, now, leaseCurrent);
  context.markDispatched?.();
}

export function createRemoteControlHostModule(
  options: RemoteControlHostModuleOptions,
): RuntimeModule {
  const { state, desktopKeyPresent, listSupported, leaseCurrent } = options;
  const { store, key, serialized, livePairing, endPairing } = state;
  const save = (
    file: CoreRemoteControlHostFile,
    change: Partial<CoreRemoteControlHostFile>,
  ): Promise<void> => store.write({ ...file, ...change });

  return defineRuntimeModule({
    name: 'core.remoteControl.host',
    plane: 'core',
    definitions: {
      queries: CORE_REMOTE_CONTROL_HOST_QUERY_DEFINITIONS,
      instructions: CORE_REMOTE_CONTROL_HOST_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        // Reads wait for every change already under way: an answer to a
        // change that may have landed is never read before it settles.
        'core.remoteControl.host.status': () =>
          serialized(async () => {
            const file = await store.read();
            const pairing = livePairing();
            return {
              enabled: file.enabled,
              host: file.host && {
                deviceId: file.host.deviceId,
                publicKey: file.host.publicKey,
              },
              devices: file.devices.length,
              pairingExpiresAt:
                pairing && new Date(pairing.expiresAt).toISOString(),
            };
          }),
        'core.remoteControl.host.devices.list': () =>
          serialized(async () => ({
            devices: [...(await store.read()).devices],
          })),
      },
      instructions: {
        'core.remoteControl.host.enable': (_, context) =>
          serialized(async () => {
            // One computer, one Remote Control identity: the desktop app's
            // own key wins, before this host makes or reports one.
            if (await desktopKeyPresent())
              throw remoteControlDesktopHostPresent();
            if (!listSupported) throw platformUnsupported();
            const file = await store.read();
            // The first call that can change anything on disk: opening the
            // vault may initialize it. Everything above only reads.
            startWriting(context, state.now(), leaseCurrent);
            const presence = await key.presence().catch(() => 'unreadable');
            // The list's key, held but unreadable now, is never replaced: its
            // devices would go. A key the list doesn't name served no one (a
            // create that failed or never reached the list), so a create may
            // replace it, and the vault still refuses one it can't write over.
            if (presence === 'unreadable' && file.host !== null)
              throw remoteControlHostKeyUnavailable();
            if (file.host !== null && presence === 'stored') {
              // Written every time, even when already on: a retry after an
              // enable whose outcome was unknown flushes the list again.
              await save(file, { enabled: true });
              return {
                host: {
                  deviceId: file.host.deviceId,
                  publicKey: file.host.publicKey,
                },
                identity: 'existing' as const,
              };
            }
            // No key, or one this list doesn't name: make a new one. Devices
            // paired with an earlier key can't reach this one. The list drops
            // the old identity before the vault holds the new key, so it never
            // names a key the vault doesn't hold: after a failed or interrupted
            // create it names none, and the next enable makes one again. The
            // cleared list is written and flushed every time, even when it
            // already reads as cleared: a clear that wasn't confirmed is made
            // durable before any new key exists.
            const cleared = {
              ...file,
              enabled: false,
              host: null,
              devices: [],
            };
            // The pending pairing is the old identity's: it ends once the
            // cleared list is in place. A write that fails before then leaves
            // the old identity on, and its pairing too; one in place but not
            // flushed has dropped the identity, so its pairing ends with it.
            try {
              await store.write(cleared);
            } catch (error) {
              if (outcomeUnknown(error)) endPairing();
              throw error;
            }
            endPairing();
            const host = await key.create();
            await save(cleared, {
              enabled: true,
              host: { ...host, createdAt: new Date(state.now()).toISOString() },
            });
            return {
              host,
              identity:
                file.host === null
                  ? ('created' as const)
                  : ('replaced' as const),
            };
          }),
        'core.remoteControl.host.disable': (_, context) =>
          serialized(async () => {
            // Nothing can be on where no list is kept (Windows).
            if (!listSupported) return { changed: false };
            const file = await store.read();
            const hadPairing = livePairing() !== null;
            startWriting(context, state.now(), leaseCurrent);
            // Off first, and always written, even when already off, so a
            // retry after an unconfirmed disable flushes the list again. A
            // failed write leaves the host on, its pairing too. One in place
            // but not flushed is off: the pairing ends with it, and the
            // caller hears the outcome is unknown.
            let unconfirmed: CanopyOperationError | null = null;
            try {
              await save(file, { enabled: false });
            } catch (error) {
              if (!outcomeUnknown(error)) throw error;
              unconfirmed = error;
            }
            endPairing();
            if (unconfirmed !== null) throw unconfirmed;
            return { changed: file.enabled || hadPairing };
          }),
        'core.remoteControl.host.pairing.create': ({ workspaceIds }, context) =>
          serialized(async () => {
            const file = await store.read();
            if (!file.enabled || file.host === null) throw notEnabled();
            // A request no longer current (cancelled, past its deadline or
            // under an ended lease) must not end the pending link: nobody
            // would get the new one. Nothing is awaited between the check and
            // the open. Opening ends the earlier link, so the call is marked
            // dispatched first: a deadline or lease loss the dispatcher sees
            // after this answers outcome unknown, never "nothing changed".
            startWriting(context, state.now(), leaseCurrent);
            const { secret, expiresAt } = state.openPairing(workspaceIds ?? []);
            return {
              deviceId: file.host.deviceId,
              secret: secret.toString('base64url'),
              expiresAt: new Date(expiresAt).toISOString(),
            };
          }),
        'core.remoteControl.host.devices.revoke': ({ deviceId }, context) =>
          serialized(async () => {
            // Nothing can be paired where no list is kept (Windows).
            if (!listSupported) return { removed: false };
            const file = await store.read();
            const devices = file.devices.filter(
              (device) => device.deviceId !== deviceId,
            );
            // Written even when the device is already gone: a retry after an
            // unpair whose outcome was unknown flushes the list again.
            startWriting(context, state.now(), leaseCurrent);
            await save(file, { devices });
            return { removed: devices.length !== file.devices.length };
          }),
      },
      streams: {},
    },
  });
}
