import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactToolCallInput } from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import type { CanopyJsonValue } from '@canopy/protocol/canopy-core';
import type { CodexJsonValue } from './types';

/*
 * The Codex reconstruction seed file format (CAN-9909 P4-0), shared by its
 * writer (`reconstruction-seed-writer.ts`) and its readers (Electron main's
 * Codex provider today and core-daemon's Codex turn harness once wired in
 * P4a/P4b). Reading never writes.
 *
 * Credential masking (CAN-9884): a seed is sent back to Codex as the history
 * of a new thread, so each tool call's model-authored input is masked with
 * the transcript's rule (CAN-9834, `redactToolCallInput`) when a seed is
 * published and again when one is read, which covers seeds written before
 * masking. A heuristic: a credential the redactor does not recognise passes
 * through. Every other item and field (call ids, encrypted fields, messages,
 * outputs) is kept as it is.
 */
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
    // Masked JSON parses to JSON; never fall back to the unmasked value.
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

/** `<data>/codex-reconstruction-seeds/v1`, the row's directory. */
export function codexSeedRoot(dataRoot: string): string {
  return join(dataRoot, 'codex-reconstruction-seeds', 'v1');
}

export function codexSeedPath(dataRoot: string, seedId: string): string {
  if (!CODEX_RECONSTRUCTION_SEED_ID_PATTERN.test(seedId))
    throw new CodexReconstructionSeedUnreadableError('invalid_id');
  return join(codexSeedRoot(dataRoot), `${seedId}.json`);
}

/** Why a seed could not be read; nothing of the file's text is carried. */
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

/**
 * A seed's masked items. A missing file, one that is not version 1 JSON
 * (torn, truncated or foreign) or holds no items fails typed; a caller never
 * continues from part of a seed.
 */
export async function readCodexReconstructionSeedItems(
  dataRoot: string,
  seedId: string,
): Promise<CanopyJsonValue[]> {
  const path = codexSeedPath(dataRoot, seedId);
  const text = await readFile(path, 'utf8').catch((error: unknown) => {
    throw new CodexReconstructionSeedUnreadableError(readFailureReason(error));
  });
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
