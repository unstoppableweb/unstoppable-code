export const IF_COMMAND_OUTPUT_MAX_CHARS = 4_000;
export const MAX_AUTOMATION_IF_COMMAND_IDEMPOTENCY_KEY_CHARS = 512;
export const AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_SUFFIX = 'IDEMPOTENCY_KEY';
export const AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_SUFFIX = 'IDEMPOTENCY_SCOPE';

const IDEMPOTENCY_COMPAT_PREFIXES = ['CANOPY', 'UNSTOPPABLE_CODE'] as const;

export type AutomationIfCommandIdempotencyScope = 'global' | 'self';

export interface ParsedAutomationIfCommandOutput {
  output: string;
  idempotencyKey?: string;
  idempotencyScope: AutomationIfCommandIdempotencyScope;
}

export interface AutomationIfCommandVariableNames {
  readonly key: ReadonlySet<string>;
  readonly scope: ReadonlySet<string>;
}

export function automationIfCommandIdempotencyVarNames(
  brandNames: readonly string[],
  suffix: string,
): string[] {
  return Array.from(
    new Set([
      ...brandNames,
      ...IDEMPOTENCY_COMPAT_PREFIXES.map((prefix) => `${prefix}_${suffix}`),
    ]),
  );
}

export function parseIfCommandOutput(
  stdout: string,
  names: AutomationIfCommandVariableNames,
): ParsedAutomationIfCommandOutput {
  let idempotencyKey: string | undefined;
  let idempotencyScope: AutomationIfCommandIdempotencyScope = 'self';
  const outputLines: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const marker = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!marker) {
      outputLines.push(line);
      continue;
    }

    const [, name = '', rawValue = ''] = marker;
    const value = rawValue.trim();
    if (names.key.has(name)) {
      if (
        value.length > 0 &&
        value.length <= MAX_AUTOMATION_IF_COMMAND_IDEMPOTENCY_KEY_CHARS
      )
        idempotencyKey = value;
      continue;
    }
    if (names.scope.has(name)) {
      const normalizedScope = value.toLowerCase();
      if (normalizedScope === 'global' || normalizedScope === 'self')
        idempotencyScope = normalizedScope;
      continue;
    }

    outputLines.push(line);
  }

  return {
    output: outputLines.join('\n').trim(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    idempotencyScope,
  };
}

export function truncateIfCommandOutput(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  if (value.length <= IF_COMMAND_OUTPUT_MAX_CHARS) return value;
  const marker = '\n[output truncated]';
  return `${value.slice(0, IF_COMMAND_OUTPUT_MAX_CHARS - marker.length)}${marker}`;
}

export function ifCommandKeyUsedMessage(key: string): string {
  return `If Command idempotency key "${key}" was used by a recent run; action skipped.`;
}

export function isIdempotencyScopeMatch(
  current: {
    readonly activityId: string;
    readonly key: string;
    readonly scope: AutomationIfCommandIdempotencyScope;
  },
  candidate: {
    readonly activityId: string;
    readonly status: string;
    readonly idempotencyKey?: string | undefined;
    readonly idempotencyScope?: AutomationIfCommandIdempotencyScope | undefined;
    readonly result?:
      | { readonly pipelineExecutionId?: string | undefined }
      | undefined;
  },
): boolean {
  if (candidate.idempotencyKey !== current.key) return false;
  if (
    candidate.status !== 'running' &&
    candidate.status !== 'success' &&
    candidate.result?.pipelineExecutionId === undefined
  )
    return false;
  if (current.scope === 'global' || candidate.idempotencyScope === 'global')
    return true;
  return candidate.activityId === current.activityId;
}
