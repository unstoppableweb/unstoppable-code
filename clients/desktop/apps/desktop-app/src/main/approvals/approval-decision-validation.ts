import type {
  ApprovalPromptDecision,
  ApprovalRuleTarget,
} from '@canopy/desktop-shared/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isApprovalRuleTarget(
  value: unknown,
): value is ApprovalRuleTarget {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'command':
      return isNonEmptyString(value.pattern);
    case 'file-write':
      return isNonEmptyString(value.path);
    case 'mcp':
      return (
        isNonEmptyString(value.server) &&
        (value.tool === undefined || isNonEmptyString(value.tool))
      );
    case 'network':
      return isNonEmptyString(value.host);
    case 'tool':
      return isNonEmptyString(value.toolName);
    case 'browser-upload':
      return (
        isNonEmptyString(value.origin) &&
        (value.path === undefined || isNonEmptyString(value.path))
      );
    default:
      return false;
  }
}

/**
 * Runtime validation for renderer-originated approval decisions. With
 * `hostTarget`, a remote controller's decision may leave a rule's target out:
 * the host builds it from the request it settles (`resolveApproval`).
 */
export function isApprovalPromptDecision(
  value: unknown,
  options: { hostTarget?: boolean } = {},
): value is ApprovalPromptDecision {
  if (!isRecord(value)) return false;
  if (value.behavior !== 'allow' && value.behavior !== 'deny') return false;
  if (
    value.scope !== 'once' &&
    value.scope !== 'session' &&
    value.scope !== 'project' &&
    value.scope !== 'global'
  ) {
    return false;
  }
  if (value.scope === 'once') {
    if (value.target !== undefined) return false;
  } else if (
    !(options.hostTarget === true && value.target === undefined) &&
    !isApprovalRuleTarget(value.target)
  ) {
    return false;
  }
  if (value.message !== undefined && typeof value.message !== 'string') {
    return false;
  }
  if (value.stopTurn !== undefined && typeof value.stopTurn !== 'boolean') {
    return false;
  }
  if (
    value.behavior === 'allow' &&
    (value.message !== undefined || value.stopTurn !== undefined)
  ) {
    return false;
  }
  // CAN-9953: only together with Allow once, so no tool rule comes with it.
  if (
    value.botAlwaysAllow !== undefined &&
    (value.botAlwaysAllow !== true ||
      value.behavior !== 'allow' ||
      value.scope !== 'once')
  ) {
    return false;
  }
  return true;
}

/** Whether two rule targets name the same thing, field by field. */
export function sameApprovalRuleTarget(
  left: ApprovalRuleTarget,
  right: ApprovalRuleTarget,
): boolean {
  const leftEntries = Object.entries(left).filter(([, v]) => v !== undefined);
  const rightEntries = Object.entries(right).filter(([, v]) => v !== undefined);
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(([key, value]) => Reflect.get(right, key) === value)
  );
}
