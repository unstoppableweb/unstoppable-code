import { randomBytes } from 'node:crypto';
import {
  encodeMemoryUlid,
  isMemoryUlid,
  MEMORY_ULID_MAX_TIME_MS,
} from '@canopy/protocol/memory-sync';

const ULID_RANDOM_BYTES = 10;

export function memoryNoteIdAt(createdMs: number): string {
  const time = Number.isFinite(createdMs)
    ? Math.min(Math.max(Math.trunc(createdMs), 0), MEMORY_ULID_MAX_TIME_MS)
    : 0;
  return encodeMemoryUlid(time, randomBytes(ULID_RANDOM_BYTES));
}

export {
  memoryNoteFileName,
  memoryNoteSlug,
} from '@canopy/memory-consolidation/note-file-name';

interface FrontMatterBlock {
  lines: string[];
  eol: string;
  start: number;
  end: number;
}

function frontMatterBlock(content: string): FrontMatterBlock | null {
  const start = content.startsWith('\uFEFF') ? 1 : 0;
  const opening = /^---(\r?\n)/.exec(content.slice(start));
  if (!opening) return null;
  const eol = opening[1];
  const lines: string[] = [];
  let cursor = start + opening[0].length;
  while (cursor <= content.length) {
    const next = content.indexOf('\n', cursor);
    const lineEnd = next === -1 ? content.length : next;
    const line = content.slice(cursor, lineEnd).replace(/\r$/, '');
    if (line === '---') {
      return { lines, eol, start, end: next === -1 ? lineEnd : next + 1 };
    }
    if (next === -1) return null;
    lines.push(line);
    cursor = next + 1;
  }
  return null;
}

function frontMatterScalar(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (!value.startsWith('"')) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

type FrontMatterValue = string | Record<string, string>;

function frontMatterFields(
  lines: readonly string[],
): Record<string, FrontMatterValue> {
  const fields: Record<string, FrontMatterValue> = {};
  let block: Record<string, string> | null = null;
  for (const line of lines) {
    const nested = /^\s+([A-Za-z][A-Za-z0-9_]*):(.*)$/.exec(line);
    if (nested && block !== null) {
      const value = frontMatterScalar(nested[2]);
      if (value !== undefined) block[nested[1]] = value;
      continue;
    }
    const top = /^([A-Za-z][A-Za-z0-9_]*):(.*)$/.exec(line);
    block = null;
    if (!top) continue;
    const value = frontMatterScalar(top[2]);
    if (value !== undefined) {
      fields[top[1]] = value;
    } else if (top[2].trim() === '') {
      block = {};
      fields[top[1]] = block;
    }
  }
  return fields;
}

export function readMemoryNoteFrontMatter(content: string): {
  fields: Record<string, FrontMatterValue>;
  rest: string;
} | null {
  const block = frontMatterBlock(content);
  if (block === null) return null;
  return {
    fields: frontMatterFields(block.lines),
    rest: content.slice(block.end),
  };
}

export function memoryNoteId(content: string): string | null {
  const block = frontMatterBlock(content);
  if (block === null) return null;
  const id = frontMatterFields(block.lines).id;
  return isMemoryUlid(id) ? id : null;
}

export function memoryNoteCreatedMs(content: string): number | null {
  const block = frontMatterBlock(content);
  if (block === null) return null;
  const created = frontMatterFields(block.lines).created;
  if (typeof created !== 'string') return null;
  const ms = Date.parse(created);
  return Number.isFinite(ms) ? ms : null;
}

export function withMemoryNoteId(content: string, noteId: string): string {
  const idLine = `id: ${JSON.stringify(noteId)}`;
  const block = frontMatterBlock(content);
  if (block === null) {
    const body = content.replace(/^\uFEFF/, '');
    return `---\n${idLine}\n---\n${body}`;
  }
  const kept = block.lines.filter((line) => !/^id:/.test(line));
  const { eol } = block;
  return [
    content.slice(0, block.start),
    `---${eol}`,
    [idLine, ...kept].map((line) => `${line}${eol}`).join(''),
    `---${eol}`,
    content.slice(block.end),
  ].join('');
}

export function withMemoryNoteScalarFields(
  content: string,
  fields: Readonly<Record<string, string>>,
): string {
  const block = frontMatterBlock(content);
  if (block === null) return content;
  const names = Object.keys(fields);
  const isReplaced = (line: string): boolean =>
    names.some((name) => line.startsWith(`${name}:`));
  const kept = block.lines.filter((line) => !isReplaced(line));
  const added = names.map((name) => `${name}: ${JSON.stringify(fields[name])}`);
  const { eol } = block;
  return [
    content.slice(0, block.start),
    `---${eol}`,
    [...kept, ...added].map((line) => `${line}${eol}`).join(''),
    `---${eol}`,
    content.slice(block.end),
  ].join('');
}
