import {
  getGitExecutablePlatformStatus,
  getResolvedGitExecutableForSpawn,
} from '../lib/git-executable';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { DisplacedClaudeStepHostPreferences } from '@canopy/execution-engine/node/lib/displaced-claude-launch';

/**
 * The host-owned preferences a pipeline agent step applies: Local Memory and
 * the pipelines Global Instructions, serialized. One projection for the
 * step env below and for a step a turned-off Claude worker would have run
 * (CAN-9909), whose launch gets them from the host's gate.
 */
export function pipelineAgentHostPreferences(
  preferences: Pick<
    PreferencesData,
    'localMemoryEnabled' | 'globalInstructions'
  >,
): DisplacedClaudeStepHostPreferences {
  const pipelinesGlobalInstructions = preferences.globalInstructions?.pipelines;
  return {
    localMemoryEnabled: preferences.localMemoryEnabled === true,
    ...(pipelinesGlobalInstructions &&
    (pipelinesGlobalInstructions.overall.trim().length > 0 ||
      pipelinesGlobalInstructions.scoped.length > 0)
      ? {
          pipelinesGlobalInstructions: JSON.stringify(
            pipelinesGlobalInstructions,
          ),
        }
      : {}),
  };
}

export async function buildPipelinePreferenceEnv(
  preferences: PreferencesData,
): Promise<Record<string, string>> {
  const agentPreferences = pipelineAgentHostPreferences(preferences);
  const env: Record<string, string> = {
    [brandEnvName('PREF_RTK_ENABLED')]: preferences.rtkEnabled
      ? 'true'
      : 'false',
    [brandEnvName('PREF_CODEX_MULTI_AGENT_PIPELINES_ENABLED')]:
      preferences.codexMultiAgentPipelinesEnabled ? 'true' : 'false',
    [brandEnvName('PREF_CODEX_MAX_CONCURRENT_SUBAGENTS')]:
      preferences.codexMaxConcurrentSubagents == null
        ? 'default'
        : String(preferences.codexMaxConcurrentSubagents),
    // Always project the resolved desktop preference. CLI-native executions
    // do not pass this variable and deliberately retain the fail-off boundary.
    [brandEnvName('PREF_LOCAL_MEMORY_ENABLED')]:
      agentPreferences.localMemoryEnabled ? '1' : '0',
    [brandEnvName('PREF_PR_GENERATION_MODEL')]: preferences.prGenerationModel,
    [brandEnvName('PREF_PR_GENERATION_THINKING_LEVEL')]:
      preferences.prGenerationThinkingLevel,
    [brandEnvName('PREF_PR_INSTRUCTIONS')]: preferences.prInstructions,
    [brandEnvName('PREF_PR_INSTRUCTION_MODE')]: preferences.prInstructionMode,
    [brandEnvName('PREF_COMMIT_GENERATION_MODEL')]:
      preferences.commitGenerationModel,
    [brandEnvName('PREF_COMMIT_GENERATION_THINKING_LEVEL')]:
      preferences.commitGenerationThinkingLevel,
    [brandEnvName('PREF_COMMIT_INSTRUCTIONS')]: preferences.commitInstructions,
    [brandEnvName('PREF_COMMIT_INSTRUCTION_MODE')]:
      preferences.commitInstructionMode,
  };

  // Global Instructions (Instructions settings), pipelines section. Serialized so
  // builtin agent actions running as plain Node subprocesses (and the Codex
  // host runners reading the step environment) can resolve the
  // "User Overall Preferences" block per agent context.
  if (agentPreferences.pipelinesGlobalInstructions !== undefined) {
    env[brandEnvName('PREF_GLOBAL_INSTRUCTIONS_PIPELINES')] =
      agentPreferences.pipelinesGlobalInstructions;
  }

  // Preferences may have been read before another operation repaired Git.
  // Windows subprocesses must inherit the current validated installation.
  const gitExecutablePath = getGitExecutablePlatformStatus().required
    ? await getResolvedGitExecutableForSpawn()
    : preferences.gitExecutablePath.trim();
  if (gitExecutablePath) {
    env.CANOPY_GIT_EXECUTABLE = gitExecutablePath;
  }

  return env;
}
