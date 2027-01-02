import {
  getGitExecutablePlatformStatus,
  getResolvedGitExecutableForSpawn,
} from '../lib/git-executable';
import {
  ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX,
  issueTrackerInEffectEnvValue,
} from '@canopy/core-runtime/node/issue-tracker/run-env';
import { JIRA_ISSUE_TRACKER_PROVIDER_ID } from '@canopy/protocol/canopy-core';
import { readProjectIssueTrackerInEffect } from '../canopy-runtime/daemon-issue-tracker-read-route';
import { isIssueTrackerOffered } from '../canopy-runtime/issue-tracker-rollout';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { DisplacedClaudeStepHostPreferences } from '@canopy/execution-engine/node/lib/displaced-claude-launch';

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

async function projectIssueTrackerEnv(
  projectId: string | undefined,
): Promise<Record<string, string>> {
  if (projectId === undefined) return {};
  return {
    [brandEnvName(ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX)]:
      issueTrackerInEffectEnvValue(
        await readProjectIssueTrackerInEffect(
          projectId,
          isIssueTrackerOffered(JIRA_ISSUE_TRACKER_PROVIDER_ID),
        ),
      ),
  };
}

export async function buildPipelinePreferenceEnv(
  preferences: PreferencesData,
  projectId: string | undefined,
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
    ...(await projectIssueTrackerEnv(projectId)),
  };

  if (agentPreferences.pipelinesGlobalInstructions !== undefined) {
    env[brandEnvName('PREF_GLOBAL_INSTRUCTIONS_PIPELINES')] =
      agentPreferences.pipelinesGlobalInstructions;
  }

  const gitExecutablePath = getGitExecutablePlatformStatus().required
    ? await getResolvedGitExecutableForSpawn()
    : preferences.gitExecutablePath.trim();
  if (gitExecutablePath) {
    env.CANOPY_GIT_EXECUTABLE = gitExecutablePath;
  }

  return env;
}
