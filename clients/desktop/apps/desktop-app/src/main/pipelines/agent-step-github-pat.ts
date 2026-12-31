import { readGitHubPatForExecution } from '../lib/github-pat-env';

const AGENT_STEP_GITHUB_PAT_UNAVAILABLE_MESSAGE =
  "Couldn't start this agent step because your saved GitHub token couldn't be read. Unlock your system keychain, or save the token again in Settings.";

export class AgentStepGitHubPatUnavailableError extends Error {
  constructor() {
    super(AGENT_STEP_GITHUB_PAT_UNAVAILABLE_MESSAGE);
  }
}

export function readGitHubPatEnvironmentForAgentStep(): Record<string, string> {
  let pat: string | null;
  try {
    pat = readGitHubPatForExecution();
  } catch {
    throw new AgentStepGitHubPatUnavailableError();
  }
  return pat ? { GH_TOKEN: pat } : {};
}
