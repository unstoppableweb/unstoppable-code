import type {
  PlatformOperatingSystem,
  RuntimeInstructionGuard,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_HOOK_CONFIG_CALLER_GRANTS,
  CORE_HOOK_CONFIG_OPERATIONS,
  CORE_HOOK_CONFIG_WRITE_OPERATIONS,
  createDaemonHookConfigModule,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-config';
import type { CoreHookSourceHost } from '@canopy/core-runtime/node/initiated-work/hook-sources';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { W5ReceiptStore } from '@canopy/core-runtime/node/w5/keyed-operation';
import type { HookAction } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import {
  desktopSharedHookNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';

export {
  CORE_HOOK_CONFIG_CALLER_GRANTS,
  CORE_HOOK_CONFIG_OPERATIONS,
  CORE_HOOK_CONFIG_WRITE_OPERATIONS,
};

/**
 * Composes `core.hookConfig.*` on `core-daemon` (CAN-9909).
 * Uses the daemon's hook source host, shared workspace config normalizer, and
 * W5 single-writer binding without pulling Electron into the daemon bundle.
 */
export function createDaemonHookConfig(options: {
  readonly dataRoot: string;
  readonly hookSourceHost: CoreHookSourceHost<HookAction>;
  readonly os: PlatformOperatingSystem;
  readonly guard?: RuntimeInstructionGuard;
  readonly w5?: {
    readonly host: W5CommitLogHostPort;
    readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
  };
}): RuntimeModule {
  return createDaemonHookConfigModule({
    dataRoot: options.dataRoot,
    hookSourceHost: options.hookSourceHost,
    normalizer: desktopSharedWorkspaceConfigNormalizer,
    isStoredHookAction:
      desktopSharedWorkspaceConfigNormalizer.isStoredHookAction,
    ...(options.guard ? { guard: options.guard } : {}),
    ...(options.w5
      ? {
          w5: {
            host: options.w5.host,
            ...(options.w5.getReceiptStore
              ? { getReceiptStore: options.w5.getReceiptStore }
              : {}),
            pathFlavor: options.os === 'win32' ? 'win32' : 'posix',
            normalizeHookInputMap: desktopSharedHookNormalizer,
            readStoredHooks:
              desktopSharedWorkspaceConfigNormalizer.readStoredHooks,
          },
        }
      : {}),
  });
}
