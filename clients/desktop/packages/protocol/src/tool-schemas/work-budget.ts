import type { JsonSchemaValue } from './index';

export const MAX_TOOL_SCHEMA_WORK = 100_000;

export class ToolSchemaWorkBudget {
  private remaining: number;

  constructor(units: number) {
    this.remaining = Math.max(0, Math.floor(units));
  }

  get remainingUnits(): number {
    return this.remaining;
  }

  consume(units: number): void {
    this.remaining = Math.max(0, this.remaining - Math.max(0, units));
  }
}

export function toolSchemaWorkLimit(
  allowance: number,
  shared: ToolSchemaWorkBudget | undefined,
): number {
  return Math.min(
    allowance,
    MAX_TOOL_SCHEMA_WORK,
    shared?.remainingUnits ?? Number.POSITIVE_INFINITY,
  );
}

export const MAX_TOOL_SCHEMA_DEPTH = 256;

export interface JsonShape {
  nodes: number;
  depth: number;
  chars: number;
}

export function measureJson(value: JsonSchemaValue): JsonShape {
  const seen = new Set<object>();
  const pending: [JsonSchemaValue, number][] = [[value, 0]];
  let nodes = 0;
  let depth = 0;
  let chars = 0;
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const [node, level] = entry;
    nodes += 1;
    if (typeof node === 'string') chars += node.length;
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    depth = Math.max(depth, level + 1);
    if (Array.isArray(node)) {
      for (const child of node) pending.push([child, level + 1]);
      continue;
    }
    for (const [key, child] of Object.entries(node)) {
      if (child === undefined) continue;
      chars += key.length;
      pending.push([child, level + 1]);
    }
  }
  return { nodes, depth, chars };
}

export function jsonWorkUnits(shape: JsonShape): number {
  return shape.nodes + Math.ceil(shape.chars / CHARS_PER_WORK_UNIT);
}

export const CHARS_PER_WORK_UNIT = 64;

export function copyCost(value: JsonSchemaValue, limit: number): number {
  const pending: JsonSchemaValue[] = [value];
  let nodes = 0;
  let chars = 0;
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    nodes += 1;
    if (typeof node === 'string') chars += node.length;
    if (nodes + Math.ceil(chars / CHARS_PER_WORK_UNIT) > limit) break;
    if (node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
      continue;
    }
    for (const [key, child] of Object.entries(node)) {
      if (child === undefined) continue;
      chars += key.length;
      pending.push(child);
    }
  }
  return nodes + Math.ceil(chars / CHARS_PER_WORK_UNIT);
}
