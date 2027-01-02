import {
  isDefaultPlanFilePath,
  parseToolInput,
} from '@canopy/agent-transcript/lib/plan-tool-input';

export { isPlanFileWrite } from '@canopy/agent-transcript/lib/plan-tool-input';

const REMOTE_CONTROL_TRUNCATION_SUFFIX = /\n\n\[truncated \d+ chars\]$/;
const TRUNCATED_PLAN_PREFIX = /^\s*\{\s*"plan"\s*:\s*"/;

function decodeTruncatedJsonStringPrefix(value: string): string | null {
  let decoded = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '"') {
      return null;
    }
    if (char !== '\\') {
      if (char !== undefined && char < ' ') return null;
      decoded += char;
      continue;
    }

    const escaped = value[index + 1];
    if (escaped === undefined) break;
    index += 1;
    if (escaped === 'u') {
      const hex = value.slice(index + 1, index + 5);
      if (hex.length < 4) break;
      if (!/^[0-9a-f]{4}$/i.test(hex)) return null;
      decoded += String.fromCharCode(Number.parseInt(hex, 16));
      index += 4;
      continue;
    }
    const escapedCharacters: Record<string, string> = {
      '"': '"',
      '\\': '\\',
      '/': '/',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
    };
    const decodedEscape = escapedCharacters[escaped];
    if (decodedEscape === undefined) return null;
    decoded += decodedEscape;
  }
  return decoded;
}

function extractWireTruncatedPlan(input: string): string | null {
  const suffix = REMOTE_CONTROL_TRUNCATION_SUFFIX.exec(input)?.[0];
  if (!suffix) return null;
  const serializedPrefix = input.slice(0, -suffix.length);
  const planPrefix = TRUNCATED_PLAN_PREFIX.exec(serializedPrefix)?.[0];
  if (!planPrefix) return null;
  const plan = decodeTruncatedJsonStringPrefix(
    serializedPrefix.slice(planPrefix.length),
  );
  if (!plan?.trim()) return null;
  return `${plan}${suffix}`;
}

export function extractExitPlanModePlan(input: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return extractWireTruncatedPlan(input);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record: Record<string, unknown> = { ...parsed };
  const plan = record['plan'];
  if (typeof plan !== 'string' || plan.trim().length === 0) return null;
  return plan;
}

export interface PlanTurnToolCall {
  readonly toolName: string;
  readonly input: unknown;
  readonly outcome?: 'success' | 'error';
}

export type PlanTurnResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'complete'; readonly markdown: string }
  | { readonly kind: 'incomplete'; readonly reason: 'missing' | 'truncated' };

const NO_PLAN: PlanTurnResolution = { kind: 'none' };
const MISSING_PLAN: PlanTurnResolution = {
  kind: 'incomplete',
  reason: 'missing',
};
const TRUNCATED_PLAN: PlanTurnResolution = {
  kind: 'incomplete',
  reason: 'truncated',
};
const WIRE_TRUNCATION_MARKER = /\[truncated \d+ chars\]$/;

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function planMarkdown(value: string | undefined): PlanTurnResolution {
  if (value === undefined || value.trim() === '') return MISSING_PLAN;
  if (WIRE_TRUNCATION_MARKER.test(value)) return TRUNCATED_PLAN;
  return { kind: 'complete', markdown: value };
}

interface PlanFileWrite {
  readonly path?: string;
  readonly resolution: PlanTurnResolution;
}

function readPlanFileWrite(call: PlanTurnToolCall): PlanFileWrite | null {
  if (call.toolName !== 'Write' || call.outcome !== 'success') return null;
  const parsed = parseToolInput(call.input);
  if (parsed.kind !== 'record') {
    return {
      resolution: parsed.kind === 'truncated' ? TRUNCATED_PLAN : MISSING_PLAN,
    };
  }
  const path = readString(parsed.record, 'file_path');
  if (path === undefined) return null;
  return {
    path,
    resolution: planMarkdown(readString(parsed.record, 'content')),
  };
}

function resolveExitPlanMode(
  call: PlanTurnToolCall,
  writes: readonly PlanFileWrite[],
): PlanTurnResolution {
  const parsed = parseToolInput(call.input);
  const record = parsed.kind === 'record' ? parsed.record : {};
  const attached =
    parsed.kind === 'truncated'
      ? TRUNCATED_PLAN
      : planMarkdown(readString(record, 'plan'));
  if (attached.kind === 'complete') return attached;
  const planFilePath = readString(record, 'planFilePath');
  for (let index = writes.length - 1; index >= 0; index -= 1) {
    const write = writes[index];
    if (write === undefined) continue;
    if (write.path === undefined) return write.resolution;
    if (
      planFilePath !== undefined
        ? write.path !== planFilePath
        : !isDefaultPlanFilePath(write.path)
    )
      continue;
    return write.resolution;
  }
  return attached;
}

export function resolvePlanTurn(
  calls: readonly PlanTurnToolCall[],
): PlanTurnResolution {
  let resolution = NO_PLAN;
  let proposed = false;
  let writes: PlanFileWrite[] = [];
  for (const call of calls) {
    if (call.toolName === 'ExitPlanMode') {
      resolution = resolveExitPlanMode(call, writes);
      proposed = true;
      writes = [];
      continue;
    }
    const write = readPlanFileWrite(call);
    if (write === null) continue;
    writes.push(write);
    if (
      !proposed &&
      (write.path === undefined
        ? resolution.kind !== 'none'
        : isDefaultPlanFilePath(write.path))
    ) {
      resolution = write.resolution;
    }
  }
  return resolution;
}
