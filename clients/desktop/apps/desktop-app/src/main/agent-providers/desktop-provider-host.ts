import { isAntigravityHarnessEnabled } from '../antigravity/feature-flag';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkerAgentProviderHost } from '@canopy/core-runtime/node/agent/providers';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_AGENT_PROVIDER_IDS,
  type CanopyWorkspaceScope,
  type WorkerAgentProviderAuthState,
  type WorkerAgentProviderId,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlProviderUsageProjection } from '@canopy/protocol/remote-control/shell';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { ModelRegistrySnapshot } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { isCopilotHarnessEnabled } from '../copilot/feature-flag';
import { isCursorHarnessEnabled } from '../cursor/feature-flag';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isModelBlockedByCurrentPolicy } from '../lib/model-policy-state';
import { isOpenCodeHarnessEnabled } from '../opencode/feature-flag';
import {
  availabilityAuthState,
  nativeAuthState,
  ollamaAuthState,
  projectProviderInventory,
} from './provider-inventory';

export const PROVIDER_STATUS_DEADLINE_MS = 25_000;

/** Where the host reads; production values lazy-import their modules on first use. */
export interface DesktopProviderSources {
  buildRegistry(): ModelRegistrySnapshot | Promise<ModelRegistrySnapshot>;
  /** Platform support (platformSupported) narrowed by the rollout flags. */
  supported():
    | Readonly<Record<WorkerAgentProviderId, boolean>>
    | Promise<Readonly<Record<WorkerAgentProviderId, boolean>>>;
  /**
   * Which providers this platform can run, from pinned runtime artifacts and
   * platform checks alone: no executable lookup, hashing, status read or
   * rollout flag.
   */
  platformSupported():
    | Readonly<Record<WorkerAgentProviderId, boolean>>
    | Promise<Readonly<Record<WorkerAgentProviderId, boolean>>>;
  readAuthState(
    provider: WorkerAgentProviderId,
    probe: boolean,
    scope: CanopyWorkspaceScope,
  ): Promise<WorkerAgentProviderAuthState>;
  readUsage(): Promise<RemoteControlProviderUsageProjection>;
  resolveOwner(scope: CanopyWorkspaceScope): Promise<unknown>;
  refreshPolicy(owner: unknown): Promise<void>;
  isBlocked(modelId: string, owner: unknown): boolean;
  now(): Date;
}

const AUTH_STATUS_REASON = 'worker-provider-list';

async function readNativeAuthState(
  provider: 'claude' | 'codex',
  probe: boolean,
  workspaceId: string | undefined,
): Promise<WorkerAgentProviderAuthState> {
  const auth = await import('../auth/provider-auth-state');
  const { hasUserSuppliedProviderCredential } =
    await import('../agents/ai-credits-routing');
  const userSupplied = hasUserSuppliedProviderCredential(provider, workspaceId);
  if (!probe)
    return nativeAuthState(
      auth.peekProviderNativeAuthAvailability()[provider],
      userSupplied,
    );
  const status =
    provider === 'claude'
      ? await auth.getCachedClaudeAuthStatusObserved(AUTH_STATUS_REASON)
      : await auth.getCachedCodexAuthStatusObserved(AUTH_STATUS_REASON);
  return nativeAuthState(status, userSupplied);
}

/** Pinned runtime artifacts and platform checks only. */
async function readPlatformSupport(): Promise<
  Readonly<Record<WorkerAgentProviderId, boolean>>
> {
  const [antigravity, cursor, copilot, opencode] = await Promise.all([
    import('@canopy/desktop-shared/node/antigravity/runtime-artifacts'),
    import('@canopy/desktop-shared/node/cursor/runtime-metadata'),
    import('@canopy/desktop-shared/node/copilot/runtime-metadata'),
    import('@canopy/desktop-shared/node/opencode/runtime-metadata'),
  ]);
  return {
    // macOS and Linux, where a pinned CLI exists; Windows stays refused.
    antigravity: antigravity.getAntigravityRuntimeArtifact() !== undefined,
    claude: true,
    codex: true,
    ollama: isOllamaSupportedOnPlatform(),
    cursor: cursor.getCursorRuntimeArtifact() !== undefined,
    copilot: copilot.getCopilotRuntimeArtifact() !== undefined,
    opencode: opencode.getOpenCodeRuntimeArtifact() !== undefined,
  };
}

const productionSources = {
  async buildRegistry(): Promise<ModelRegistrySnapshot> {
    return (
      await import('../models/model-registry')
    ).buildModelRegistrySnapshot();
  },
  platformSupported: readPlatformSupport,
  async supported(): Promise<Readonly<Record<WorkerAgentProviderId, boolean>>> {
    const platform = await readPlatformSupport();
    return {
      ...platform,
      antigravity: isAntigravityHarnessEnabled() && platform.antigravity,
      cursor: isCursorHarnessEnabled() && platform.cursor,
      copilot: isCopilotHarnessEnabled() && platform.copilot,
      opencode: isOpenCodeHarnessEnabled() && platform.opencode,
    };
  },
  async readAuthState(
    provider: WorkerAgentProviderId,
    probe: boolean,
    scope: CanopyWorkspaceScope,
  ): Promise<WorkerAgentProviderAuthState> {
    switch (provider) {
      case 'claude':
      case 'codex':
        return readNativeAuthState(provider, probe, scope.workspaceId);
      case 'ollama': {
        const { getOllamaService } = await import('../ollama');
        return ollamaAuthState(await getOllamaService().getState());
      }
      case 'cursor': {
        const cursor = await import('../cursor/runtime-availability');
        return availabilityAuthState(
          probe
            ? await cursor.isCursorRuntimeAvailable()
            : cursor.peekCursorRuntimeAvailability(),
        );
      }
      case 'antigravity': {
        let signIn: ModelRegistrySnapshot['antigravitySignIn'];
        if (probe) {
          const capture = registryCapture.getStore();
          const { checkAntigravityModels } =
            await import('../antigravity/models');
          const result = await checkAntigravityModels({
            recheck: capture?.recheck === true,
          });
          if (capture)
            capture.isCurrentGoogleRejection = result.isCurrentRejection;
          signIn =
            result.signIn === 'required' && !result.isCurrentRejection?.()
              ? 'unknown'
              : result.signIn;
        } else {
          const { peekAntigravitySignIn } =
            await import('../antigravity/account');
          signIn = peekAntigravitySignIn();
        }
        if (signIn === 'connected') return 'ready';
        return signIn === 'required' ? 'missing' : 'error';
      }
      case 'copilot': {
        const copilot = await import('../copilot/runtime-availability');
        return availabilityAuthState(
          probe
            ? await copilot.isCopilotRuntimeAvailable()
            : copilot.peekCopilotRuntimeAvailability(),
        );
      }
      case 'opencode': {
        const opencode = await import('../opencode/runtime-availability');
        return availabilityAuthState(
          probe
            ? await opencode.isOpenCodeRuntimeAvailable()
            : opencode.peekOpenCodeRuntimeAvailability(),
        );
      }
    }
  },
  async readUsage(): Promise<RemoteControlProviderUsageProjection> {
    const { getObservabilityService } = await import('../observability');
    const usage = await import('./provider-usage-projection');
    return usage.projectRemoteControlProviderUsage(
      getObservabilityService().getUsageOverview(),
      await usage.readRemoteControlProviderUsageAccountProxySource(),
    );
  },
  async resolveOwner(
    scope: CanopyWorkspaceScope,
  ): Promise<WorkOwner | undefined> {
    const { resolveAiCreditsScopeOwner } = await import('../agents/work-owner');
    return resolveAiCreditsScopeOwner(
      scope.workspaceId
        ? {
            kind: 'work',
            projectId: scope.workspaceId,
            ...(scope.worktreeId ? { worktreeId: scope.worktreeId } : {}),
            ...(scope.chatId ? { chatId: scope.chatId } : {}),
          }
        : undefined,
    );
  },
  async refreshPolicy(owner: WorkOwner | undefined): Promise<void> {
    const { isOrgModelPolicyActiveForStoredAccount } =
      await import('../lib/model-policy-state');
    await isOrgModelPolicyActiveForStoredAccount(owner);
  },
  isBlocked(modelId: string, owner: WorkOwner | undefined): boolean {
    return isModelBlockedByCurrentPolicy(modelId, owner);
  },
  now(): Date {
    return new Date();
  },
};

export const desktopProviderSources: DesktopProviderSources = productionSources;

interface RegistryCapture {
  snapshot: ModelRegistrySnapshot | undefined;
  recheck: boolean;
  afterProbe?: () => Promise<void>;
  lateGoogleRejection?: () => Promise<ModelRegistrySnapshot | undefined>;
  isCurrentGoogleRejection?: () => boolean;
}

const registryCapture = new AsyncLocalStorage<RegistryCapture>();

/** Run `fn` with a capture slot; the host stores the registry snapshot it built there. */
export async function runWithModelRegistryCapture<T>(
  fn: () => Promise<T>,
  recheck = false,
  afterProbe?: () => Promise<void>,
  onLateGoogleRejection?: (snapshot: ModelRegistrySnapshot) => void,
): Promise<{ value: T; snapshot: ModelRegistrySnapshot | undefined }> {
  const slot: RegistryCapture = {
    snapshot: undefined,
    recheck,
    afterProbe,
  };
  const value = await registryCapture.run(slot, fn);
  if (onLateGoogleRejection && slot.lateGoogleRejection) {
    void slot
      .lateGoogleRejection()
      .then((snapshot) => {
        if (snapshot && slot.isCurrentGoogleRejection?.() !== false)
          onLateGoogleRejection(snapshot);
      })
      .catch((error: unknown) => {
        logMainProcessWarn(
          '[agent-providers] late Google connection check failed',
          { error: errorName(error) },
        );
      });
  }
  const snapshot = slot.snapshot;
  if (
    snapshot?.antigravitySignIn === 'required' &&
    slot.isCurrentGoogleRejection?.() === false
  )
    return { value, snapshot: { ...snapshot, antigravitySignIn: 'unknown' } };
  return { value, snapshot };
}

function withDeadline<T>(read: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Provider status read timed out.')),
      deadlineMs,
    );
  });
  return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

class PolicyReadFailed extends Error {}

/** The desktop host: local authority, the in-process worker target (D5). */
export function createDesktopProviderHost(
  sources: DesktopProviderSources = desktopProviderSources,
): WorkerAgentProviderHost {
  return {
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    async platformSupport() {
      const platform = await sources.platformSupported();
      return WORKER_AGENT_PROVIDER_IDS.filter((provider) => platform[provider]);
    },
    async list({ scope, probe }) {
      const supported = await sources.supported();

      const authStates: Partial<
        Record<WorkerAgentProviderId, WorkerAgentProviderAuthState>
      > = {};
      let completedGoogleRead: WorkerAgentProviderAuthState | undefined;
      let googleRead: Promise<WorkerAgentProviderAuthState> | undefined;
      const authReads = WORKER_AGENT_PROVIDER_IDS.filter(
        (provider) => supported[provider],
      ).map(async (provider) => {
        try {
          const read = sources.readAuthState(provider, probe, scope);
          if (provider === 'antigravity' && probe) googleRead = read;
          authStates[provider] = await withDeadline(
            provider === 'antigravity' && probe
              ? read.then((state) => {
                  completedGoogleRead = state;
                  return state;
                })
              : read,
            PROVIDER_STATUS_DEADLINE_MS,
          );
        } catch (error) {
          authStates[provider] = 'error';
          logMainProcessWarn('[agent-providers] provider status read failed', {
            provider,
            error: errorName(error),
          });
        }
      });
      const usageRead = sources.readUsage().catch((error: unknown) => {
        logMainProcessWarn('[agent-providers] usage read failed', {
          error: errorName(error),
        });
        return null;
      });
      const policyRead = (async (): Promise<
        { readonly owner: unknown } | undefined
      > => {
        try {
          const owner = await sources.resolveOwner(scope);
          if (probe) await sources.refreshPolicy(owner);
          return { owner };
        } catch (error) {
          logMainProcessWarn('[agent-providers] model policy read failed', {
            error: errorName(error),
          });
          return undefined;
        }
      })();
      const [usage, policy] = await Promise.all([
        usageRead,
        policyRead,
        ...authReads,
      ]);

      const capture = registryCapture.getStore();
      // Setup facts can change while the controller waits. Build the reply
      // after its notifications, outside the capture scope for any nested read.
      if (probe && capture?.afterProbe)
        await registryCapture.exit(capture.afterProbe);
      const registry = await sources.buildRegistry();
      if (capture) {
        // A Connect request can return before its native session finishes.
        // Only the rejection from that read may continue that user's action.
        if (
          capture.recheck &&
          googleRead &&
          completedGoogleRead === undefined
        ) {
          const pending = googleRead;
          capture.lateGoogleRejection = async (): Promise<
            ModelRegistrySnapshot | undefined
          > => {
            if ((await pending) !== 'missing') return undefined;
            const latest = await sources.buildRegistry();
            return latest.antigravitySignIn === 'required' ? latest : undefined;
          };
        }
        // The status deadline can expire before discovery even starts. A
        // cached rejection cannot authorize a sign-in prompt for this probe.
        const snapshot: ModelRegistrySnapshot =
          probe &&
          registry.antigravitySignIn === 'required' &&
          completedGoogleRead !== 'missing'
            ? { ...registry, antigravitySignIn: 'unknown' }
            : registry;
        capture.snapshot =
          capture.recheck &&
          authStates.antigravity === 'error' &&
          completedGoogleRead === undefined
            ? { ...snapshot, antigravityDiscovery: 'inconclusive' }
            : snapshot;
      }

      const checkedAt = sources.now().toISOString();
      const project = (
        isBlocked: (modelId: string) => boolean,
      ): ReturnType<typeof projectProviderInventory> =>
        projectProviderInventory({
          registry,
          supported,
          authStates,
          checkedAt,
          usage,
          isBlocked,
          warn: logMainProcessWarn,
        });
      const blockEverything = (): boolean => true;
      if (!policy) return project(blockEverything);
      try {
        return project((modelId) => {
          try {
            return sources.isBlocked(modelId, policy.owner);
          } catch (error) {
            throw new PolicyReadFailed(errorName(error));
          }
        });
      } catch (error) {
        if (!(error instanceof PolicyReadFailed)) throw error;
        logMainProcessWarn('[agent-providers] model policy read failed', {
          error: error.message,
        });
        return project(blockEverything);
      }
    },
  };
}
