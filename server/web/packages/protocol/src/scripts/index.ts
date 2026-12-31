export type ProjectLifecycleScriptName = 'setup' | 'launch' | 'teardown';

export type WorkspaceRootLifecycleScriptName =
  | 'before-setup'
  | 'after-setup'
  | 'before-launch'
  | 'after-launch'
  | 'before-teardown'
  | 'after-teardown';

export type ScriptLifecyclePhase =
  | ProjectLifecycleScriptName
  | WorkspaceRootLifecycleScriptName;

export type ScriptScope = 'project' | 'workspace-repo' | 'workspace-root';

export type ScriptDevServerOpenTarget = 'in-app' | 'external';

export type WindowsCommandShell = 'cmd' | 'powershell' | 'bash';

export type MacCommandShell = 'zsh' | 'bash';

export type LinuxCommandShell = 'bash' | 'zsh';

export interface CommandShellDefinition {
  windows?: WindowsCommandShell;
  mac?: MacCommandShell;
  linux?: LinuxCommandShell;
}

export const WINDOWS_COMMAND_SHELLS: readonly WindowsCommandShell[] = [
  'cmd',
  'powershell',
  'bash',
];

export const MAC_COMMAND_SHELLS: readonly MacCommandShell[] = ['zsh', 'bash'];

export const LINUX_COMMAND_SHELLS: readonly LinuxCommandShell[] = [
  'bash',
  'zsh',
];

export interface ScriptDevServerPatternObject {
  pattern: string;
  label?: string;
  openTarget?: ScriptDevServerOpenTarget;
  autoOpen?: boolean;
}

export type ScriptDevServerPatternEntry = string | ScriptDevServerPatternObject;

export type ScriptDevServerPattern =
  | ScriptDevServerPatternEntry
  | ScriptDevServerPatternEntry[];

export interface NormalizedScriptDevServerPattern {
  pattern: string;
  label?: string;
  openTarget: ScriptDevServerOpenTarget;
  autoOpen?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ScriptDefinition {
  command: string;
  interactive?: boolean;
  timeoutSeconds?: number | null;
  devServerPattern?: ScriptDevServerPattern;
  shell?: CommandShellDefinition;
}

export type ScriptValue = string | ScriptDefinition | null;

export type ScriptOverrides = Record<string, ScriptValue>;

export type ScriptInputMap = Record<string, ScriptValue | undefined>;

export const DEFAULT_SCRIPT_TIMEOUT_SECONDS = 5 * 60;

export const MAX_SCRIPT_TIMEOUT_SECONDS = 2_000_000;

export const MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH = 1000;

export const MAX_SCRIPT_DEV_SERVER_LABEL_LENGTH = 80;

export const MAX_SCRIPT_DEV_SERVER_PATTERNS = 8;

export const PROJECT_LIFECYCLE_SCRIPT_NAMES: ProjectLifecycleScriptName[] = [
  'setup',
  'launch',
  'teardown',
];

export function isLifecycleScriptName(
  scriptName: string,
): scriptName is ScriptLifecyclePhase {
  return getLifecycleIndex(scriptName) >= 0;
}

export function isProjectLifecycleScriptName(
  scriptName: string,
): scriptName is ProjectLifecycleScriptName {
  return (
    scriptName === 'setup' ||
    scriptName === 'launch' ||
    scriptName === 'teardown'
  );
}
export function normalizeScriptName(
  value: string | undefined,
): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isScriptDefinition(value: unknown): value is ScriptDefinition {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.command === 'string';
}

export function normalizeScriptTimeoutSeconds(
  value: unknown,
): number | null | undefined {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number') {
    return undefined;
  }
  if (!Number.isInteger(value)) {
    return undefined;
  }
  if (value < 1 || value > MAX_SCRIPT_TIMEOUT_SECONDS) {
    return undefined;
  }
  return value;
}

export function isWindowsCommandShell(
  value: unknown,
): value is WindowsCommandShell {
  return (
    typeof value === 'string' &&
    WINDOWS_COMMAND_SHELLS.some((shell) => shell === value)
  );
}

export function isMacCommandShell(value: unknown): value is MacCommandShell {
  return (
    typeof value === 'string' &&
    MAC_COMMAND_SHELLS.some((shell) => shell === value)
  );
}

export function isLinuxCommandShell(
  value: unknown,
): value is LinuxCommandShell {
  return (
    typeof value === 'string' &&
    LINUX_COMMAND_SHELLS.some((shell) => shell === value)
  );
}

export function normalizeCommandShellDefinition(
  value: unknown,
): CommandShellDefinition | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const definition: CommandShellDefinition = {};
  if (isWindowsCommandShell(value.windows)) {
    definition.windows = value.windows;
  }
  if (isMacCommandShell(value.mac)) {
    definition.mac = value.mac;
  }
  if (isLinuxCommandShell(value.linux)) {
    definition.linux = value.linux;
  }

  return Object.keys(definition).length > 0 ? definition : undefined;
}

function normalizeScriptDevServerOpenTarget(
  value: unknown,
): ScriptDevServerOpenTarget {
  return value === 'external' ? 'external' : 'in-app';
}

function normalizeScriptDevServerPatternEntry(
  value: unknown,
): ScriptDevServerPatternEntry | undefined {
  if (typeof value === 'string') {
    const pattern = value.trim();
    if (pattern.length === 0) {
      return undefined;
    }
    if (pattern.length > MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH) {
      return undefined;
    }
    if (!isParseableRegexSource(pattern)) {
      return undefined;
    }
    return pattern;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.pattern !== 'string') {
    return undefined;
  }
  const pattern = value.pattern.trim();
  if (pattern.length === 0) {
    return undefined;
  }
  if (pattern.length > MAX_SCRIPT_DEV_SERVER_PATTERN_LENGTH) {
    return undefined;
  }
  if (!isParseableRegexSource(pattern)) {
    return undefined;
  }
  let label: string | undefined;
  if (typeof value.label === 'string') {
    const trimmedLabel = value.label.trim();
    if (
      trimmedLabel.length > 0 &&
      trimmedLabel.length <= MAX_SCRIPT_DEV_SERVER_LABEL_LENGTH
    ) {
      label = trimmedLabel;
    }
  }
  const openTarget = normalizeScriptDevServerOpenTarget(value.openTarget);
  const autoOpen = value.autoOpen === true;
  if (label === undefined && openTarget === 'in-app' && !autoOpen) {
    return pattern;
  }
  const entry: ScriptDevServerPatternObject = { pattern };
  if (label !== undefined) {
    entry.label = label;
  }
  if (openTarget === 'external') {
    entry.openTarget = openTarget;
  }
  if (autoOpen) {
    entry.autoOpen = true;
  }
  return entry;
}

function isParseableRegexSource(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

export function normalizeScriptDevServerPattern(
  value: unknown,
): ScriptDevServerPattern | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const rawEntries: unknown[] = Array.isArray(value) ? value : [value];
  const normalized: ScriptDevServerPatternEntry[] = [];
  for (const rawEntry of rawEntries) {
    if (normalized.length >= MAX_SCRIPT_DEV_SERVER_PATTERNS) {
      break;
    }
    const entry = normalizeScriptDevServerPatternEntry(rawEntry);
    if (entry === undefined) {
      continue;
    }
    normalized.push(entry);
  }
  if (normalized.length === 0) {
    return undefined;
  }
  if (normalized.length === 1) {
    return normalized[0];
  }
  return normalized;
}

export function normalizeScriptDevServerPatternsForRuntime(
  value: ScriptDevServerPattern | undefined,
): NormalizedScriptDevServerPattern[] {
  if (value === undefined) {
    return [];
  }
  const rawEntries: ScriptDevServerPatternEntry[] = Array.isArray(value)
    ? value
    : [value];
  const results: NormalizedScriptDevServerPattern[] = [];
  for (const rawEntry of rawEntries) {
    if (results.length >= MAX_SCRIPT_DEV_SERVER_PATTERNS) {
      break;
    }
    const entry = normalizeScriptDevServerPatternEntry(rawEntry);
    if (entry === undefined) {
      continue;
    }
    if (typeof entry === 'string') {
      results.push({ pattern: entry, openTarget: 'in-app' });
      continue;
    }
    const openTarget = entry.openTarget ?? 'in-app';
    const autoOpen = entry.autoOpen === true ? { autoOpen: true } : {};
    if (entry.label !== undefined) {
      results.push({
        pattern: entry.pattern,
        label: entry.label,
        openTarget,
        ...autoOpen,
      });
    } else {
      results.push({ pattern: entry.pattern, openTarget, ...autoOpen });
    }
  }
  return results;
}

export function normalizeScriptDefinition(
  value: ScriptValue | undefined,
): ScriptDefinition | null | undefined {
  if (value === null) {
    return null;
  }
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    return { command: trimmed };
  }
  if (!isScriptDefinition(value)) {
    return undefined;
  }
  const trimmed = value.command.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const definition: ScriptDefinition = { command: trimmed };
  if (value.interactive === true) {
    definition.interactive = true;
  }
  const timeoutSeconds = normalizeScriptTimeoutSeconds(value.timeoutSeconds);
  if (timeoutSeconds !== undefined) {
    definition.timeoutSeconds = timeoutSeconds;
  }
  if (value.devServerPattern !== undefined) {
    const devServerPattern = normalizeScriptDevServerPattern(
      value.devServerPattern,
    );
    if (devServerPattern !== undefined) {
      definition.devServerPattern = devServerPattern;
    }
  }
  const shell = normalizeCommandShellDefinition(value.shell);
  if (shell !== undefined) {
    definition.shell = shell;
  }
  return definition;
}

export function normalizeScriptInputMap(
  scripts: ScriptInputMap | ScriptOverrides | undefined,
): ScriptOverrides | undefined {
  if (!scripts) {
    return undefined;
  }

  const normalizedEntries: Array<[string, ScriptValue]> = [];
  for (const [rawName, rawValue] of Object.entries(scripts)) {
    const scriptName = normalizeScriptName(rawName);
    if (!scriptName) {
      continue;
    }
    const normalized = normalizeScriptDefinition(rawValue);
    if (normalized === undefined) {
      continue;
    }
    normalizedEntries.push([scriptName, toPersistedScriptValue(normalized)]);
  }

  normalizedEntries.sort((left, right) => {
    return compareScriptNames(left[0], right[0]);
  });

  if (normalizedEntries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(normalizedEntries);
}

export function isScriptTimeoutConfigurable(scriptName: string): boolean {
  return scriptName !== 'launch';
}

export function isScriptInteractiveSupported(scriptName: string): boolean {
  return (
    scriptName !== 'teardown' &&
    scriptName !== 'before-teardown' &&
    scriptName !== 'after-teardown'
  );
}

export function resolveEffectiveScriptInteractive(args: {
  scriptName: string;
  configuredInteractive: boolean | undefined;
}): boolean {
  return (
    args.configuredInteractive === true &&
    isScriptInteractiveSupported(args.scriptName)
  );
}

export function resolveEffectiveScriptTimeoutSeconds(args: {
  scriptName: string;
  configuredTimeoutSeconds?: number | null;
  defaultTimeoutSeconds: number;
}): number | null {
  if (!isScriptTimeoutConfigurable(args.scriptName)) {
    return null;
  }
  if (args.configuredTimeoutSeconds === null) {
    return null;
  }
  if (args.configuredTimeoutSeconds === undefined) {
    return args.defaultTimeoutSeconds;
  }
  return args.configuredTimeoutSeconds;
}

function toPersistedScriptValue(value: ScriptDefinition | null): ScriptValue {
  if (value === null) {
    return null;
  }
  if (
    value.interactive !== true &&
    value.timeoutSeconds === undefined &&
    value.devServerPattern === undefined &&
    value.shell === undefined
  ) {
    return value.command;
  }
  const persisted: ScriptDefinition = { command: value.command };
  if (value.interactive === true) {
    persisted.interactive = true;
  }
  if (value.timeoutSeconds !== undefined) {
    persisted.timeoutSeconds = value.timeoutSeconds;
  }
  if (value.devServerPattern !== undefined) {
    persisted.devServerPattern = value.devServerPattern;
  }
  if (value.shell !== undefined) {
    persisted.shell = value.shell;
  }
  return persisted;
}

export function compareScriptNames(left: string, right: string): number {
  const leftIndex = getLifecycleIndex(left);
  const rightIndex = getLifecycleIndex(right);
  if (leftIndex >= 0 && rightIndex >= 0) {
    return leftIndex - rightIndex;
  }
  if (leftIndex >= 0) {
    return -1;
  }
  if (rightIndex >= 0) {
    return 1;
  }
  return left.localeCompare(right);
}

function getLifecycleIndex(scriptName: string): number {
  if (scriptName === 'before-setup') {
    return 0;
  }
  if (scriptName === 'setup') {
    return 1;
  }
  if (scriptName === 'after-setup') {
    return 2;
  }
  if (scriptName === 'before-launch') {
    return 3;
  }
  if (scriptName === 'launch') {
    return 4;
  }
  if (scriptName === 'after-launch') {
    return 5;
  }
  if (scriptName === 'before-teardown') {
    return 6;
  }
  if (scriptName === 'teardown') {
    return 7;
  }
  if (scriptName === 'after-teardown') {
    return 8;
  }
  return -1;
}

export function titleCaseIdentifier(value: string): string {
  return value
    .split(/[^A-Za-z0-9]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

export function getScriptDisplayName(scriptName: string): string {
  if (scriptName === 'setup') {
    return 'Setup';
  }
  if (scriptName === 'launch') {
    return 'Launch';
  }
  if (scriptName === 'teardown') {
    return 'Teardown';
  }

  return titleCaseIdentifier(scriptName);
}

export function createScriptKey(
  scope: ScriptScope,
  scriptName: string,
  repoId?: string,
): string {
  if (scope === 'workspace-root') {
    return `workspace-root:${scriptName}`;
  }

  if (scope === 'workspace-repo') {
    if (!repoId) {
      throw new Error('repoId is required for workspace-repo script keys');
    }
    return `workspace-repo:${repoId}:${scriptName}`;
  }

  return `project:${scriptName}`;
}
