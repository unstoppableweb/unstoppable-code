export function buildCursorHookCommand(
  parts: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  return parts.map((part) => quoteArgument(part, platform)).join(' ');
}

const WINDOWS_UNSAFE = /["%\r\n\0]/;

function quoteArgument(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    if (WINDOWS_UNSAFE.test(value))
      throw new Error(
        'Cursor cannot start: a folder in its path contains a character ' +
          'Windows cannot quote safely (%, ", or a line break). Rename that ' +
          'folder to continue.',
      );
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}
