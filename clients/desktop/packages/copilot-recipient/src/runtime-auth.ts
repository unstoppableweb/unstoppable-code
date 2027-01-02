import type { GitHubTokenProvider } from '@github/copilot-sdk';

export interface CopilotRuntimeAuth {
  token(signal: AbortSignal): Promise<string>;
  tokenProvider: GitHubTokenProvider;
}
