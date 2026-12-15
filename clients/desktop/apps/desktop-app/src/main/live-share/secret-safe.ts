import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import { uniqueLiveShareEntries } from '@canopy/protocol/live-share';
import { secretSafeView } from '../agent-secrets/view-redaction';

/*
 * Everything the live-share host sends a viewer passes `secretSafeView`
 * first (CAN-10120, D6, D7): file text is redacted whole (or as a cut start),
 * file bytes are withheld when they hold a recorded agent secret, and every
 * other string, transcript text and tool output included, is redacted.
 * A payload's strings go through one `texts` view, so one detector serves
 * the whole payload. Rejects with the view's own error when the values
 * can't be read, so the read fails for the viewer rather than showing
 * anything unredacted.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Collected {
  readonly texts: { text: string; cut: boolean }[];
  readonly bytes: string[];
}

/** The payload with each long string replaced by its index in `texts`. */
type Shape =
  | { readonly kind: 'text'; readonly index: number }
  | { readonly kind: 'list'; readonly items: readonly Shape[] }
  | {
      readonly kind: 'record';
      /** Keys are redacted too: model-written JSON can key by a secret. */
      readonly entries: readonly (readonly [Shape, Shape])[];
    }
  | { readonly kind: 'value'; readonly value: unknown };

/** Deeper than this, a payload is refused rather than walked. */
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
        // Bytes can't be redacted: withheld whole when they hold a value.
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

function rebuild(shape: Shape, texts: readonly { text: string }[]): unknown {
  switch (shape.kind) {
    case 'text':
      return texts[shape.index]?.text;
    case 'list':
      return shape.items.map((entry) => rebuild(entry, texts));
    case 'record':
      // Redacted keys can coincide; each stays its own entry.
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

export async function secretSafeLiveShareValue(
  value: unknown,
): Promise<unknown> {
  const collected: Collected = { texts: [], bytes: [] };
  const shape = collect(value, collected);
  for (const bytes of collected.bytes)
    await secretSafeView({ kind: 'bytes', bytes });
  if (collected.texts.length === 0) return rebuild(shape, []);
  const { texts } = await secretSafeView({
    kind: 'texts',
    texts: collected.texts,
  });
  return rebuild(shape, texts);
}
