import { readClaudeEnabledPlugins } from '../../claude/claude-enabled-plugins';
import {
  claudeProjectDirCandidates,
  findClaudeCodeSessionTranscriptCandidates,
  getClaudeCodeProjectsDir,
} from '../../claude/claude-project-paths';
import { resolveAmbientClaudePluginIds } from '../../claude/claude-settings';

/*
 * The agent host's Claude launch readers (CAN-9909 A2): the
 * `ClaudeRuntimeHostPort` members that only read Claude's own files (its
 * settings, installed plugins and project transcripts). Electron main answers
 * the same members from the same modules, so both hosts read them alike.
 *
 * They only read, and never call back into main. The other port members stay
 * with their hosts: the feature flag is a mirror main pushes, and a plugin
 * launch failure is reported by each host's own error reporter. The turn
 * harness (PR 8a) composes these into the agent host's Claude runtime port.
 */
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
