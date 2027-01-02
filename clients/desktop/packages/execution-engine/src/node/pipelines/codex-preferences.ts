import {
  applyCodexMultiAgentConfig,
  normalizeCodexMaxConcurrentSubagents,
} from '@canopy/execution-engine/lib/codex-multi-agent';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { type CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { CODEX_PROJECT_DOC_THREAD_CONFIG } from '../codex-runtime/thread-config';

export function buildCodexPipelineThreadConfig(
  environment: Record<string, string | undefined>,
  baseConfig?: CodexConfig,
): CodexConfig {
  const rawMultiAgentPreference = getBrandEnv(
    environment,
    'PREF_CODEX_MULTI_AGENT_PIPELINES_ENABLED',
  );
  const multiAgentEnabled =
    rawMultiAgentPreference === 'true'
      ? true
      : rawMultiAgentPreference === 'false'
        ? false
        : undefined;
  const rawLimit = getBrandEnv(
    environment,
    'PREF_CODEX_MAX_CONCURRENT_SUBAGENTS',
  );
  const config = applyCodexMultiAgentConfig(baseConfig ?? {}, {
    enabled: multiAgentEnabled,
    maxConcurrentSubagents:
      rawLimit === undefined
        ? undefined
        : normalizeCodexMaxConcurrentSubagents(Number(rawLimit)),
  });

  return { ...config, ...CODEX_PROJECT_DOC_THREAD_CONFIG };
}
