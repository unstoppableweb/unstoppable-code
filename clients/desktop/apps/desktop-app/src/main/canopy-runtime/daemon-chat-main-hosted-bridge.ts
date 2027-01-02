import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { VoiceBridgeIdentity } from '@canopy/protocol/canopy-core';

interface RefusalFacts {
  readonly disposition?: string;
  readonly promptWritten?: true;
}

export function refused(
  reason: string,
  facts: RefusalFacts = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind:
      reason === 'peer_required'
        ? 'permission_denied'
        : reason === 'receipt_spent' ||
            reason === 'intent_changed' ||
            reason === 'generation_superseded'
          ? 'conflict'
          : 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message: 'The turn did not start.',
    details: { reason, ...facts },
    retry: { kind: 'never' },
  });
}

const SEND_QUEUED = 'queued_for_main';

export function mainHostedSendQueued(): CanopyOperationError {
  return refused(SEND_QUEUED);
}

export function isMainHostedSendQueued(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === SEND_QUEUED
  );
}

const unsettled = new WeakSet<object>();

export function mainHostedSendUnsettled(): Error {
  const error = new CanopyOutcomeUnknownError();
  unsettled.add(error);
  return error;
}

export function isMainHostedSendLeft(error: unknown): boolean {
  return isMainHostedSendQueued(error) || isMainHostedSendUnsettled(error);
}

export const isMainHostedSendUnsettled = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && unsettled.has(error);

export function isChatTurnBusy(error: unknown): boolean {
  return error instanceof Error && error.name === 'ChatTurnBusyError';
}

export async function initiatingBridge(
  canCommit: (() => boolean) | undefined,
): Promise<VoiceBridgeIdentity> {
  const [{ remoteBridgeOfGuard }, { remoteBridgeCaller }, { voiceBridgeFor }] =
    await Promise.all([
      import('../remote-control/host/bridge-window'),
      import('./desktop-ipc-caller'),
      import('../voice/voice-bridge'),
    ]);
  const sender = canCommit && remoteBridgeOfGuard(canCommit);
  if (!sender || !canCommit?.()) throw refused('pairing_revoked');
  const bridge = voiceBridgeFor(
    remoteBridgeCaller(sender, ['core.chat.write']),
  );
  if (!bridge) throw refused('pairing_revoked');
  return bridge;
}
