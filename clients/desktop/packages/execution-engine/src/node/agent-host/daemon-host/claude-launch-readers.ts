import { readClaudeEnabledPlugins } from '../../claude/claude-enabled-plugins';
import {
  claudeProjectDirCandidates,
  findClaudeCodeSessionTranscriptCandidates,
  getClaudeCodeProjectsDir,
} from '../../claude/claude-project-paths';
import { resolveAmbientClaudePluginIds } from '../../claude/claude-settings';

export interface AgentHostClaudeLaunchReaders {
  readonly resolveAmbientClaudePluginIds: typeof resolveAmbientClaudePluginIds;
  readonly readClaudeEnabledPlugins: typeof readClaudeEnabledPlugins;
  readonly getClaudeCodeProjectsDir: typeof getClaudeCodeProjectsDir;
  readonly claudeProjectDirCandidates: typeof claudeProjectDirCandidates;
  readonly findClaudeCodeSessionTranscriptCandidates: typeof findClaudeCodeSessionTranscriptCandidates;
}

export function createAgentHostClaudeLaunchReaders(): AgentHostClaudeLaunchReaders {
  return Object.freeze({
    resolveAmbientClaudePluginIds,
    readClaudeEnabledPlugins,
    getClaudeCodeProjectsDir,
    claudeProjectDirCandidates,
    findClaudeCodeSessionTranscriptCandidates,
  });
}
