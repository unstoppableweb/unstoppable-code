const CARRIAGE_RETURN = 0x0d;
const LINE_FEED = 0x0a;
const LINE_BREAK = /\r\n|\r|\n/;

/** A line's SSE field name and value, or null for a comment. */
function sseField(line: string): { name: string; value: string } | null {
  if (line.startsWith(':')) return null;
  const colon = line.indexOf(':');
  if (colon === -1) return { name: line, value: '' };
  const value = line.slice(colon + 1);
  return {
    name: line.slice(0, colon),
    value: value.startsWith(' ') ? value.slice(1) : value,
  };
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(
    parts.reduce((length, part) => length + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/**
 * Rewrites the data of every SSE event named `event` in a byte stream and
 * passes every other byte through as it came. A frame is held until it names
 * another event (its `event:` line) or ends, so other events stream through
 * without waiting for their data. A frame of `event` is held whole and, when
 * `rewrite` changes its data, sent as its own fields in their order with the
 * new data on `data:` lines; one it leaves alone, or that fails to rewrite,
 * is sent as it came.
 */
export function createSseEventDataRewrite(
  event: string,
  rewrite: (data: string) => Promise<string>,
): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // Long enough to tell whether an `event:` line names `event`.
  const lineBound = 'event: '.length + event.length + 1;
  let held: Uint8Array[] = [];
  let holding = true;
  let line = '';
  let lineLength = 0;
  // After a CR, how a following LF (the rest of that line break) is sent: as
  // part of the current run, out on its own after a frame sent as it came, or
  // dropped after a rewritten frame that carries its own line breaks.
  let afterCarriageReturn: 'run' | 'out' | 'drop' | null = null;

  /** The held frame, rewritten if it is `event`'s and `rewrite` changes it. */
  async function finishFrame(
    bytes: Uint8Array,
  ): Promise<{ bytes: Uint8Array; rewritten: boolean }> {
    const asItCame = { bytes, rewritten: false };
    const lines = decoder
      .decode(bytes)
      .split(LINE_BREAK)
      .filter((text) => text.length > 0);
    const fields = lines.map(sseField);
    // The last `event:` line names the event.
    const name = fields.reduce<string | undefined>(
      (named, field) => (field?.name === 'event' ? field.value : named),
      undefined,
    );
    const data = fields.flatMap((field) =>
      field?.name === 'data' ? [field.value] : [],
    );
    if (name !== event || data.length === 0) return asItCame;
    const original = data.join('\n');
    let next: string;
    try {
      next = await rewrite(original);
    } catch {
      return asItCame;
    }
    if (next === original) return asItCame;
    let dataSent = false;
    const out = lines.flatMap((text, index) => {
      if (fields[index]?.name !== 'data') return [text];
      if (dataSent) return [];
      dataSent = true;
      return next.split(LINE_BREAK).map((part) => `data: ${part}`);
    });
    return { bytes: encoder.encode(`${out.join('\n')}\n\n`), rewritten: true };
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      let runStart = 0;
      const endRun = (end: number): void => {
        if (end > runStart) {
          const part = chunk.slice(runStart, end);
          if (holding) held.push(part);
          else controller.enqueue(part);
        }
        runStart = end;
      };
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        if (afterCarriageReturn !== null) {
          const lineFeedTo = afterCarriageReturn;
          afterCarriageReturn = null;
          if (byte === LINE_FEED) {
            if (lineFeedTo === 'run') continue;
            endRun(index);
            if (lineFeedTo === 'out')
              controller.enqueue(chunk.slice(index, index + 1));
            runStart = index + 1;
            continue;
          }
        }
        if (byte !== CARRIAGE_RETURN && byte !== LINE_FEED) {
          lineLength += 1;
          if (line.length < lineBound) line += String.fromCharCode(byte);
          continue;
        }
        endRun(index + 1);
        let lineFeedTo: 'run' | 'out' | 'drop' = 'run';
        if (lineLength === 0) {
          // A blank line ends the frame.
          let rewritten = false;
          if (holding && held.length > 0) {
            const finished = await finishFrame(concat(held));
            controller.enqueue(finished.bytes);
            rewritten = finished.rewritten;
          }
          held = [];
          holding = true;
          lineFeedTo = rewritten ? 'drop' : 'out';
        } else if (holding) {
          const field = sseField(line);
          if (
            field?.name === 'event' &&
            (lineLength >= lineBound || field.value !== event)
          ) {
            // Another event: send what is held and stream the rest.
            for (const part of held) controller.enqueue(part);
            held = [];
            holding = false;
          }
        }
        line = '';
        lineLength = 0;
        if (byte === CARRIAGE_RETURN) afterCarriageReturn = lineFeedTo;
      }
      endRun(chunk.length);
    },
    flush(controller) {
      // A stream that ends mid-frame sends what it held as it came.
      for (const part of held) controller.enqueue(part);
      held = [];
    },
  });
}
