import type {
  AuthDependencyFailure,
  AuthFailureClass,
  AuthRecoveryMethod,
} from '@canopy/protocol/auth-recovery';
import { toAuthDiagnosticDetail } from '@canopy/protocol/auth-recovery';
import type { AgentFailureClassification } from '../types/agent-failures';

function providerDisplayName(
  provider: AgentFailureClassification['provider'],
): string {
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  return provider;
}

export function toAuthDependencyFailure(
  classification: AgentFailureClassification,
): AuthDependencyFailure {
  const { provider } = classification;
  const detail = toAuthDiagnosticDetail(classification.diagnostic_message);

  let failureClass: AuthFailureClass;
  let recovery: AuthRecoveryMethod;

  switch (classification.kind) {
    case 'provider_authentication_required':
      failureClass = 'unauthenticated';
      recovery =
        provider === 'claude' || provider === 'codex'
          ? { kind: 'provider_terminal', provider }
          : { kind: 'none' };
      break;
    case 'provider_usage_limit':
      failureClass = 'quota_exceeded';
      recovery = { kind: 'none' };
      break;
    case 'provider_temporarily_unavailable':
      failureClass = 'provider_outage';
      recovery = { kind: 'none' };
      break;
  }

  return {
    dependencyClass: 'provider',
    dependencyId: provider,
    displayName: providerDisplayName(provider),
    failureClass,
    recovery,
    detail,
  };
}
