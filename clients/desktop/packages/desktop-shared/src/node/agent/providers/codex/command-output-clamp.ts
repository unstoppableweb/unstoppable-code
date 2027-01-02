import { BRAND } from '@canopy/brand/current';
import { clampOutputTail } from '@canopy/desktop-shared/lib/output-append';

export const MAX_CODEX_COMMAND_OUTPUT_CHARS = 256 * 1024;

export const CODEX_COMMAND_OUTPUT_TRUNCATION_NOTICE = `[${BRAND.displayName} truncated earlier command output to keep the app responsive.]\n`;

export function clampCodexCommandOutput(output: string): string {
  return clampOutputTail(
    output,
    MAX_CODEX_COMMAND_OUTPUT_CHARS,
    CODEX_COMMAND_OUTPUT_TRUNCATION_NOTICE,
  );
}
