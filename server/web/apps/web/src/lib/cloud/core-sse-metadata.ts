const ID_PRESENT_METADATA_PREFIX = '__canopy_sse_id_present__:';
const CARRIAGE_RETURN = 0x0d;
const LINE_FEED = 0x0a;
const COLON = 0x3a;

/**
 * Preserve whether each Core SSE block carried its own `id:` field.
 *
 * EventSource exposes only the accumulated `lastEventId`, so an id-less block
 * inherits the previous block's id. Appending a second `data:` line keeps that
 * otherwise-lost bit at the byte-proxy boundary; EventSource joins it to the
 * payload with `\n`, and {@link parseCoreSsePayload} removes it before JSON
 * parsing.
 */
export function createCoreSseMetadataTransform(): TransformStream<
  Uint8Array,
  Uint8Array
> {
  const encoder = new TextEncoder();
  const idPresentLine = encoder.encode(
    `data: ${ID_PRESENT_METADATA_PREFIX}1\n`,
  );
  const idAbsentLine = encoder.encode(`data: ${ID_PRESENT_METADATA_PREFIX}0\n`);
  let hasIdField = false;
  let hasDataField = false;
  let lineLength = 0;
  let fieldCandidate = '';
  let fieldClosed = false;
  let skipLfAfterCr = false;

  const closeField = (): void => {
    if (fieldClosed) return;
    if (fieldCandidate === 'id') hasIdField = true;
    if (fieldCandidate === 'data') hasDataField = true;
    fieldClosed = true;
  };

  const resetLine = (): void => {
    lineLength = 0;
    fieldCandidate = '';
    fieldClosed = false;
  };

  const noteByte = (byte: number): void => {
    lineLength += 1;
    if (fieldClosed) return;
    if (byte === COLON) {
      closeField();
      return;
    }
    // Neither field we care about is longer than four ASCII bytes. Stop
    // retaining the prefix as soon as it cannot match, so arbitrarily large
    // `data:` payload lines still pass through in bounded memory.
    if (fieldCandidate.length >= 4 || byte > 0x7f) {
      fieldCandidate = '';
      fieldClosed = true;
      return;
    }
    fieldCandidate += String.fromCharCode(byte);
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let outputStart = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        if (skipLfAfterCr) {
          skipLfAfterCr = false;
          if (byte === LINE_FEED) continue;
        }

        if (byte !== CARRIAGE_RETURN && byte !== LINE_FEED) {
          noteByte(byte);
          continue;
        }

        const blankLine = lineLength === 0;
        if (!blankLine) {
          closeField();
        } else {
          if (hasDataField) {
            if (index > outputStart) {
              controller.enqueue(chunk.slice(outputStart, index));
            }
            controller.enqueue(hasIdField ? idPresentLine : idAbsentLine);
            outputStart = index;
          }
          hasIdField = false;
          hasDataField = false;
        }
        resetLine();
        skipLfAfterCr = byte === CARRIAGE_RETURN;
      }
      if (outputStart < chunk.length) {
        controller.enqueue(chunk.slice(outputStart));
      }
    },
  });
}

export interface ParsedCoreSsePayload {
  readonly data: string;
  /** Null means the response came from a server that did not add metadata. */
  readonly hasOwnEventId: boolean | null;
}

/** Remove the route-owned metadata line before parsing Core's JSON payload. */
export function parseCoreSsePayload(data: string): ParsedCoreSsePayload {
  const separator = data.lastIndexOf('\n');
  if (separator === -1) return { data, hasOwnEventId: null };

  const metadata = data.slice(separator + 1);
  if (metadata === `${ID_PRESENT_METADATA_PREFIX}1`) {
    return { data: data.slice(0, separator), hasOwnEventId: true };
  }
  if (metadata === `${ID_PRESENT_METADATA_PREFIX}0`) {
    return { data: data.slice(0, separator), hasOwnEventId: false };
  }
  return { data, hasOwnEventId: null };
}
