const MAX_SUMMARY_CHARS = 300;
const SCAN_LINES = 40;
// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ERROR_COMMAND = /^::error(?:\s[^:]*)?::(.+)$/;
const ERROR_WORD = /error|fatal|failed/i;
const NO_ERRORS = /\b(?:0|no)\s+(?:errors?|failed|failures?)\b/i;
const NOISE = [/^at\s/, /^\^+$/, /ELIFECYCLE/, /^Node\.js v\d/];

function cleanLine(line: string): string {
  return (line.split('\r').pop() ?? '').replace(ANSI_CSI, '').trim();
}

function shorten(text: string): string {
  return text.length <= MAX_SUMMARY_CHARS
    ? text
    : `${text.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

export function summarizeScriptFailure(
  outputLines: readonly string[],
): string | null {
  const lines = outputLines.map(cleanLine);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const message = ERROR_COMMAND.exec(lines[index] ?? '')?.[1]?.trim();
    if (message) return shorten(message);
  }
  for (
    let index = lines.length - 1;
    index >= Math.max(0, lines.length - SCAN_LINES);
    index -= 1
  ) {
    const line = lines[index] ?? '';
    if (line === '' || NOISE.some((pattern) => pattern.test(line))) continue;
    if (ERROR_WORD.test(line) && !NO_ERRORS.test(line)) return shorten(line);
  }
  return null;
}
