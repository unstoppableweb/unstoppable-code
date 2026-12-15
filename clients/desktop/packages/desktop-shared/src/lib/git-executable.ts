export {
  GIT_ATTRIBUTE_SOURCE_MIN_VERSION,
  LINUX_SYSTEM_GIT_PATH,
  MAC_COMMAND_LINE_TOOLS_GIT_PATH,
  MAC_HOMEBREW_GIT_PATHS,
  getGitExecutableDetectionMode,
  getGitExecutableProbeOrder,
  getGitExecutableRequirement,
  getLinuxGitCandidates,
  getMacGitCandidates,
  getWindowsGitCandidates,
  gitVersionSupportsAttributeSource,
  isMacGitShim,
  parseGitVersion,
  parseGitVersionNumbers,
  parseWhereExeOutput,
  selectLinuxExplicitGitChoice,
  shapeGitExecutableStatus,
  shouldJoinGitExecutableDetection,
  type GitCandidatePaths,
  type GitExecutableDetectionMode,
  type GitExecutableRequirement,
  type GitExecutableStatusShape,
  type LinuxGitCandidate,
} from '@canopy/protocol/git-executable';

export function getGitExecutableCommand(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  return environment.CANOPY_GIT_EXECUTABLE?.trim() || 'git';
}
