import type { AuthDependencyFailure } from './types';
import { toAuthDiagnosticDetail } from './auth-diagnostic-detail';

export const GITHUB_INTEGRATION_DEPENDENCY_ID = 'integration:github';

export const GITHUB_NOT_AUTHENTICATED_CODE = 'not_authenticated';

export interface GitHubIntegrationAuthFailureInput {
  code: string;
  diagnostic: string;
}

export function classifyGitHubIntegrationAuthFailure(
  input: GitHubIntegrationAuthFailureInput,
): AuthDependencyFailure | null {
  if (input.code !== GITHUB_NOT_AUTHENTICATED_CODE) {
    return null;
  }
  return {
    dependencyClass: 'integration',
    dependencyId: GITHUB_INTEGRATION_DEPENDENCY_ID,
    displayName: 'GitHub',
    failureClass: 'unauthenticated',
    recovery: { kind: 'github_login' },
    detail: toAuthDiagnosticDetail(input.diagnostic),
  };
}
