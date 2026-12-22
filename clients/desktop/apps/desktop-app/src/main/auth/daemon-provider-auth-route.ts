import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_PROVIDER_AUTH_GRANT,
  type CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
  type CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
  type CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreProviderAuthClaudeStatusParams,
  type CoreProviderAuthCodexStatusParams,
  type CoreProviderAuthEventsItem,
  type CoreProviderAuthObserveParams,
  type CoreProviderAuthObserveResult,
  type CoreProviderAuthSnapshot,
  type CoreProviderAuthStatus,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's native provider auth state on core-daemon (CAN-9909 A3).
 * The daemon is the one writer of that state on macOS, Linux and Windows,
 * over main's proven peer. No writable copy is kept in process (main keeps
 * only a read-only mirror of the daemon's revisions): an unreachable or
 * latched daemon throws {@link ProviderAuthOwnerUnavailableError}, and an
 * observation already sent is never replayed.
 */
export const DAEMON_PROVIDER_AUTH_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export function selectDaemonProviderAuth(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return (
    DAEMON_PROVIDER_AUTH_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** The daemon could not take or confirm the call; main records nothing. */
export class ProviderAuthOwnerUnavailableError extends Error {
  constructor() {
    super("The app's background service couldn't record the sign-in check.");
    this.name = 'ProviderAuthOwnerUnavailableError';
  }
}

type ProviderAuthDaemonClient = Pick<
  CanopyClient<
    typeof CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
    typeof CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
    typeof CORE_PROVIDER_AUTH_STREAM_DEFINITIONS
  >,
  'query' | 'instruction' | 'openStream' | 'signal' | 'manifest'
>;

const owner = new AbortController();
const EVENTS = 'core.providerAuth.events' as const;

type ProviderAuthSnapshotSink = (
  snapshot: CoreProviderAuthSnapshot,
  transition?: CoreProviderAuthEventsItem['transition'],
) => void;

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('Provider auth operation unavailable', {
    operation,
    reason,
  });
}

/** How long a call waits for owner adoption, as the CAN-9905 routes do. */
const OWNER_ADOPTION_BOUND_MS = 5_000;
let ownerAdoption: Promise<boolean> | null = null;
/** Daemons that withheld the route after adoption, by {@link daemonKey}. */
const unofferedAfterAdoption = new Set<string>();

function daemonKey(identity: {
  readonly runtimeId: string;
  readonly daemonEpoch: string;
}): string {
  return `${identity.runtimeId}:${identity.daemonEpoch}`;
}

/**
 * A daemon that outlived the app that launched it (CAN-5862) offers the
 * provider auth state only to its launching desktop's proven peer. Adopts
 * that daemon's owner credential, once for concurrent calls and within a
 * bound, so the next handshake proves this app. A late adoption still lands:
 * the next call's handshake carries it.
 */
function adoptSurvivingDaemonOwner(): Promise<boolean> {
  ownerAdoption ??= (async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        getDaemonOwnerSession({ reprobe: true }).then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), OWNER_ADOPTION_BOUND_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      ownerAdoption = null;
    }
  })();
  return ownerAdoption;
}

async function acquireSession(
  operation: string,
): Promise<ProviderAuthDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('provider_auth', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable(operation, 'another data root spelling');
    throw new ProviderAuthOwnerUnavailableError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:provider-auth',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_PROVIDER_AUTH_GRANT],
  };
  const connections = getElectronDaemonConnections();
  const kind = operation === EVENTS ? 'streams' : 'operations';
  let entry = await connections.get(caller, owner.signal);
  if (!entry.client.manifest.has(kind, operation)) {
    const daemon = daemonKey(entry.client.identity);
    const adopted =
      !unofferedAfterAdoption.has(daemon) &&
      (await adoptSurvivingDaemonOwner());
    if (adopted) {
      const reprobe = async (stale: typeof entry): Promise<typeof entry> => {
        try {
          return await connections.get(caller, owner.signal, {
            reprobe: true,
            replacing: [stale],
          });
        } catch (error) {
          if (
            !(error instanceof CanopyClientError) ||
            error.payload.kind !== 'cancelled'
          )
            throw error;
          // Another call still holds the stale session: the next one
          // replaces it.
          noteUnavailable(operation, 'session busy after owner adoption');
          throw new ProviderAuthOwnerUnavailableError();
        }
      };
      entry = await reprobe(entry);
      // The pool can hand back a session a concurrent call opened before the
      // adoption landed, whose handshake lacks the adopted proof. Naming it
      // once more yields one opened after the adoption: a fresh handshake,
      // or a session this route's replacing gets opened, which only run
      // once an adoption has landed. Only that answer is remembered below.
      if (!entry.client.manifest.has(kind, operation))
        entry = await reprobe(entry);
    }
    if (!entry.client.manifest.has(kind, operation)) {
      // Withheld even from this app's adopted proof (another build): stop
      // replacing the session on every call.
      if (adopted && daemonKey(entry.client.identity) === daemon)
        unofferedAfterAdoption.add(daemon);
      noteUnavailable(operation, 'operation not advertised');
      throw new ProviderAuthOwnerUnavailableError();
    }
  }
  return entry.client;
}

async function connect(operation: string): Promise<ProviderAuthDaemonClient> {
  if (!selectDaemonProviderAuth()) {
    noteUnavailable(operation, 'not selected');
    throw new ProviderAuthOwnerUnavailableError();
  }
  try {
    return await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('provider_auth', reason);
      noteUnavailable(operation, reason);
      throw new ProviderAuthOwnerUnavailableError();
    }
    throw error;
  }
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: ProviderAuthDaemonClient) => Promise<T>,
): Promise<T> {
  const session = await connect(operation);
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(wrapped) !== null)
      throw new ProviderAuthOwnerUnavailableError();
    throw wrapped;
  }
}

export function observeProviderAuthOnDaemon(
  params: CoreProviderAuthObserveParams,
): Promise<CoreProviderAuthObserveResult> {
  return runOnDaemon('core.providerAuth.observe', (session) =>
    session.instruction('core.providerAuth.observe', params),
  );
}

export function readProviderAuthStateOnDaemon(): Promise<CoreProviderAuthSnapshot> {
  return runOnDaemon('core.providerAuth.state.get', (session) =>
    session.query('core.providerAuth.state.get', {}),
  );
}

/** Fail-closed answer when core-daemon is unreachable or latched. */
function claudeOwnerUnavailableStatus(): CoreProviderAuthStatus {
  return {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: 'Could not verify Claude authentication.',
    probeFailed: true,
  };
}

/**
 * Answers `settings:claude-auth-status` solely through `core-daemon`
 * (`core.providerAuth.claude.status`). Never falls back to probing in process.
 */
export async function readClaudeAuthStatusOnDaemon(
  options: {
    readonly forceRefresh?: boolean;
  },
  snapshotSink: ProviderAuthSnapshotSink,
): Promise<CoreProviderAuthStatus> {
  const params: CoreProviderAuthClaudeStatusParams =
    options?.forceRefresh === true ? { forceRefresh: true } : {};
  try {
    const result = await runOnDaemon(
      'core.providerAuth.claude.status',
      (session) =>
        session.instruction('core.providerAuth.claude.status', params),
    );
    snapshotSink(result.snapshot, result.transition ?? undefined);
    return result.status;
  } catch (error) {
    if (error instanceof ProviderAuthOwnerUnavailableError) {
      return claudeOwnerUnavailableStatus();
    }
    throw error;
  }
}

/**
 * Answers `settings:codex-auth-status` solely through `core-daemon`
 * (`core.providerAuth.codex.status`). An unreachable owner is inconclusive,
 * never a local probe or a logout; a typed refusal propagates, as for Claude.
 */
export async function readCodexAuthStatusOnDaemon(
  options: { readonly forceRefresh?: boolean },
  snapshotSink: ProviderAuthSnapshotSink,
): Promise<CoreProviderAuthStatus> {
  const params: CoreProviderAuthCodexStatusParams =
    options.forceRefresh === true ? { forceRefresh: true } : {};
  try {
    const result = await runOnDaemon(
      'core.providerAuth.codex.status',
      (session) =>
        session.instruction('core.providerAuth.codex.status', params),
    );
    snapshotSink(result.snapshot, result.transition ?? undefined);
    return result.status;
  } catch (error) {
    if (error instanceof ProviderAuthOwnerUnavailableError) {
      return {
        authenticated: false,
        accountLabel: null,
        detail: null,
        error: 'Could not verify Codex authentication.',
        probeFailed: true,
      };
    }
    throw error;
  }
}

const REATTACH_MIN_MS = 500;
const REATTACH_MAX_MS = 30_000;

/**
 * Follows `core.providerAuth.events` while main runs. Each (re)attach calls
 * `onAttached` so the caller reads the state again; a dropped stream
 * reattaches with backoff. Never falls back to anything in process.
 */
export function followProviderAuthEventsOnDaemon(handlers: {
  readonly onItem: (item: CoreProviderAuthEventsItem) => void;
  readonly onAttached: () => void;
  /** The stream dropped; main's mirror may miss revisions until reattached. */
  readonly onDetached: () => void;
}): () => void {
  let closed = false;
  let connecting = false;
  let delayMs = REATTACH_MIN_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { close(): void } | undefined;

  const scheduleReattach = (): void => {
    if (closed) return;
    handlers.onDetached();
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      attach();
    }, delayMs);
    timer.unref?.();
    delayMs = Math.min(delayMs * 2, REATTACH_MAX_MS);
  };
  const detach = (): void => {
    const current = active;
    active = undefined;
    current?.close();
  };

  function attach(): void {
    if (closed || connecting || active) return;
    // A latched daemon: wait quietly instead of logging every retry.
    if (!selectDaemonProviderAuth()) {
      scheduleReattach();
      return;
    }
    connecting = true;
    void connect(EVENTS)
      .then(async (session) => {
        if (closed || session.signal.aborted) return;
        const handle = await session.openStream(EVENTS, { cursor: null });
        if (closed || session.signal.aborted) {
          handle.close();
          return;
        }
        let unsubscribe = (): void => undefined;
        const onAbort = (): void => {
          if (active?.close !== close) return;
          detach();
          scheduleReattach();
        };
        const close = (): void => {
          session.signal.removeEventListener('abort', onAbort);
          unsubscribe();
          handle.close();
        };
        active = { close };
        session.signal.addEventListener('abort', onAbort, { once: true });
        unsubscribe = handle.onFrame((frame) => {
          if (active?.close !== close) return;
          if (frame.kind === 'item') {
            handlers.onItem(frame.item);
            return;
          }
          detach();
          scheduleReattach();
        });
        // Subscribing drains buffered frames synchronously, including end.
        if (active?.close !== close) {
          unsubscribe();
          return;
        }
        delayMs = REATTACH_MIN_MS;
        handlers.onAttached();
      })
      .catch(() => {
        scheduleReattach();
      })
      .finally(() => {
        connecting = false;
        // The peer can abort before the stream's abort listener exists, or
        // while a disposal retry is waiting for this attempt to finish.
        if (!active && timer === undefined) scheduleReattach();
      });
  }

  const stopDispose = onElectronDaemonConnectionsDisposed(() => {
    detach();
    scheduleReattach();
  });
  attach();
  return (): void => {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    stopDispose();
    detach();
  };
}
