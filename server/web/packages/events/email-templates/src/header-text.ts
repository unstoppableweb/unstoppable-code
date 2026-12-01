/** Collapse control characters and whitespace before text reaches a header. */
export function collapseHeaderText(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** Bound header text without splitting the trailing ellipsis from its budget. */
export function ellipsize(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  if (maxLength === 1) return '…';
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}
