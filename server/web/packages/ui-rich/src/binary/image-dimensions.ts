export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

const ascii = (bytes: Uint8Array, offset: number, text: string): boolean =>
  offset + text.length <= bytes.length &&
  [...text].every(
    (char, index) => bytes[offset + index] === char.charCodeAt(0),
  );

function png(bytes: Uint8Array, view: DataView): ImageDimensions | null {
  if (bytes.length < 24 || !ascii(bytes, 12, 'IHDR')) return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function gif(bytes: Uint8Array, view: DataView): ImageDimensions | null {
  if (bytes.length < 13) return null;
  let width = view.getUint16(6, true);
  let height = view.getUint16(8, true);
  const skipColorTable = (flags: number): number =>
    (flags & 0x80) === 0 ? 0 : 3 * 2 ** ((flags & 0x07) + 1);
  const skipSubBlocks = (start: number): number | null => {
    let cursor = start;
    while (cursor < bytes.length) {
      const size = bytes[cursor];
      cursor += 1 + size;
      if (size === 0) return cursor;
    }
    return null;
  };
  let offset: number | null = 13 + skipColorTable(bytes[10]);
  while (offset !== null && offset < bytes.length) {
    const block = bytes[offset];
    if (block === 0x3b) break;
    if (block === 0x21) {
      offset = skipSubBlocks(offset + 2);
    } else if (block === 0x2c) {
      if (offset + 10 > bytes.length) return null;
      const left = view.getUint16(offset + 1, true);
      const top = view.getUint16(offset + 3, true);
      width = Math.max(width, left + view.getUint16(offset + 5, true));
      height = Math.max(height, top + view.getUint16(offset + 7, true));
      offset = skipSubBlocks(
        offset + 10 + skipColorTable(bytes[offset + 9]) + 1,
      );
    } else {
      return null;
    }
  }
  return { width, height };
}

function jpeg(bytes: Uint8Array, view: DataView): ImageDimensions | null {
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const length = view.getUint16(offset + 2);
    if (length < 2) return null;
    const frame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (frame)
      return {
        height: view.getUint16(offset + 5),
        width: view.getUint16(offset + 7),
      };
    offset += 2 + length;
  }
  return null;
}

function webp(bytes: Uint8Array, view: DataView): ImageDimensions | null {
  if (bytes.length < 30 || !ascii(bytes, 8, 'WEBP')) return null;
  if (ascii(bytes, 12, 'VP8X'))
    return {
      width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)),
      height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)),
    };
  if (ascii(bytes, 12, 'VP8L')) {
    const bits = view.getUint32(21, true);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  if (ascii(bytes, 12, 'VP8 '))
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    };
  return null;
}

function bmp(bytes: Uint8Array, view: DataView): ImageDimensions | null {
  if (bytes.length < 22) return null;
  if (view.getUint32(14, true) === 12)
    return {
      width: view.getUint16(18, true),
      height: view.getUint16(20, true),
    };
  if (bytes.length < 26) return null;
  return {
    width: Math.abs(view.getInt32(18, true)),
    height: Math.abs(view.getInt32(22, true)),
  };
}

export interface SniffedImage extends ImageDimensions {
  readonly mediaType: string;
}

export function imageDimensions(bytes: Uint8Array): SniffedImage | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const as = (
    mediaType: string,
    dimensions: ImageDimensions | null,
  ): SniffedImage | null =>
    dimensions === null ? null : { ...dimensions, mediaType };
  if (bytes.length >= 8 && view.getUint32(0) === 0x89504e47)
    return as('image/png', png(bytes, view));
  if (ascii(bytes, 0, 'GIF8')) return as('image/gif', gif(bytes, view));
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8)
    return as('image/jpeg', jpeg(bytes, view));
  if (ascii(bytes, 0, 'RIFF')) return as('image/webp', webp(bytes, view));
  if (ascii(bytes, 0, 'BM')) return as('image/bmp', bmp(bytes, view));
  return null;
}
