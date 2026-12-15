import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactToolCallInput } from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { isJsonValue } from '@canopy/execution-engine/node/codex-runtime';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';

/*
 * Credential masking for seeds (CAN-9884). A seed is sent back to Codex as
 * the history of a new thread, so each tool call's model-authored input is
 * masked with the transcript's rule (CAN-9834, `redactToolCallInput`) when a
 * seed is published and again when one is read, which covers seeds written
 * before masking. A heuristic: a credential the redactor does not recognise
 * passes through. Every other item and field (call ids, encrypted fields,
 * messages, outputs) is kept as it is.
 */
const TOOL_CALL_INPUT_FIELDS: ReadonlyMap<string, string> = new Map([
  ['function_call', 'arguments'],
  ['custom_tool_call', 'input'],
  ['local_shell_call', 'action'],
  ['tool_search_call', 'arguments'],
  ['web_search_call', 'action'],
]);

function maskInput(value: JsonValue): JsonValue {
  if (typeof value === 'string') return redactToolCallInput(value);
  if (typeof value !== 'object' || value === null) return value;
  const serialized = JSON.stringify(value);
  const masked = redactToolCallInput(serialized);
  if (masked === serialized) return value;
  const parsed: unknown = JSON.parse(masked);
  // Masked JSON parses to JSON; never fall back to the unmasked value.
  return isJsonValue(parsed) ? parsed : '<redacted>';
}

function maskSeedItemInputs(items: readonly JsonValue[]): JsonValue[] {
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

function seedRoot(): string {
  return join(getCanopyDataDir(), 'codex-reconstruction-seeds', 'v1');
}

function seedPath(seedId: string): string {
  if (!/^[a-f0-9]{64}$/.test(seedId)) {
    throw new Error('Invalid Codex reconstruction seed id');
  }
  return join(seedRoot(), `${seedId}.json`);
}

export async function publishCodexReconstructionSeed(
  items: readonly JsonValue[],
): Promise<string> {
  if (items.length === 0) {
    throw new Error('Cannot publish an empty Codex reconstruction seed');
  }
  const serialized = JSON.stringify({
    version: 1,
    items: maskSeedItemInputs(items),
  });
  const seedId = createHash('sha256').update(serialized).digest('hex');
  const root = seedRoot();
  const destination = seedPath(seedId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.${seedId}.${randomUUID()}.tmp`);
  await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
  try {
    await link(temporary, destination);
  } catch (error) {
    // Content-addressed publication is idempotent across Electron processes.
    const existing = await readFile(destination, 'utf8').catch(() => null);
    if (existing !== serialized) throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return seedId;
}

export async function readCodexReconstructionSeed(
  seedId: string,
): Promise<JsonValue[]> {
  const parsed: unknown = JSON.parse(await readFile(seedPath(seedId), 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Reflect.get(parsed, 'version') !== 1
  ) {
    throw new Error('Invalid Codex reconstruction seed');
  }
  const items: unknown = Reflect.get(parsed, 'items');
  if (!Array.isArray(items) || !items.every(isJsonValue)) {
    throw new Error('Invalid Codex reconstruction seed');
  }
  return maskSeedItemInputs(items);
}
