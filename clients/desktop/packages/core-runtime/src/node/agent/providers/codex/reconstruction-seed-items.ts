import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactToolCallInput } from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import type { CanopyJsonValue } from '@canopy/protocol/canopy-core';
import type { CodexJsonValue } from './types';

const TOOL_CALL_INPUT_FIELDS: ReadonlyMap<string, string> = new Map([
  ['function_call', 'arguments'],
  ['custom_tool_call', 'input'],
  ['local_shell_call', 'action'],
  ['tool_search_call', 'arguments'],
  ['web_search_call', 'action'],
]);

const CODEX_RECONSTRUCTION_SEED_ID_PATTERN = /^[a-f0-9]{64}$/;

function isCanopyJsonValue(value: unknown): value is CanopyJsonValue {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (
      current === null ||
      typeof current === 'string' ||
      typeof current === 'boolean'
    )
      continue;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== 'object') return false;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) pending.push(current[i]);
      continue;
    }
    const proto: unknown = Object.getPrototypeOf(current);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const key of Object.keys(current)) {
      const entry: unknown = Reflect.get(current, key);
      pending.push(entry);
    }
  }
  return true;
}

function maskInput(value: CodexJsonValue): CodexJsonValue {
  if (typeof value === 'string') return redactToolCallInput(value);
  if (typeof value !== 'object' || value === null) return value;
  const serialized = JSON.stringify(value);
  const masked = redactToolCallInput(serialized);
  if (masked === serialized) return value;
  try {
    const parsed: unknown = JSON.parse(masked);
    return isCanopyJsonValue(parsed) ? parsed : '<redacted>';
  } catch {
    return '<redacted>';
  }
}

export function maskCodexSeedItemInputs(
  items: readonly CanopyJsonValue[],
): CanopyJsonValue[];
export function maskCodexSeedItemInputs(
  items: readonly CodexJsonValue[],
): CodexJsonValue[];
export function maskCodexSeedItemInputs(
  items: readonly CodexJsonValue[],
): CodexJsonValue[] {
  return items.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      return item;
    const type = item.type;
    const field =
      typeof type === 'string' ? TOOL_CALL_INPUT_FIELDS.get(type) : undefined;
    const input = field === undefined ? undefined : item[field];
    if (field === undefined || input === undefined) return item;
    const masked = maskInput(input);
    return masked === input ? item : { ...item, [field]: masked };
  });
}

export function codexSeedRoot(dataRoot: string): string {
  return join(dataRoot, 'codex-reconstruction-seeds', 'v1');
}

export function codexSeedPath(dataRoot: string, seedId: string): string {
  if (!CODEX_RECONSTRUCTION_SEED_ID_PATTERN.test(seedId))
    throw new CodexReconstructionSeedUnreadableError('invalid_id');
  return join(codexSeedRoot(dataRoot), `${seedId}.json`);
}

export type CodexReconstructionSeedUnreadableReason =
  | 'invalid_id'
  | 'missing'
  | 'torn';

export class CodexReconstructionSeedUnreadableError extends Error {
  constructor(readonly reason: CodexReconstructionSeedUnreadableReason) {
    super(`The Codex reconstruction seed is unreadable (${reason}).`);
    this.name = 'CodexReconstructionSeedUnreadableError';
  }
}

function readFailureReason(
  error: unknown,
): CodexReconstructionSeedUnreadableReason {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'torn';
}

export async function readCodexReconstructionSeedItems(
  dataRoot: string,
  seedId: string,
): Promise<CanopyJsonValue[]> {
  const path = codexSeedPath(dataRoot, seedId);
  const text = await readFile(path, 'utf8').catch((error: unknown) => {
    throw new CodexReconstructionSeedUnreadableError(readFailureReason(error));
  });
  if (createHash('sha256').update(text).digest('hex') !== seedId)
    throw new CodexReconstructionSeedUnreadableError('torn');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CodexReconstructionSeedUnreadableError('torn');
  }
  const rawItems: unknown =
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Reflect.get(parsed, 'version') === 1
      ? Reflect.get(parsed, 'items')
      : undefined;
  if (!Array.isArray(rawItems) || rawItems.length === 0)
    throw new CodexReconstructionSeedUnreadableError('torn');
  const validated: CanopyJsonValue[] = [];
  for (const item of rawItems) {
    if (!isCanopyJsonValue(item))
      throw new CodexReconstructionSeedUnreadableError('torn');
    validated.push(item);
  }
  return maskCodexSeedItemInputs(validated);
}
