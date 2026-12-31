import type { UsageInitiationSource } from '@canopy/execution-engine/types/observability';
import { isReadOnlyToolName } from '@canopy/protocol/auth-recovery';
import { parseMcpToolName } from './turn-utils';

export {
  AUTO_RESUME_COMPOUND_MARKER_TOKENS,
  AUTO_RESUME_MUTATION_TOKENS,
  AUTO_RESUME_READ_ONLY_TOOL_VERBS,
  isRecoverableAuthFailure,
  selectRecoverableAuthFailures,
} from '@canopy/protocol/auth-recovery';

export function isAutoResumeSafeToolName(
  rawToolName: string | undefined,
): boolean {
  const parsed =
    rawToolName === undefined ? null : parseMcpToolName(rawToolName);
  return parsed !== null && isReadOnlyToolName(parsed.tool);
}

export function isForegroundInitiationSource(
  source: UsageInitiationSource | undefined,
): boolean {
  return source === undefined || source === 'user' || source === 'app_advisor';
}

export function isBackgroundInitiationSource(
  source: UsageInitiationSource | undefined,
): boolean {
  return source === 'hook' || source === 'automation';
}
