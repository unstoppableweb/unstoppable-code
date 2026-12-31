import { McpRemovalEvidenceError } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import type {
  ConfirmMcpRemovalCredentialsRequest,
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import type { McpConfigRepository } from './config-repository';

export interface ForcedRemovalDaemon {
  force(
    request: ForceMcpRemovalRequest,
    admit?: () => Promise<boolean>,
  ): Promise<ForceMcpRemovalResult>;
  confirmCredentials(
    request: ConfirmMcpRemovalCredentialsRequest,
    admit?: () => Promise<boolean>,
  ): Promise<ForceMcpRemovalResult>;
}

export interface ForcedRemovalHost {
  readonly repository: Pick<
    McpConfigRepository,
    'withServerMutation' | 'consumeInspection' | 'inspectionOwner'
  >;
  readonly daemon: ForcedRemovalDaemon;
  readonly removed: (serverId: string) => Promise<void>;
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

async function forceInDaemon(
  host: Pick<ForcedRemovalHost, 'daemon' | 'refreshPreferences'>,
  request: ForceMcpRemovalRequest,
  admit?: () => Promise<boolean>,
): Promise<ForceMcpRemovalResult> {
  try {
    return await host.daemon.force(request, admit);
  } finally {
    await host.refreshPreferences().catch((): void => undefined);
  }
}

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
    if (!custody.custody)
      return { ...custody, status: 'unknown', code: 'custody_failed' };
    let confirmed: ForceMcpRemovalResult;
    try {
      confirmed = await host.daemon.confirmCredentials(
        { serverId, recoveryId },
        admit,
      );
    } catch {
      return credentialsUnconfirmed(custody);
    }
    if (
      confirmed.status === 'refused' ||
      (confirmed.status === 'unknown' && !confirmed.custody)
    )
      return credentialsUnconfirmed(custody);
    if (confirmed.status !== 'complete') return confirmed;
    try {
      await validateCurrent?.();
    } catch {
      return { ...confirmed, status: 'unknown', code: 'state_changed' };
    }
    await host.removed(serverId).catch((): void => undefined);
    return confirmed;
  });
}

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
