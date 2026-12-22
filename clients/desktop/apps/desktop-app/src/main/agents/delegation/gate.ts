import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { isManagedDelegationSurfaceEnabled } from '@canopy/desktop-shared/node/agent/delegation/surface-profiles';

/**
 * Whether Electron main may write `delegation_records`. Mirrors
 * `GuardedDelegationStorage`: allowed while the row is legacy or absent from
 * an injected table, refused once the daemon owns the row.
 */
export function electronMainOwnsDelegationRecords(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const decision = evaluateStorageWrite(
    'delegation_records',
    'electron_main',
    rows,
  );
  return decision.allowed || decision.reason === 'unknown_namespace';
}

/** Throws `StorageWriteRefusedError` once `delegation_records` is daemon-owned. */
export function assertElectronMainDelegationRecordsWritable(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
  const decision = evaluateStorageWrite(
    'delegation_records',
    'electron_main',
    rows,
  );
  if (decision.allowed || decision.reason === 'unknown_namespace') return;
  throw new StorageWriteRefusedError(
    'delegation_records',
    'electron_main',
    decision.reason,
  );
}

/** The saved user preference is the sole source of delegation policy. */
export function resolveManagedDelegationMode(
  mode: ManagedDelegationMode | undefined,
): ManagedDelegationMode {
  return mode ?? 'off';
}

/**
 * Every delegate's Bot mode declaration (CAN-10162 C4): a delegate runs in
 * its root chat's turn and inherits that session's declaration, and
 * {@link managedDelegationEnabled} admits only a session serving a real chat
 * tab (never the pipeline editor or App Advisor), so it is always a chat
 * turn. Delegation's approval sessions, tool runtimes and watcher rows use
 * this, never a value of their own.
 */
export const DELEGATE_CHAT_TURN = true;

/** User opt-in is available only on supported desktop worktree surfaces. */
export function managedDelegationEnabled(
  options: AgentSessionOptions,
): boolean {
  if (!electronMainOwnsDelegationRecords()) return false;
  const mode = resolveManagedDelegationMode(options.managedDelegationMode);
  const surface = options.managedDelegationSurface;
  // A null host OS is one PlatformServices does not support; delegation runs
  // on every supported host (macOS, Windows, Linux).
  return (
    surface !== undefined &&
    isManagedDelegationSurfaceEnabled(surface) &&
    hostOperatingSystem() !== null &&
    (mode === 'explicit-only' || mode === 'proactive') &&
    !options.appAdvisorRuntime &&
    !options.pipelineEditorRuntime &&
    Boolean(
      options.projectId && options.worktreeId && options.chatId && options.cwd,
    )
  );
}
