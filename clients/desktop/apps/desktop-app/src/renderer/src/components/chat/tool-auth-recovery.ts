import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import { readAuthDependencyFailures } from '@canopy/protocol/auth-recovery';
import { getCanonicalCanopyToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { parseMcpToolName } from '@canopy/ui-shared/components';
import {
  isMcpConnectionError,
  legacyMcpAuthFailure,
} from './chatConnectionErrors';
import type { ToolResult } from './types';

export function readToolAuthRecoveryFailures(
  toolName: string,
  result: ToolResult | undefined,
): AuthDependencyFailure[] {
  const authFailureRead = readAuthDependencyFailures(result ?? {});
  const structuredAuthFailures = authFailureRead.failures;
  const hasUnusableAuthFailure =
    structuredAuthFailures.length === 0 && authFailureRead.hasVerdict;
  const legacyAuthFailure =
    structuredAuthFailures.length === 0 &&
    !hasUnusableAuthFailure &&
    result?.isError === true &&
    parseMcpToolName(toolName) !== null &&
    getCanonicalCanopyToolKey(toolName) === null &&
    isMcpConnectionError(result.output)
      ? legacyMcpAuthFailure(toolName)
      : null;
  return structuredAuthFailures.length > 0
    ? structuredAuthFailures
    : legacyAuthFailure
      ? [legacyAuthFailure]
      : [];
}
