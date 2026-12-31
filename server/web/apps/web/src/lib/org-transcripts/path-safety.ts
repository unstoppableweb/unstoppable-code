const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
export const MAX_SEGMENT_LENGTH = 80;
export const MAX_ENTRY_PATH_LENGTH = 400;

export function safePathSegment(raw: string, fallback: string): string {
  let value = raw
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (value.length > MAX_SEGMENT_LENGTH) {
    value = value.slice(0, MAX_SEGMENT_LENGTH).replace(/[.\s]+$/, '');
  }
  if (value === '' || value === '.' || value === '..') {
    return fallback === raw ? 'item' : safePathSegment(fallback, 'item');
  }
  if (WINDOWS_RESERVED.test(value)) value = `_${value}`;
  return value;
}

export class UniquePathAllocator {
  private readonly used = new Set<string>();

  allocate(directory: string, name: string, extension = ''): string {
    let candidate = `${directory}${name}${extension}`;
    let suffix = 2;
    while (this.used.has(candidate.toLowerCase())) {
      candidate = `${directory}${name}-${suffix}${extension}`;
      suffix += 1;
    }
    if (candidate.length > MAX_ENTRY_PATH_LENGTH) {
      throw new Error('ZIP entry path exceeds the length cap');
    }
    this.used.add(candidate.toLowerCase());
    return candidate;
  }
}

export function safeDownloadFilename(
  base: string,
  fallback: string,
  extension: string,
): string {
  const ascii = safePathSegment(base, fallback)
    .replace(/[^\x20-\x7e]+/g, '-')
    .replace(/["';]+/g, '-');
  return `${ascii.length === 0 ? fallback : ascii}${extension}`;
}

export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvRow(
  cells: readonly (string | number | null | undefined)[],
): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}
