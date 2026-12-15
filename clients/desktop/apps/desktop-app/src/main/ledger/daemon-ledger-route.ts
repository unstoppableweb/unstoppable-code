import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { LedgerLifecycleIntentFile } from '@canopy/core-runtime/node/ledger/lifecycle-intents';
import { LedgerStorageHostError } from '@canopy/core-runtime/node/ledger/storage-host';
import type {
  LedgerStorageArguments,
  LedgerStorageMethod,
} from '@canopy/core-runtime/node/ledger/storage-worker-contract';
import {
  LEDGER_STORE_GRANT,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type LedgerJournal,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/*
 * Electron main's route to the Agent Ledger store on core-daemon (CAN-9905
 * LG-2a, Ruling 12:23 UK Dec 14). The daemon is the only writer of
 * `<data>/ledger/`: the database and its intent journals, on macOS, Linux
 * and Windows. Main still runs the Ledger engine (LG-3 moves it); its store
 * client sends each storage contract call through the TRANSITIONAL
 * `core.ledger.store.call`, and its journals read and write through the
 * journal operations. Main opens nothing under `<data>/ledger/` and has no
 * in-process fallback: a daemon that cannot take a call refuses it as
 * STORAGE_UNAVAILABLE, which the engine already handles as a store outage.
 */

/** Which hosts keep the Agent Ledger store on the daemon: every one. */
export const DAEMON_LEDGER_STORE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // Windows main is the proven peer of the daemon it spawned (CAN-5771 D19).
  win32: true,
};

const CONSUMER = 'ledger_store';
const CLIENT_INSTANCE_ID = 'electron-main:ledger-store';
const owner = new AbortController();

function unavailable(): LedgerStorageHostError {
  return new LedgerStorageHostError(
    'STORAGE_UNAVAILABLE',
    'The Agent Ledger store is unavailable',
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

async function acquireSession(
  operation: string,
): Promise<ElectronDaemonClient> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_LEDGER_STORE_PLATFORMS[platform])
    throw unavailable();
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled(CONSUMER, true);
  if (health.isLatched()) throw unavailable();
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: CLIENT_INSTANCE_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [LEDGER_STORE_GRANT],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  // A daemon from before the cutover holds no store: nothing is sent.
  if (!session.manifest.has('operations', operation)) throw unavailable();
  return session;
}

/** An outage or refusal as the engine's typed store error. */
function storeError(
  error: unknown,
  session?: ElectronDaemonClient,
): LedgerStorageHostError {
  if (error instanceof LedgerStorageHostError) return error;
  const wrapped =
    session !== undefined && session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  const reason = daemonUnreachableReason(wrapped);
  if (reason !== null) getElectronDaemonHealth().noteFallback(CONSUMER, reason);
  // A refusal (grant, validation) is no store answer either: nothing ran.
  if (reason === null && !(wrapped instanceof CanopyClientError)) throw wrapped;
  return unavailable();
}

async function onLedgerStore<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation);
  } catch (error) {
    throw storeError(error);
  }
  try {
    return await call(session);
  } catch (error) {
    throw storeError(error, session);
  }
}

/** One storage contract call on the daemon's store: its raw result. */
export async function callLedgerStoreOnDaemon<
  Method extends LedgerStorageMethod,
>(method: Method, args: LedgerStorageArguments[Method]): Promise<unknown> {
  const { outcome } = await onLedgerStore('core.ledger.store.call', (session) =>
    session.instruction(
      'core.ledger.store.call',
      // The contract's inputs are plain JSON data; the daemon validates each.
      { method, args: args as unknown as CanopyJsonValue[] },
      { signal: session.signal },
    ),
  );
  if (outcome.ok) return outcome.result;
  throw new LedgerStorageHostError(
    outcome.error.reason,
    outcome.error.message,
    outcome.error.details,
  );
}

/** The daemon's database probe; rejects when it cannot tell. */
export async function statLedgerDatabaseOnDaemon(): Promise<{
  isFile(): boolean;
}> {
  const { mayExist } = await onLedgerStore(
    'core.ledger.store.exists',
    (session) =>
      session.query('core.ledger.store.exists', {}, { signal: session.signal }),
  );
  return { isFile: (): boolean => mayExist };
}

/** An intent journal's file on the daemon. */
export function ledgerJournalOnDaemon(
  journal: LedgerJournal,
): LedgerLifecycleIntentFile {
  const write = async (content: string, detectedAt?: string): Promise<void> => {
    await onLedgerStore('core.ledger.journal.write', (session) =>
      session.instruction(
        'core.ledger.journal.write',
        {
          journal,
          write:
            detectedAt === undefined
              ? { kind: 'replace', content }
              : { kind: 'preserveDamaged', content, detectedAt },
        },
        { signal: session.signal },
      ),
    );
  };
  return {
    read: async (): Promise<string | null> =>
      (
        await onLedgerStore('core.ledger.journal.read', (session) =>
          session.query(
            'core.ledger.journal.read',
            { journal },
            { signal: session.signal },
          ),
        )
      ).content,
    replace: (content) => write(content),
    preserveDamaged: (content, detectedAt) => write(content, detectedAt),
  };
}
