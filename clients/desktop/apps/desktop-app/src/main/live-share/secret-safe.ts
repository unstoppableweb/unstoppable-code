import {
  parseHiddenRanges,
  type HiddenRange,
} from '@canopy/core-runtime/node/agent/secrets';
import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import { WORKER_FILESYSTEM_FILE_READ_MAX_CONTENT_LENGTH } from '@canopy/protocol/canopy-core';
import { uniqueLiveShareEntries } from '@canopy/protocol/live-share';
import { secretSafeView } from '../agent-secrets/view-redaction';
import type { SecretSafe } from '../agent-secrets/secret-safe-view';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Collected {
  readonly texts: {
    text: string;
    cut: boolean;
    hidden?: readonly HiddenRange[];
  }[];
  readonly bytes: string[];
}

type Shape =
  | { readonly kind: 'text'; readonly index: number }
  | { readonly kind: 'list'; readonly items: readonly Shape[] }
  | {
      readonly kind: 'record';
      readonly entries: readonly (readonly [Shape, Shape])[];
    }
  | { readonly kind: 'value'; readonly value: unknown };

const MAX_DEPTH = 128;

function collect(
  value: unknown,
  into: Collected,
  cut = false,
  depth = 0,
): Shape {
  if (depth > MAX_DEPTH) throw new Error('Live share payload is too deep.');
  if (typeof value === 'string') {
    if (value.length < AGENT_SECRET_REDACTION_MIN_LENGTH)
      return { kind: 'value', value };
    into.texts.push({ text: value, cut });
    return { kind: 'text', index: into.texts.length - 1 };
  }
  if (Array.isArray(value))
    return {
      kind: 'list',
      items: value.map((entry) => collect(entry, into, false, depth + 1)),
    };
  if (!isRecord(value)) return { kind: 'value', value };
  const { encoding } = value;
  return {
    kind: 'record',
    entries: Object.entries(value).map(([key, entry]): [Shape, Shape] => {
      const name = collect(key, into, false, depth + 1);
      if (key === 'content' && typeof entry === 'string') {
        if (encoding === 'base64') {
          into.bytes.push(entry);
          return [name, { kind: 'value', value: entry }];
        }
        if (encoding === 'utf8')
          return [
            name,
            collect(entry, into, value.truncated === true, depth + 1),
          ];
      }
      return [name, collect(entry, into, false, depth + 1)];
    }),
  };
}

function collectReply(value: unknown, into: Collected): Shape {
  if (!isRecord(value) || !('hiddenRanges' in value))
    return collect(value, into);
  const { hiddenRanges, content, ...rest } = value;
  if (typeof hiddenRanges !== 'string' || typeof content !== 'string')
    throw new Error('Unreadable hidden ranges.');
  const hidden = parseHiddenRanges(hiddenRanges, content.length);
  into.texts.push({ text: content, cut: value.truncated === true, hidden });
  const text: Shape = { kind: 'text', index: into.texts.length - 1 };
  const shape = collect(rest, into);
  if (shape.kind !== 'record') return shape;
  const name: Shape = { kind: 'value', value: 'content' };
  return { ...shape, entries: [...shape.entries, [name, text]] };
}

function rebuild(shape: Shape, texts: readonly { text: string }[]): unknown {
  switch (shape.kind) {
    case 'text':
      return texts[shape.index]?.text;
    case 'list':
      return shape.items.map((entry) => rebuild(entry, texts));
    case 'record':
      return Object.fromEntries(
        uniqueLiveShareEntries(
          shape.entries.map(([key, entry]) => [
            String(rebuild(key, texts)),
            rebuild(entry, texts),
          ]),
        ),
      );
    case 'value':
      return shape.value;
  }
}

const MARKER =
  /\[secret:[A-Z_][A-Z0-9_]{0,63}\]|<(?:redacted(?:-[a-z-]+)?|user-home)>/g;
const MARKER_MAX_LENGTH = 80;

function withinFileLimit(value: unknown): unknown {
  const limit = WORKER_FILESYSTEM_FILE_READ_MAX_CONTENT_LENGTH;
  if (!isRecord(value) || value.encoding !== 'utf8') return value;
  const { content } = value;
  if (typeof content !== 'string' || content.length <= limit) return value;
  const from = limit - MARKER_MAX_LENGTH;
  const around = content.slice(from, limit + MARKER_MAX_LENGTH);
  let end = limit;
  for (const { 0: marker, index } of around.matchAll(MARKER))
    if (from + index < limit && from + index + marker.length > limit)
      end = from + index;
  const kept = content.slice(0, end).replace(/[\uD800-\uDBFF]$/, '');
  const cut = { ...value, content: kept, truncated: true };
  Reflect.deleteProperty(cut, 'sha256');
  return cut;
}

export function secretSafeLiveShareValue(
  value: unknown,
): Promise<SecretSafe<unknown>>;
export async function secretSafeLiveShareValue(
  value: unknown,
): Promise<unknown> {
  const collected: Collected = { texts: [], bytes: [] };
  const shape = collectReply(value, collected);
  for (const bytes of collected.bytes)
    await secretSafeView({ kind: 'bytes', bytes });
  if (collected.texts.length === 0) return rebuild(shape, []);
  const { texts } = await secretSafeView({
    kind: 'texts',
    texts: collected.texts,
  });
  return withinFileLimit(rebuild(shape, texts));
}
