import type { DaemonAgentCodexThreadFork } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import { codexServiceTierForSpeed } from '../../../lib/codex-model-config';
import { applyCodexMultiAgentConfig } from '../../../lib/codex-multi-agent';
import type { CodexRuntimeService } from '../../codex-runtime/runtime-service';
import {
  CODEX_PROJECT_DOC_THREAD_CONFIG,
  flattenCodexThreadConfig,
} from '../../codex-runtime/thread-config';
import { codexSignInProfile } from './codex-turn-profile';

export async function forkCodexThread(
  runtime: () => Pick<CodexRuntimeService, 'forkThread'>,
  environment: Readonly<Record<string, string>>,
  fork: DaemonAgentCodexThreadFork,
): Promise<string> {
  const profile = await codexSignInProfile({
    ...environment,
    ...fork.environment,
  });
  const handle = await runtime().forkThread({
    params: {
      threadId: fork.sourceThreadId,
      cwd: fork.cwd,
      serviceTier:
        fork.speed === 'ultrafast'
          ? 'default'
          : codexServiceTierForSpeed(fork.speed),
      sandbox: 'read-only',
      config: flattenCodexThreadConfig(
        applyCodexMultiAgentConfig(
          { ...CODEX_PROJECT_DOC_THREAD_CONFIG },
          {
            enabled: fork.multiAgentEnabled,
            maxConcurrentSubagents: fork.maxConcurrentSubagents,
          },
        ),
      ),
    },
    capabilitySnapshotId: 'legacy-canonical',
    profile,
  });
  try {
    return handle.threadId;
  } finally {
    await handle.unsubscribe();
  }
}
