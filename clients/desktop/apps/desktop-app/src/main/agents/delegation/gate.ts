import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import {
  electronMainOwnsDelegationRecords as rowsLeaveDelegationWithMain,
  evaluateStorageWrite,
  isManagedDelegationAvailable,
  isManagedDelegationOffered,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { MAIN_MAY_HOST_CHATS } from '@canopy/desktop-shared/node/agent-host-route/main-chat-hosting';
import { isManagedDelegationSurfaceEnabled } from '@canopy/desktop-shared/node/agent/delegation/surface-profiles';

export function electronMainOwnsDelegationRecords(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return MAIN_MAY_HOST_CHATS && rowsLeaveDelegationWithMain(rows);
}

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

export function electronMainDelegationRefusal(): StorageWriteRefusedError {
  return new StorageWriteRefusedError(
    'delegation_records',
    'electron_main',
    'daemon_owned',
  );
}

export function resolveManagedDelegationMode(
  mode: ManagedDelegationMode | undefined,
): ManagedDelegationMode {
  return mode ?? 'off';
}

export function delegatesThroughDaemon({
  providerType,
  managedDelegationSurface,
}: Pick<
  AgentSessionOptions,
  'providerType' | 'managedDelegationSurface'
>): boolean {
  return (
    !isManagedDelegationAvailable() &&
    isManagedDelegationOffered() &&
    (providerType === undefined || providerType === 'claude') &&
    managedDelegationSurface === 'worktree-chat'
  );
}

export function managedDelegationEnabled(
  options: Pick<
    AgentSessionOptions,
    | 'providerType'
    | 'managedDelegationSurface'
    | 'managedDelegationMode'
    | 'appAdvisorRuntime'
    | 'pipelineEditorRuntime'
    | 'projectId'
    | 'worktreeId'
    | 'chatId'
    | 'cwd'
  >,
): boolean {
  if (!isManagedDelegationAvailable() && !delegatesThroughDaemon(options))
    return false;
  const mode = resolveManagedDelegationMode(options.managedDelegationMode);
  const surface = options.managedDelegationSurface;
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
