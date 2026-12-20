import {
  ClaudeWorkerLaunchRefusedError,
  type ClaudeLaunchPermission,
} from '../claude-worker-launch/types';

export type ClaudeWorkerApprovalMode = 'ask' | 'auto' | 'full-access';

export interface ResolveClaudeWorkerPermissionInput {
  readonly approvalMode?: ClaudeWorkerApprovalMode;
  readonly planMode?: boolean;
  readonly permission?: ClaudeLaunchPermission;
}

/** One tool name or permission rule: never empty, multi-line or a list. */
const TOOL_ENTRY = /^[^\0\r\n,]{1,512}$/;

type PermissionMode = NonNullable<ClaudeLaunchPermission['permissionMode']>;
const APPROVAL_MODES: readonly ClaudeWorkerApprovalMode[] = [
  'ask',
  'auto',
  'full-access',
];
const PERMISSION_MODES: readonly PermissionMode[] = [
  'plan',
  'bypassPermissions',
  'acceptEdits',
];

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((v) => v === value);
}
type ToolLists = Pick<
  ClaudeLaunchPermission,
  'tools' | 'allowedTools' | 'disallowedTools'
>;

function refuse(reason: string): never {
  throw new ClaudeWorkerLaunchRefusedError('invalid_option_value', reason);
}

const isRecord = (v: unknown): v is object =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Reads `key` once as an own data property. Inherited values are not
 * explicit (undefined); an accessor is refused, so the value cannot change
 * between validation and use.
 */
function ownValue(obj: object, key: string): unknown {
  const desc = Reflect.getOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return undefined;
  if (!('value' in desc))
    refuse(`Invalid ${key}: accessor properties are refused.`);
  return desc.value;
}

/** Snapshots a tool list (validated copy); `null` and malformed lists fail. */
function toolList(
  obj: object,
  key: keyof ToolLists,
): readonly string[] | undefined {
  const value = ownValue(obj, key);
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) refuse(`Invalid ${key}.`);
  const snapshot: unknown[] = Array.prototype.slice.call(value);
  const copy: string[] = [];
  for (const entry of snapshot) {
    if (typeof entry !== 'string' || !TOOL_ENTRY.test(entry))
      refuse(`Invalid ${key} entry.`);
    copy.push(entry);
  }
  return Object.freeze(copy);
}

/**
 * Derives native Claude CLI permissions from B2 approval mode, `planMode`,
 * and optional explicit overrides. `ask` and `planMode` never map to
 * `bypassPermissions`; only an explicit bypass under an explicit
 * `full-access` does. Every field is read once from own data properties
 * (inherited values are ignored, accessors refused) and the snapshot is
 * validated; explicit invalid values (including `null`) are refused.
 */
export function resolveClaudeWorkerPermission(
  input: ResolveClaudeWorkerPermissionInput = {},
): ClaudeLaunchPermission {
  if (!isRecord(input)) refuse('Invalid permission input.');
  const rawApproval = ownValue(input, 'approvalMode');
  const rawPlan = ownValue(input, 'planMode');
  const rawPermission = ownValue(input, 'permission');

  let approvalMode: ClaudeWorkerApprovalMode = 'ask';
  if (rawApproval !== undefined) {
    if (!isOneOf(APPROVAL_MODES, rawApproval)) refuse('Invalid approval mode.');
    approvalMode = rawApproval;
  }
  if (rawPlan !== undefined && typeof rawPlan !== 'boolean') {
    refuse('Invalid plan mode flag.');
  }
  let overrides: object | undefined;
  if (rawPermission !== undefined) {
    if (!isRecord(rawPermission)) refuse('Invalid permission overrides.');
    overrides = rawPermission;
  }

  const planMode = rawPlan === true;
  const rawMode =
    overrides === undefined ? undefined : ownValue(overrides, 'permissionMode');
  const explicitBypass =
    overrides === undefined
      ? undefined
      : ownValue(overrides, 'allowDangerouslySkipPermissions');

  let explicitMode: PermissionMode | undefined;
  if (rawMode !== undefined) {
    if (!isOneOf(PERMISSION_MODES, rawMode)) refuse('Invalid permission mode.');
    explicitMode = rawMode;
  }
  if (explicitBypass !== undefined && typeof explicitBypass !== 'boolean') {
    refuse('Invalid bypass permission flag.');
  }

  const tools: ToolLists = {};
  if (overrides !== undefined) {
    const t = toolList(overrides, 'tools');
    const allowed = toolList(overrides, 'allowedTools');
    const disallowed = toolList(overrides, 'disallowedTools');
    Object.assign(tools, {
      ...(t !== undefined && { tools: t }),
      ...(allowed !== undefined && { allowedTools: allowed }),
      ...(disallowed !== undefined && { disallowedTools: disallowed }),
    });
  }

  if (planMode) {
    if (
      (explicitMode !== undefined && explicitMode !== 'plan') ||
      explicitBypass === true
    )
      refuse('Plan mode is incompatible with non-plan or bypass permissions.');
    return { ...tools, permissionMode: 'plan' };
  }

  if (approvalMode === 'ask') {
    if (
      explicitMode === 'bypassPermissions' ||
      explicitMode === 'acceptEdits' ||
      explicitBypass === true
    )
      refuse('Ask mode cannot enable acceptEdits or bypassPermissions.');
    return explicitMode === 'plan'
      ? { ...tools, permissionMode: 'plan' }
      : tools;
  }

  if (approvalMode === 'auto') {
    if (explicitMode === 'bypassPermissions' || explicitBypass === true)
      refuse('Auto mode cannot enable bypassPermissions.');
    return { ...tools, permissionMode: explicitMode ?? 'acceptEdits' };
  }

  if (approvalMode !== 'full-access') refuse('Invalid approval mode.');

  if (explicitMode === 'bypassPermissions') {
    if (explicitBypass === false)
      refuse(
        'bypassPermissions conflicts with allowDangerouslySkipPermissions: false.',
      );
    return {
      ...tools,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    };
  }
  if (explicitBypass === true) {
    if (explicitMode !== undefined)
      refuse('allowDangerouslySkipPermissions conflicts with non-bypass mode.');
    return {
      ...tools,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    };
  }
  return { ...tools, permissionMode: explicitMode ?? 'acceptEdits' };
}
