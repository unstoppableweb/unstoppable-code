export const TERMINAL_OUTPUT_INTERRUPTION_DETECTION_TAIL_CHARS = 2048;

function stripTerminalControlSequences(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

export function terminalOutputIndicatesUserInterruptedTurn(
  text: string,
): boolean {
  return stripTerminalControlSequences(text)
    .replace(/\r/g, '\n')
    .split('\n')
    .some((line) => {
      const normalized = line.trim().toLowerCase();
      return (
        /^(interrupted|cancelled|canceled) by user[.!]?$/.test(normalized) ||
        /^user (cancelled|canceled)[.!]?$/.test(normalized)
      );
    });
}
