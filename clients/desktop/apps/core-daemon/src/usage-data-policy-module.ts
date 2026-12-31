import {
  defineRuntimeModule,
  type CoreEventRecord,
  type EventJournal,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import {
  createCloudAccountUsageDataPolicyPort,
  createCoreConfigUsageDataPolicyHandlers,
  createInactiveUsageDataPolicyCloudAccountPort,
  createSignedOutUsageDataPolicyCloudAccountPort,
  createUnreadableUsageDataPolicyCloudAccountPort,
  createWorkspaceContextUsageDataPolicyPort,
  type UsageDataPolicyCloudAccountPort,
  type UsageDataPolicyWorkspaceContextPort,
} from '@canopy/core-runtime/node/preferences/usage-data-policy';
import {
  CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT,
  CORE_CONFIG_USAGE_DATA_POLICY_GRANTS,
  CORE_CONFIG_USAGE_DATA_POLICY_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

export {
  createCloudAccountUsageDataPolicyPort,
  createInactiveUsageDataPolicyCloudAccountPort,
  createSignedOutUsageDataPolicyCloudAccountPort,
  createUnreadableUsageDataPolicyCloudAccountPort,
  createWorkspaceContextUsageDataPolicyPort,
};

/**
 * Grant issued only to the launching desktop's proven peer when the daemon
 * serves `core.config.usageDataPolicy.get` (CAN-9905). Never granted to
 * ordinary same-user peers, renderer windows, or remote clients.
 */
export const DAEMON_USAGE_DATA_POLICY_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CONFIG_USAGE_DATA_POLICY_GRANTS.read];

export interface CreateDaemonUsageDataPolicyModuleOptions {
  readonly preferences: DaemonPreferences;
  readonly cloudAccount: UsageDataPolicyCloudAccountPort;
  readonly workspaceContext?: UsageDataPolicyWorkspaceContextPort;
  /** True only for default builds; false for `local-only` and `self-host` profiles. */
  readonly activeUseSignalAllowed: boolean;
  /** Optional runtime-level stopping predicate (gates queries as soon as shutdown starts). */
  readonly isStopped?: () => boolean;
  /**
   * Optional invalidation hooks for daemon-side custody and workspace-context
   * changes. Publishes a secret-free `core.config.usageDataPolicy.changed`
   * tick onto the `core.config` event journal so mounted renderers refresh
   * even when a daemon-only refresh updates organization prohibitions.
   */
  readonly invalidation?: {
    readonly journal: EventJournal<CoreEventRecord>;
    readonly onCloudAccountChanged?: (listener: () => void) => () => void;
    readonly onWorkspaceContextChanged?: (listener: () => void) => () => void;
    readonly now?: () => Date;
  };
}

/**
 * `core.config.usageDataPolicy.get` over the daemon's preferences document,
 * CAN-6997 cloud-account custody, workspace context store, and egress profile
 * (CAN-9905).
 */
export function createDaemonUsageDataPolicyModule(
  options: CreateDaemonUsageDataPolicyModuleOptions,
): RuntimeModule {
  let stopped = false;
  const unsubscribes: Array<() => void> = [];
  if (options.invalidation) {
    const { journal, onCloudAccountChanged, onWorkspaceContextChanged } =
      options.invalidation;
    const now = options.invalidation.now ?? ((): Date => new Date());
    const emit = (reason: 'custody' | 'workspace_context'): void => {
      if (stopped || options.isStopped?.() === true) return;
      journal.append({
        name: CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT,
        scope: {},
        occurredAt: now().toISOString(),
        payload: { reason },
      });
    };
    if (onCloudAccountChanged) {
      unsubscribes.push(onCloudAccountChanged(() => emit('custody')));
    }
    if (onWorkspaceContextChanged) {
      unsubscribes.push(
        onWorkspaceContextChanged(() => emit('workspace_context')),
      );
    }
  }
  const handlers = createCoreConfigUsageDataPolicyHandlers({
    preferences: options.preferences,
    cloudAccount: options.cloudAccount,
    ...(options.workspaceContext
      ? { workspaceContext: options.workspaceContext }
      : {}),
    activeUseSignalAllowed: options.activeUseSignalAllowed,
    isStopped: () => stopped || options.isStopped?.() === true,
  });
  return defineRuntimeModule({
    name: 'core.config.usageDataPolicy',
    plane: 'core',
    services: [
      {
        name: 'core.config.usageDataPolicy',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            for (const unsubscribe of unsubscribes.splice(0)) {
              try {
                unsubscribe();
              } catch {
                // Stopping one invalidation listener must not block shutdown.
              }
            }
          },
        },
      },
    ],
    definitions: {
      queries: CORE_CONFIG_USAGE_DATA_POLICY_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: {},
      streams: {},
    },
  });
}
