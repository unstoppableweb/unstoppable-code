import type { ApprovalRuleTarget, SafetyDenyReason } from './approvals';
import { stableStringify } from './lib/stable-stringify';

export type ApprovalMode = 'ask' | 'auto' | 'full-access';
export const APPROVAL_MODES: readonly ApprovalMode[] = [
  'ask',
  'auto',
  'full-access',
];

export type ApprovalRuleOrigin = 'prompt' | 'settings' | 'canopy-json';

export interface ApprovalRule {
  id: string;
  behavior: 'allow' | 'deny';
  target: ApprovalRuleTarget;
  createdAt: string;
  origin: ApprovalRuleOrigin;
}

export function approvalRuleEffect(rule: ApprovalRule): string {
  return stableStringify([rule.behavior, rule.target]);
}

export function limitAllowRules(
  rules: readonly ApprovalRule[],
  limit: readonly ApprovalRule[],
): ApprovalRule[] {
  const allowed = new Set(
    limit.filter((rule) => rule.behavior === 'allow').map(approvalRuleEffect),
  );
  return rules.filter(
    (rule) =>
      rule.behavior !== 'allow' || allowed.has(approvalRuleEffect(rule)),
  );
}

export function sendDenyRulesBeyond(
  saved: readonly ApprovalRule[],
  requested: readonly ApprovalRule[] | undefined,
): ApprovalRule[] {
  const held = new Set(saved.map(approvalRuleEffect));
  const added = new Set<string>();
  return (requested ?? []).filter((rule) => {
    if (rule.behavior !== 'deny') return false;
    const effect = approvalRuleEffect(rule);
    if (held.has(effect) || added.has(effect)) return false;
    added.add(effect);
    return true;
  });
}

export function narrowSessionApprovalRules(
  saved: readonly ApprovalRule[],
  requested: readonly ApprovalRule[] | undefined,
): ApprovalRule[] {
  return [...saved, ...sendDenyRulesBeyond(saved, requested)];
}

export function turnSessionApprovalRules(
  saved: readonly ApprovalRule[],
  requested: readonly ApprovalRule[] | undefined,
  admitted: readonly ApprovalRule[] | undefined,
): ApprovalRule[] {
  const rules = narrowSessionApprovalRules(saved, requested);
  return admitted
    ? narrowSessionApprovalRules(limitAllowRules(rules, admitted), admitted)
    : rules;
}

export interface ApprovalPathReading {
  path: string;
  resolvedPath?: string;
  resolvedNamePath?: string;
}

export type ApprovalCheck =
  | {
      kind: 'command';
      command: string;
      sentCommand?: string;
      shellPlatform?: 'posix' | 'windows';
      cwd?: string;
      resolvedPaths?: string[];
      protectedRoots?: string[];
      pathResolutionFailed?: boolean;
    }
  | {
      kind: 'file-write';
      path: string;
      resolvedPath?: string;
      resolvedNamePath?: string;
      readings?: ApprovalPathReading[];
      isGrant?: boolean;
    }
  | { kind: 'mcp'; server: string; tool: string }
  | {
      kind: 'network';
      host: string;
      isGrant?: boolean;
    }
  | {
      kind: 'tool';
      toolName: string;
      readPath?: string;
      resolvedReadPath?: string;
      unclearReadPath?: string | null;
      readFolder?: string;
      readings?: ApprovalPathReading[];
    }
  | {
      kind: 'browser-upload';
      origin: string;
      topOrigin: string;
      files: Array<{
        displayPath: string;
        requestedPath?: string;
        sizeBytes: number;
      }>;
    }
  | {
      kind: 'browser-file-request';
      origin: string;
      topOrigin: string;
      multiple: boolean;
    }
  | {
      kind: 'agent-secret-use';
      tool: 'RunWithSecrets' | 'WriteSecretsFile';
      secretNames: string[];
    };

export interface ApprovalRuleSets {
  session: ApprovalRule[];
  project: ApprovalRule[];
  global: ApprovalRule[];
}

export interface ApprovalEvaluationContext {
  mode: ApprovalMode;
  rules: ApprovalRuleSets;
  workspaceRoot?: string;
  pathCaseInsensitive?: boolean;
  protectedFileWritePaths?: readonly string[];
  protectedFileWriteOnlyPaths?: readonly string[];
  protectedFileExemptPaths?: readonly string[];
}

export type ApprovalEvaluation =
  | { outcome: 'allow'; matchedRule?: ApprovalRule }
  | {
      outcome: 'deny';
      matchedRule?: ApprovalRule;
      safety?: false;
      safetyReason?: never;
    }
  | {
      outcome: 'deny';
      safety: true;
      safetyReason: SafetyDenyReason;
      matchedRule?: never;
    }
  | { outcome: 'prompt' };

export interface ApprovalsFile {
  version: 1;
  rules: ApprovalRule[];
  defaultMode?: ApprovalMode;
}

export interface ApprovalDefaults {
  worktree: ApprovalMode;
  cowork: ApprovalMode;
  appAdvisor: ApprovalMode;
}

export const DEFAULT_APPROVAL_DEFAULTS: Readonly<ApprovalDefaults> =
  Object.freeze({
    worktree: 'full-access',
    cowork: 'full-access',
    appAdvisor: 'full-access',
  });

export function createDefaultApprovalDefaults(): ApprovalDefaults {
  return { ...DEFAULT_APPROVAL_DEFAULTS };
}

export const FAIL_CLOSED_APPROVAL_MODE: ApprovalMode = 'ask';

export const APPROVAL_DEFAULT_SURFACES = Object.freeze(
  Object.keys(DEFAULT_APPROVAL_DEFAULTS) as (keyof ApprovalDefaults)[],
);

export function isApprovalDefaultSurface(
  value: unknown,
): value is keyof ApprovalDefaults {
  return (
    typeof value === 'string' &&
    APPROVAL_DEFAULT_SURFACES.includes(value as keyof ApprovalDefaults)
  );
}

export function createFailClosedApprovalDefaults(): ApprovalDefaults {
  const defaults = createDefaultApprovalDefaults();
  for (const surface of APPROVAL_DEFAULT_SURFACES) {
    defaults[surface] = FAIL_CLOSED_APPROVAL_MODE;
  }
  return defaults;
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return (
    typeof value === 'string' && APPROVAL_MODES.some((mode) => mode === value)
  );
}

const VALID_BEHAVIORS: ReadonlySet<string> = new Set(['allow', 'deny']);
const VALID_ORIGINS: ReadonlySet<string> = new Set([
  'prompt',
  'settings',
  'canopy-json',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isApprovalRuleBehavior(
  value: unknown,
): value is ApprovalRule['behavior'] {
  return typeof value === 'string' && VALID_BEHAVIORS.has(value);
}

function isApprovalRuleOrigin(value: unknown): value is ApprovalRuleOrigin {
  return typeof value === 'string' && VALID_ORIGINS.has(value);
}

function normalizeApprovalRuleTarget(
  value: unknown,
): ApprovalRuleTarget | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const kind = value.kind;
  if (kind === 'command') {
    return typeof value.pattern === 'string'
      ? { kind: 'command', pattern: value.pattern }
      : undefined;
  }
  if (kind === 'file-write') {
    return typeof value.path === 'string'
      ? { kind: 'file-write', path: value.path }
      : undefined;
  }
  if (kind === 'mcp') {
    if (typeof value.server !== 'string') {
      return undefined;
    }
    if (value.tool !== undefined && typeof value.tool !== 'string') {
      return undefined;
    }
    if (value.tool === undefined) {
      return { kind: 'mcp', server: value.server };
    }
    return { kind: 'mcp', server: value.server, tool: value.tool };
  }
  if (kind === 'network') {
    return typeof value.host === 'string'
      ? { kind: 'network', host: value.host }
      : undefined;
  }
  if (kind === 'tool') {
    return typeof value.toolName === 'string'
      ? { kind: 'tool', toolName: value.toolName }
      : undefined;
  }
  if (kind === 'browser-upload') {
    if (typeof value.origin !== 'string') return undefined;
    if (value.path === undefined)
      return { kind: 'browser-upload', origin: value.origin };
    return typeof value.path === 'string'
      ? { kind: 'browser-upload', origin: value.origin, path: value.path }
      : undefined;
  }
  return undefined;
}

function normalizeApprovalRule(value: unknown): ApprovalRule | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (!isApprovalRuleBehavior(value.behavior)) {
    return undefined;
  }
  const target = normalizeApprovalRuleTarget(value.target);
  if (!target) {
    return undefined;
  }
  const id = typeof value.id === 'string' ? value.id : '';
  const createdAt = typeof value.createdAt === 'string' ? value.createdAt : '';
  const origin = isApprovalRuleOrigin(value.origin) ? value.origin : 'settings';
  return {
    id,
    behavior: value.behavior,
    target,
    createdAt,
    origin,
  };
}

export function normalizeApprovalRules(value: unknown): ApprovalRule[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: ApprovalRule[] = [];
  for (const entry of value) {
    const rule = normalizeApprovalRule(entry);
    if (rule) {
      result.push(rule);
    }
  }
  return result;
}

export function skipsSavedApprovalRules(value: unknown): boolean {
  if (value === undefined) return false;
  return (
    !Array.isArray(value) ||
    normalizeApprovalRules(value).length !== value.length
  );
}
