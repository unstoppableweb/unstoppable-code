import { McpRemovalEvidenceError } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import type {
  ConfirmMcpRemovalCredentialsRequest,
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import type { McpConfigRepository } from './config-repository';

/**
 * The daemon's two forced-removal steps (CAN-10223). Each rejects only with
 * a typed error that fits the force error schema; neither runs in process.
 */
export interface ForcedRemovalDaemon {
  /**
   * Prepare (or resume) the receipt and take custody; never reconciles.
   * `admit` runs after the daemon session is set up, just before the send;
   * false refuses (`state_changed`) with nothing sent. It never throws.
   */
  force(
    request: ForceMcpRemovalRequest,
    admit?: () => Promise<boolean>,
  ): Promise<ForceMcpRemovalResult>;
  /**
   * Record the cleared sign-ins and reconcile the index (q-11). `admit` as
   * for `force`: false refuses (`state_changed`) with nothing sent.
   */
  confirmCredentials(
    request: ConfirmMcpRemovalCredentialsRequest,
    admit?: () => Promise<boolean>,
  ): Promise<ForceMcpRemovalResult>;
}

/**
 * The one place forced removal clears a server's OAuth tokens, after the
 * daemon confirmed custody. Electron main still holds those tokens
 * (CAN-4411); CAN-10239 moves them into the daemon's vault and makes this
 * step daemon-internal behind the same port.
 */
export type ForcedRemovalCredentialClear = (
  serverId: string,
  validateCurrent?: () => Promise<void>,
) => Promise<void>;

export interface ForcedRemovalHost {
  readonly repository: Pick<
    McpConfigRepository,
    | 'withServerMutation'
    | 'withExternalDiskMutation'
    | 'consumeInspection'
    | 'inspectionOwner'
  >;
  readonly daemon: ForcedRemovalDaemon;
  readonly clearCredentials: ForcedRemovalCredentialClear;
  /** Publish a confirmed removal; never deletes an account or prunes refs. */
  readonly removed: (serverId: string) => Promise<void>;
  readonly warn: (message: string, details: Record<string, unknown>) => void;
  /**
   * Re-read main's cached preferences from the daemon authority. A force may
   * bind a pending uninstall's recovery pointer in the daemon's document, and
   * main reads and saves `pendingInstalledItemUninstalls` afterwards.
   */
  readonly refreshPreferences: () => Promise<void>;
}

function refused(serverId: string): ForceMcpRemovalResult {
  return {
    serverId,
    status: 'refused',
    custody: false,
    credentials: false,
    index: 'pending',
    code: 'state_changed',
  };
}

/**
 * Main's last check on a daemon send, run after session setup: the
 * `ownerAndScopeCheck` below, whose inspection owner and caller scope can
 * either change while the call waits.
 *
 * The daemon does not fence scope at its own commits, by design. Custody
 * moves a device-global definition into recoverable quarantine, and that
 * effect doesn't depend on the account or workspace. Every scope-owned step
 * re-checks in main at its own commit: the token clear (inside the token
 * store's queue), the confirm send (this check), and the reference prune and
 * intent removal. A full fence would need the daemon to call back into main
 * while holding its locks, or a revision that still can't see main's account
 * generation; `setBotPrimaryInDaemon` accepts the same gap between check and
 * commit.
 */
function sendAdmission(
  validateCurrent: (() => Promise<void>) | undefined,
): () => Promise<boolean> {
  return async () => {
    try {
      await validateCurrent?.();
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * The caller's scope plus, for an inspected force, the inspection `owner`:
 * checked before each send and by the token store inside its queue, just
 * before it deletes the sign-ins.
 */
function ownerAndScopeCheck(
  repository: ForcedRemovalHost['repository'],
  validateCurrent?: () => Promise<void>,
  owner?: string,
): (() => Promise<void>) | undefined {
  if (owner === undefined) return validateCurrent;
  return async () => {
    if (repository.inspectionOwner() !== owner)
      throw new Error('The inspected MCP removal owner changed.');
    await validateCurrent?.();
  };
}

/**
 * One daemon force call, then a best-effort refresh of main's preferences
 * view whatever the answer: the pointer bind commits before custody, so it
 * can land even when force later fails.
 */
async function forceInDaemon(
  host: Pick<ForcedRemovalHost, 'repository' | 'daemon' | 'refreshPreferences'>,
  request: ForceMcpRemovalRequest,
  admit?: () => Promise<boolean>,
): Promise<ForceMcpRemovalResult> {
  try {
    return await host.repository.withExternalDiskMutation(() =>
      host.daemon.force(request, admit),
    );
  } finally {
    await host.refreshPreferences().catch((): void => undefined);
  }
}

/**
 * Custody already committed: the answer is never "nothing changed". Main's
 * sign-ins aren't known to be cleared, whatever the receipt says.
 */
function credentialsUnconfirmed(
  custody: ForceMcpRemovalResult,
): ForceMcpRemovalResult {
  return {
    ...custody,
    status: 'unknown',
    credentials: false,
    code: 'credentials_failed',
  };
}

/**
 * Forced removal on core-daemon with Electron main as the credential owner:
 * daemon custody, then one token clear here, then the daemon's confirm step,
 * all under main's per-server lease so no main writer of this server
 * interleaves. Each daemon call joins main's disk queue. A token-clear
 * failure is reported (`credentials_failed`, logged as `tokenClear`) and
 * never retried here; only a later force or uninstall resume clears again.
 */
export function runForcedRemoval(
  host: ForcedRemovalHost,
  request: ForceMcpRemovalRequest,
  validateCurrent?: () => Promise<void>,
): Promise<ForceMcpRemovalResult> {
  const { serverId } = request;
  const { repository } = host;
  return repository.withServerMutation(serverId, async () => {
    try {
      await validateCurrent?.();
    } catch {
      return refused(serverId);
    }
    // Read in the same synchronous turn as the consume, which checked it.
    const owner =
      request.inspectedState === undefined
        ? undefined
        : repository.inspectionOwner();
    if (
      request.inspectedState !== undefined &&
      !repository.consumeInspection(serverId, request.inspectedState)
    )
      return refused(serverId);
    const validateOwned = ownerAndScopeCheck(
      repository,
      validateCurrent,
      owner,
    );
    const admit = sendAdmission(validateOwned);
    const custody = await forceInDaemon(host, request, admit);
    const { recoveryId } = custody;
    if (custody.status !== 'pending' || recoveryId === undefined)
      return custody;
    // Without custody the definition may still be live: its sign-ins stay.
    if (!custody.custody)
      return { ...custody, status: 'unknown', code: 'custody_failed' };
    // Every custody answer, fresh or resumed, gets this one clear: any
    // caller may confirm a receipt (q-9 option b), so its `credentials` bit
    // doesn't prove main's tokens are gone. Custody re-checked that the
    // definition is absent, and clearing deleted tokens changes nothing.
    try {
      await validateOwned?.();
    } catch (error) {
      host.warn('MCP forced removal stopped before clearing saved sign-ins', {
        phase: 'revalidation',
        code: 'credentials_failed',
        error: error instanceof Error ? error.name : 'unknown',
      });
      return credentialsUnconfirmed(custody);
    }
    try {
      await host.clearCredentials(serverId, validateOwned);
    } catch (error) {
      host.warn('MCP forced removal could not clear saved sign-ins', {
        phase: 'tokenClear',
        code: 'credentials_failed',
        error: error instanceof Error ? error.name : 'unknown',
      });
      return credentialsUnconfirmed(custody);
    }
    let confirmed: ForceMcpRemovalResult;
    try {
      confirmed = await repository.withExternalDiskMutation(() =>
        host.daemon.confirmCredentials({ serverId, recoveryId }, admit),
      );
    } catch {
      return credentialsUnconfirmed(custody);
    }
    // `refused` is only main's own admission (the daemon's confirm never
    // refuses): nothing was sent, and the receipt stays pending to resume.
    if (
      confirmed.status === 'refused' ||
      (confirmed.status === 'unknown' && !confirmed.custody)
    )
      return credentialsUnconfirmed(custody);
    if (confirmed.status !== 'complete') return confirmed;
    // Refresh failure cannot turn a confirmed removal into a replayable one.
    try {
      await validateCurrent?.();
    } catch {
      return { ...confirmed, status: 'unknown', code: 'state_changed' };
    }
    await host.removed(serverId).catch((): void => undefined);
    return confirmed;
  });
}

/**
 * The uninstall fence: under main's server lease, the daemon re-reads the
 * receipt by recovery id (custody's idempotent resume, which never clears or
 * confirms anything) and the definition must still be absent, so a server
 * recreated with the same id is never pruned. Callers reach it only with a
 * receipt that already has custody, so that resume only re-reads and fsyncs.
 */
export function reconcileForcedRemoval<T>(
  host: Pick<ForcedRemovalHost, 'repository' | 'daemon' | 'refreshPreferences'>,
  serverId: string,
  recoveryId: string,
  reconcile: () => Promise<T>,
): Promise<T> {
  return host.repository.withServerMutation(serverId, async () => {
    const receipt = await forceInDaemon(host, {
      serverId,
      mode: 'preserve-evidence',
      recoveryId,
    });
    if (
      receipt.status !== 'pending' ||
      receipt.recoveryId !== recoveryId ||
      !receipt.custody ||
      !receipt.credentials ||
      receipt.index !== 'complete'
    )
      throw new McpRemovalEvidenceError('stage_order');
    return reconcile();
  });
}
